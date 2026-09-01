import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import {
	formatWorkspaceNotice,
	parseDiffStat,
	parsePorcelainStatus,
	snapshotWorkspace,
} from "../.pi/extensions/agy-subagent/lib/workspace.js";

const execFileAsync = promisify(execFile);

describe("parsePorcelainStatus", () => {
	it("parses staged, unstaged and untracked entries", () => {
		const out = ["M  src/mod.ts", " M src/other.ts", "?? notes.md", "A  new/file.ts"].join("\n");
		expect(parsePorcelainStatus(out)).toEqual(["M src/mod.ts", "M src/other.ts", "?? notes.md", "A new/file.ts"]);
	});

	it("handles renames (keeps the new path) and quoted paths", () => {
		const out = ["R  old/name.ts -> new/name.ts", '?? "weird \\"quoted\\" path.txt"'].join("\n");
		const files = parsePorcelainStatus(out);
		expect(files[0]).toContain("new/name.ts");
		expect(files[1]).toBe('?? weird "quoted" path.txt'); // outer quotes stripped, escapes resolved
	});

	it("returns empty for no changes", () => {
		expect(parsePorcelainStatus("")).toEqual([]);
	});
});

describe("parseDiffStat", () => {
	it("parses the plural summary line", () => {
		const stat = [" src/a.ts | 10 +++++-----", " 1 file changed, 6 insertions(+), 4 deletions(-)"].join("\n");
		expect(parseDiffStat(stat)).toEqual({ changed: 1, insertions: 6, deletions: 4 });
	});

	it("parses singular forms and missing deletions", () => {
		expect(parseDiffStat(" f.txt | 1 +\n 1 file changed, 1 insertion(+)")).toEqual({
			changed: 1,
			insertions: 1,
			deletions: 0,
		});
		expect(parseDiffStat(" f.txt | 1 -\n 1 file changed, 1 deletion(-)")).toEqual({
			changed: 1,
			insertions: 0,
			deletions: 1,
		});
	});

	it("returns undefined when no summary line exists", () => {
		expect(parseDiffStat("no summary here")).toBeUndefined();
		expect(parseDiffStat("")).toBeUndefined();
	});
});

describe("formatWorkspaceNotice", () => {
	it("is undefined for non-git snapshots or zero changes", () => {
		expect(formatWorkspaceNotice({ gitRepo: false })).toBeUndefined();
		expect(formatWorkspaceNotice({ gitRepo: true })).toBeUndefined();
		expect(
			formatWorkspaceNotice({ gitRepo: true, changes: { changed: 0, insertions: 0, deletions: 0, files: [] } }),
		).toBeUndefined();
	});

	it("formats counts and lists at most 5 files", () => {
		const files = Array.from({ length: 8 }, (_, i) => `file${i}.ts`);
		const notice = formatWorkspaceNotice({
			gitRepo: true,
			changes: { changed: 8, insertions: 42, deletions: 7, files },
		});
		expect(notice).toBe(
			"[agy] workspace: 8 file(s) changed, +42 -7 (file0.ts, file1.ts, file2.ts, file3.ts, file4.ts +3 more)",
		);
	});
});

describe("snapshotWorkspace (integration with real git)", () => {
	const dirs: string[] = [];

	afterAll(async () => {
		for (const d of dirs) {
			await rm(d, { recursive: true, force: true });
		}
	});

	async function makeTempDir(): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "agy-ws-"));
		dirs.push(dir);
		return dir;
	}

	async function git(dir: string, ...args: string[]): Promise<void> {
		await execFileAsync("git", args, { cwd: dir, windowsHide: true });
	}

	it("detects a non-git directory without throwing", async () => {
		const dir = await makeTempDir();
		const snap = await snapshotWorkspace(dir);
		expect(snap).toEqual({ gitRepo: false });
	});

	it("reports changes with insertions/deletions in a real repo", async () => {
		const dir = await makeTempDir();
		await git(dir, "init");
		await git(dir, "config", "user.email", "test@example.com");
		await git(dir, "config", "user.name", "test");
		await mkdir(dirname(join(dir, "src", "a.txt")), { recursive: true });
		await writeFile(join(dir, "src", "a.txt"), "line1\nline2\n");
		await git(dir, "add", ".");
		await git(dir, "commit", "-m", "init", "--quiet");

		// Modify a.txt (+2/-1) and add an untracked b.txt (not in diff HEAD).
		await writeFile(join(dir, "src", "a.txt"), "line1\nline2 changed\nline3\n");
		await writeFile(join(dir, "b.txt"), "new\n");

		const snap = await snapshotWorkspace(dir);
		expect(snap.gitRepo).toBe(true);
		expect(snap.changes).toBeDefined();
		expect(snap.changes?.changed).toBe(2); // M src/a.txt + ?? b.txt
		expect(snap.changes?.insertions).toBe(2);
		expect(snap.changes?.deletions).toBe(1);
		expect(snap.changes?.files.some((f) => f.includes("b.txt"))).toBe(true);
		expect(formatWorkspaceNotice(snap)).toMatch(/workspace: 2 file\(s\) changed, \+2 -1/);
	});

	it("reports zero changes on a clean repo", async () => {
		const dir = await makeTempDir();
		await git(dir, "init");
		await git(dir, "config", "user.email", "test@example.com");
		await git(dir, "config", "user.name", "test");
		await writeFile(join(dir, "a.txt"), "content\n");
		await git(dir, "add", ".");
		await git(dir, "commit", "-m", "init", "--quiet");
		const snap = await snapshotWorkspace(dir);
		expect(snap.gitRepo).toBe(true);
		expect(snap.changes?.changed).toBe(0);
		expect(formatWorkspaceNotice(snap)).toBeUndefined();
	});
});
