import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	BUILTIN_CONFIG,
	DEFAULT_MAX_PROMPT_CHARS,
	DEFAULT_STEP_THROTTLE_MS,
	loadConfig,
	type ResolvedConfig,
	resetConfigCache,
	resolveConfig,
	resolveRunOptions,
	skipPermissionsBlocked,
} from "../.pi/extensions/agy-subagent/lib/config.js";

const FULL_CONFIG = {
	defaults: {
		model: "gemini-3.7-flash-high",
		effort: "medium" as const,
		mode: "plan" as const,
		timeoutMinutes: 20,
		agent: "coder",
	},
	security: { allowSkipPermissions: true, maxTimeoutMinutes: 60, maxPromptChars: 5000 },
	streaming: { stepThrottleMs: 250, showToolOutput: false },
};

const BUILTIN_SECURITY: ResolvedConfig["security"] = {
	allowSkipPermissions: false,
	maxTimeoutMinutes: 120,
	maxPromptChars: DEFAULT_MAX_PROMPT_CHARS,
};

const tmpDirs: string[] = [];

async function tempConfigFile(content: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "agy-config-"));
	tmpDirs.push(dir);
	const file = join(dir, "antigravity.json");
	await writeFile(file, content, "utf8");
	return file;
}

afterAll(async () => {
	for (const dir of tmpDirs) {
		await rm(dir, { recursive: true, force: true });
	}
});

beforeAll(() => {
	resetConfigCache();
});

describe("resolveConfig", () => {
	it("normalizes a full config file", () => {
		const cfg = resolveConfig(FULL_CONFIG);
		expect(cfg).toEqual({
			defaults: { model: "gemini-3.7-flash-high", effort: "medium", mode: "plan", timeoutMinutes: 20, agent: "coder" },
			security: { allowSkipPermissions: true, maxTimeoutMinutes: 60, maxPromptChars: 5000 },
			streaming: { stepThrottleMs: 250, showToolOutput: false, heartbeatMs: 10_000 },
			parallelism: { sameCwd: "fail" },
			limits: { maxOutputBytes: 51_200, maxOutputLines: 2_000 }, // pi defaults: 50KiB / 2000
		});
	});

	it("fills missing sections with built-in defaults", () => {
		const cfg = resolveConfig({});
		expect(cfg.security).toEqual(BUILTIN_SECURITY);
		expect(cfg.streaming).toEqual({
			stepThrottleMs: DEFAULT_STEP_THROTTLE_MS,
			showToolOutput: true,
			heartbeatMs: 10_000,
		});
		expect(cfg.defaults).toEqual({});
	});
});

describe("loadConfig", () => {
	it("returns builtin defaults without warning for a missing file", async () => {
		const loaded = await loadConfig(join(tmpDirs[0] ?? ".", "does-not-exist.json"));
		expect(loaded.config).toEqual(BUILTIN_CONFIG);
		expect(loaded.warning).toBeUndefined();
	});

	it("loads a valid config", async () => {
		const file = await tempConfigFile(JSON.stringify(FULL_CONFIG));
		const loaded = await loadConfig(file);
		expect(loaded.warning).toBeUndefined();
		expect(loaded.config.security.allowSkipPermissions).toBe(true);
		expect(loaded.config.streaming.stepThrottleMs).toBe(250);
	});

	it("warns once and falls back to defaults for invalid JSON", async () => {
		const file = await tempConfigFile("{broken");
		const first = await loadConfig(file);
		expect(first.config).toEqual(BUILTIN_CONFIG);
		expect(first.warning).toMatch(/not valid JSON/i);
		const second = await loadConfig(file);
		expect(second.warning).toBeUndefined(); // warned once per path
	});

	it("warns and falls back for schema violations (bad effort literal)", async () => {
		const file = await tempConfigFile(JSON.stringify({ defaults: { effort: "ultra" } }));
		const loaded = await loadConfig(file);
		expect(loaded.config).toEqual(BUILTIN_CONFIG);
		expect(loaded.warning).toMatch(/invalid/i);
	});

	it("warns for out-of-range numbers (schema bounds)", async () => {
		const file = await tempConfigFile(JSON.stringify({ security: { maxTimeoutMinutes: 9999 } }));
		const loaded = await loadConfig(file);
		expect(loaded.config).toEqual(BUILTIN_CONFIG);
		expect(loaded.warning).toMatch(/invalid/i);
	});

	it("reloads when mtime changes (cache invalidation)", async () => {
		const file = await tempConfigFile(JSON.stringify({ defaults: { timeoutMinutes: 20 } }));
		const first = await loadConfig(file);
		expect(first.config.defaults.timeoutMinutes).toBe(20);

		await writeFile(file, JSON.stringify({ defaults: { timeoutMinutes: 30 } }), "utf8");
		const mtime = (await stat(file)).mtimeMs;
		await utimes(file, new Date(mtime + 5000), new Date(mtime + 500)); // force newer mtime
		const second = await loadConfig(file);
		expect(second.config.defaults.timeoutMinutes).toBe(30);
	});
});

describe("resolveRunOptions (precedence)", () => {
	const cfg: ResolvedConfig = resolveConfig(FULL_CONFIG);

	it("explicit parameters win over config defaults", () => {
		const r = resolveRunOptions({ model: "m-explicit", effort: "high", timeoutMinutes: 45 }, cfg);
		expect(r.model).toBe("m-explicit");
		expect(r.effort).toBe("high");
		expect(r.mode).toBe("plan"); // from config
		expect(r.agent).toBe("coder"); // from config
		expect(r.timeoutMinutes).toBe(45);
		expect(r.timeoutCapped).toBe(false);
	});

	it("falls back to config defaults, then builtin", () => {
		const r = resolveRunOptions({}, cfg);
		expect(r.model).toBe("gemini-3.7-flash-high");
		expect(r.effort).toBe("medium");
		expect(r.timeoutMinutes).toBe(20);

		const builtin = resolveRunOptions({}, resolveConfig(undefined));
		expect(builtin.timeoutMinutes).toBe(10); // DEFAULT_TIMEOUT_MIN
		expect(builtin.model).toBeUndefined();
	});

	it("clamps timeout to the config cap and flags it", () => {
		const r = resolveRunOptions({ timeoutMinutes: 90 }, cfg); // cap 60
		expect(r.timeoutMinutes).toBe(60);
		expect(r.timeoutCapped).toBe(true);
	});

	it("config default above the cap is clamped too", () => {
		const capped = resolveConfig({ defaults: { timeoutMinutes: 45 }, security: { maxTimeoutMinutes: 15 } });
		const r = resolveRunOptions({}, capped);
		expect(r.timeoutMinutes).toBe(15);
		expect(r.timeoutCapped).toBe(true);
	});
});

describe("skipPermissionsBlocked (double opt-in)", () => {
	it("blocks skipPermissions unless the config flag is set", () => {
		const strict = resolveConfig(undefined);
		expect(skipPermissionsBlocked(true, strict)).toMatch(/allowSkipPermissions/);
		expect(skipPermissionsBlocked(false, strict)).toBeUndefined();
		expect(skipPermissionsBlocked(undefined, strict)).toBeUndefined();

		const permissive = resolveConfig({ security: { allowSkipPermissions: true } });
		expect(skipPermissionsBlocked(true, permissive)).toBeUndefined();
	});
});
