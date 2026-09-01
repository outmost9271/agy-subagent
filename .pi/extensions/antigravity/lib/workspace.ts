/**
 * Workspace snapshot after an agy run: which files changed, by how much.
 *
 * Read-only git queries with `--no-optional-locks` (never touches the user's
 * index). Silent fallback when the cwd is not a git work tree or git is
 * unavailable: the run result must never fail because of the diffstat.
 *
 * Parsing helpers are pure and unit-tested; the git calls themselves are
 * covered by an integration test against a real temporary repository.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Max files listed in the human-readable notice (remaining ones summarized). */
export const MAX_FILES_LISTED = 5;

export interface WorkspaceChanges {
	/** Number of changed files (staged + unstaged + untracked). */
	changed: number;
	insertions: number;
	deletions: number;
	/** Short status entries, e.g. ["M src/a.ts", "?? notes.md"]. */
	files: string[];
}

export interface WorkspaceSnapshot {
	/** True when cwd is inside a git work tree (and git is available). */
	gitRepo: boolean;
	/** Present only when the git queries succeeded. */
	changes?: WorkspaceChanges;
}

/** Extract file paths from `git status --porcelain` output (one per line). */
export function parsePorcelainStatus(output: string): string[] {
	return output
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line.length >= 4)
		.map((line) => {
			// Format: XY <path> (XY = two status chars). Renames: "R  old -> new".
			let path = line.slice(3);
			const arrow = path.indexOf(" -> ");
			if (arrow >= 0) {
				path = path.slice(arrow + 4);
			}
			if (path.startsWith('"') && path.endsWith('"')) {
				// C-style quoting: strip quotes and unescape (e.g. \" \\).
				path = path.slice(1, -1).replace(/\\(.)/g, "$1");
			}
			return `${line.slice(0, 2).trim() || "??"} ${path}`;
		});
}

/** Parse the summary line of `git diff --stat` output. */
export function parseDiffStat(output: string): { changed: number; insertions: number; deletions: number } | undefined {
	const lines = output.split("\n").filter((l) => l.trim().length > 0);
	// Summary is the last line, e.g. " 3 files changed, 42 insertions(+), 7 deletions(-)"
	// (singular forms possible; insertions/deletions optional, e.g. binary-only changes).
	for (let i = lines.length - 1; i >= 0; i--) {
		const m = (lines[i] ?? "").match(
			/(\d+) files? changed(?:,\s*(\d+) insertions?\(\+\))?(?:,\s*(\d+) deletions?\(-\))?/,
		);
		if (m) {
			return {
				changed: Number(m[1] ?? 0),
				insertions: Number(m[2] ?? 0),
				deletions: Number(m[3] ?? 0),
			};
		}
	}
	return undefined;
}

/** Human-readable one-line notice; undefined when there is nothing to report. */
export function formatWorkspaceNotice(snapshot: WorkspaceSnapshot): string | undefined {
	if (!snapshot.gitRepo || !snapshot.changes || snapshot.changes.changed === 0) {
		return undefined;
	}
	const { changed, insertions, deletions, files } = snapshot.changes;
	const listed = files.slice(0, MAX_FILES_LISTED).join(", ");
	const more = files.length > MAX_FILES_LISTED ? ` +${files.length - MAX_FILES_LISTED} more` : "";
	return `[agy] workspace: ${changed} file(s) changed, +${insertions} -${deletions} (${listed}${more})`;
}

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", ["--no-optional-locks", ...args], {
		cwd,
		windowsHide: true,
		maxBuffer: 10 * 1024 * 1024,
	});
	return stdout;
}

/**
 * Snapshot the workspace state after a run. Never throws: any git failure is
 * reported via gitRepo=false (or changes omitted), not via an exception.
 */
export async function snapshotWorkspace(cwd: string): Promise<WorkspaceSnapshot> {
	try {
		const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
		if (inside.trim() !== "true") {
			return { gitRepo: false };
		}
	} catch {
		return { gitRepo: false }; // git missing, not a repo, or other failure
	}
	try {
		const [statusOutput, statOutput] = await Promise.all([
			git(cwd, ["status", "--porcelain"]),
			git(cwd, ["diff", "--stat", "HEAD"]), // staged + unstaged vs HEAD (untracked excluded)
		]);
		const files = parsePorcelainStatus(statusOutput);
		const parsed = parseDiffStat(statOutput);
		return {
			gitRepo: true,
			changes: {
				changed: files.length || parsed?.changed || 0,
				insertions: parsed?.insertions ?? 0,
				deletions: parsed?.deletions ?? 0,
				files,
			},
		};
	} catch {
		return { gitRepo: true }; // repo, but diff unavailable (e.g. unborn HEAD)
	}
}
