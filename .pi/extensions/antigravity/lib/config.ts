/**
 * Project configuration for the antigravity extension.
 *
 * Optional file: `.pi/antigravity.json` relative to the session cwd.
 * Precedence: explicit tool parameters > project config > built-in defaults.
 *
 * The file is optional; when present but invalid, the extension warns once
 * and falls back to built-in defaults. Loaded results are cached per path
 * and re-loaded when mtimeMs changes.
 */

import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import type { SameCwdStrategy } from "./parallelism.js";

export const ANTIGRAVITY_CONFIG_REL = ".pi/antigravity.json";

export const DEFAULT_TIMEOUT_MIN = 10;
export const HARD_MAX_TIMEOUT_MIN = 120;
export const DEFAULT_MAX_PROMPT_CHARS = 100_000;
export const DEFAULT_STEP_THROTTLE_MS = 500;
export const DEFAULT_HEARTBEAT_MS = 10_000;

const Effort = Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")]);
const Mode = Type.Union([Type.Literal("accept-edits"), Type.Literal("plan")]);

export const AntigravityConfigSchema = Type.Object({
	defaults: Type.Optional(
		Type.Object({
			model: Type.Optional(Type.String()),
			agent: Type.Optional(Type.String()),
			effort: Type.Optional(Effort),
			mode: Type.Optional(Mode),
			timeoutMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: HARD_MAX_TIMEOUT_MIN })),
		}),
	),
	security: Type.Optional(
		Type.Object({
			/** Double opt-in for skipPermissions: both the tool param AND this flag must be true. */
			allowSkipPermissions: Type.Optional(Type.Boolean()),
			/** Hard cap for timeoutMinutes; also binds explicit tool parameters. */
			maxTimeoutMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: HARD_MAX_TIMEOUT_MIN })),
			maxPromptChars: Type.Optional(Type.Integer({ minimum: 1_000 })),
		}),
	),
	streaming: Type.Optional(
		Type.Object({
			stepThrottleMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 10_000 })),
			showToolOutput: Type.Optional(Type.Boolean()),
			heartbeatMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 60_000 })),
		}),
	),
	parallelism: Type.Optional(
		Type.Object({
			/** What to do when another agy run holds the same cwd: fail fast (default) or queue. */
			sameCwd: Type.Optional(Type.Union([Type.Literal("fail"), Type.Literal("wait")])),
		}),
	),
	limits: Type.Optional(
		Type.Object({
			/** Output truncation thresholds (only when outputMode is "tail"). Defaults match pi: 50KB / 2000 lines. */
			maxOutputBytes: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 10_000_000 })),
			maxOutputLines: Type.Optional(Type.Integer({ minimum: 10, maximum: 100_000 })),
		}),
	),
});

export type AntigravityConfigFile = Static<typeof AntigravityConfigSchema>;

export interface ResolvedConfig {
	defaults: {
		model?: string;
		agent?: string;
		effort?: "low" | "medium" | "high";
		mode?: "accept-edits" | "plan";
		timeoutMinutes?: number;
	};
	security: {
		allowSkipPermissions: boolean;
		maxTimeoutMinutes: number;
		maxPromptChars: number;
	};
	streaming: {
		stepThrottleMs: number;
		showToolOutput: boolean;
		heartbeatMs: number;
	};
	parallelism: {
		sameCwd: SameCwdStrategy;
	};
	limits: {
		maxOutputBytes: number;
		maxOutputLines: number;
	};
}

export const BUILTIN_CONFIG: ResolvedConfig = {
	defaults: {},
	security: {
		allowSkipPermissions: false,
		maxTimeoutMinutes: HARD_MAX_TIMEOUT_MIN,
		maxPromptChars: DEFAULT_MAX_PROMPT_CHARS,
	},
	streaming: {
		stepThrottleMs: DEFAULT_STEP_THROTTLE_MS,
		showToolOutput: true,
		heartbeatMs: DEFAULT_HEARTBEAT_MS,
	},
	parallelism: {
		sameCwd: "fail",
	},
	limits: {
		maxOutputBytes: DEFAULT_MAX_BYTES,
		maxOutputLines: DEFAULT_MAX_LINES,
	},
};

/** Normalize a parsed config file onto full defaults (only known keys). */
export function resolveConfig(file: AntigravityConfigFile | undefined): ResolvedConfig {
	const f = file ?? ({} as AntigravityConfigFile);
	const d = f.defaults ?? {};
	const s = f.security ?? {};
	const st = f.streaming ?? {};
	const par = f.parallelism ?? {};
	const lim = f.limits ?? {};
	return {
		defaults: {
			...(d.model !== undefined ? { model: d.model } : {}),
			...(d.agent !== undefined ? { agent: d.agent } : {}),
			...(d.effort !== undefined ? { effort: d.effort } : {}),
			...(d.mode !== undefined ? { mode: d.mode } : {}),
			...(d.timeoutMinutes !== undefined ? { timeoutMinutes: d.timeoutMinutes } : {}),
		},
		security: {
			allowSkipPermissions: s.allowSkipPermissions ?? BUILTIN_CONFIG.security.allowSkipPermissions,
			maxTimeoutMinutes: s.maxTimeoutMinutes ?? BUILTIN_CONFIG.security.maxTimeoutMinutes,
			maxPromptChars: s.maxPromptChars ?? BUILTIN_CONFIG.security.maxPromptChars,
		},
		streaming: {
			stepThrottleMs: st.stepThrottleMs ?? BUILTIN_CONFIG.streaming.stepThrottleMs,
			showToolOutput: st.showToolOutput ?? BUILTIN_CONFIG.streaming.showToolOutput,
			heartbeatMs: st.heartbeatMs ?? BUILTIN_CONFIG.streaming.heartbeatMs,
		},
		parallelism: {
			sameCwd: par.sameCwd ?? BUILTIN_CONFIG.parallelism.sameCwd,
		},
		limits: {
			maxOutputBytes: lim.maxOutputBytes ?? BUILTIN_CONFIG.limits.maxOutputBytes,
			maxOutputLines: lim.maxOutputLines ?? BUILTIN_CONFIG.limits.maxOutputLines,
		},
	};
}

export interface LoadedConfig {
	config: ResolvedConfig;
	/** Present only the first time an invalid config file is seen at this path. */
	warning?: string;
}

interface CacheEntry {
	mtimeMs: number;
	loaded: LoadedConfig;
}

const cache = new Map<string, CacheEntry>();
const warnedPaths = new Set<string>();

/**
 * Load `.pi/antigravity.json` (or an explicit absolute path, for tests).
 * Never throws: missing file → builtin defaults without warning; invalid
 * file → builtin defaults with a once-per-path warning.
 */
export async function loadConfig(configPath: string): Promise<LoadedConfig> {
	const path = resolve(configPath);
	let mtimeMs: number;
	try {
		mtimeMs = (await stat(path)).mtimeMs;
	} catch {
		return { config: BUILTIN_CONFIG };
	}
	const cached = cache.get(path);
	if (cached && cached.mtimeMs === mtimeMs) {
		// Only surface the warning on the first load of an invalid file.
		return cached.loaded.warning ? { config: cached.loaded.config } : cached.loaded;
	}
	const loaded = await readAndValidate(path);
	cache.set(path, { mtimeMs, loaded });
	return loaded;
}

async function readAndValidate(path: string): Promise<LoadedConfig> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (e) {
		return { config: BUILTIN_CONFIG, warning: `cannot read ${path}: ${(e as Error).message}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as unknown;
	} catch (e) {
		return {
			config: BUILTIN_CONFIG,
			warning: `${path} is not valid JSON (${(e as Error).message}); using built-in defaults`,
		};
	}
	if (!Value.Check(AntigravityConfigSchema, parsed)) {
		const issues = [...Value.Errors(AntigravityConfigSchema, parsed)]
			.map((err) => `${(err as { path?: string }).path ?? "/"}: ${err.message}`)
			.join("; ");
		return { config: BUILTIN_CONFIG, warning: `${path} is invalid (${issues}); using built-in defaults` };
	}
	return { config: resolveConfig(parsed as AntigravityConfigFile) };
}

/** Clear the config cache (used by tests). */
export function resetConfigCache(): void {
	cache.clear();
	warnedPaths.clear();
}

export interface RunOptionsParams {
	model?: string | undefined;
	effort?: string | undefined;
	mode?: string | undefined;
	agent?: string | undefined;
	timeoutMinutes?: number | undefined;
}

export interface ResolvedRunOptions {
	model?: string | undefined;
	effort?: "low" | "medium" | "high" | undefined;
	mode?: "accept-edits" | "plan" | undefined;
	agent?: string | undefined;
	timeoutMinutes: number;
	/** True when the requested timeout exceeded the config cap and was reduced. */
	timeoutCapped: boolean;
}

/**
 * Merge tool parameters with project config and built-in defaults.
 * Explicit parameters win; the timeout is clamped to [1, min(config cap, 120)].
 */
export function resolveRunOptions(params: RunOptionsParams, cfg: ResolvedConfig): ResolvedRunOptions {
	const requested = params.timeoutMinutes ?? cfg.defaults.timeoutMinutes ?? DEFAULT_TIMEOUT_MIN;
	const cap = Math.min(cfg.security.maxTimeoutMinutes, HARD_MAX_TIMEOUT_MIN);
	return {
		model: params.model ?? cfg.defaults.model,
		effort: (params.effort ?? cfg.defaults.effort) as ResolvedRunOptions["effort"],
		mode: (params.mode ?? cfg.defaults.mode) as ResolvedRunOptions["mode"],
		agent: params.agent ?? cfg.defaults.agent,
		timeoutMinutes: Math.min(Math.max(requested, 1), cap),
		timeoutCapped: requested > cap,
	};
}

/** Returns an error message when skipPermissions is blocked, else undefined. */
export function skipPermissionsBlocked(skip: boolean | undefined, cfg: ResolvedConfig): string | undefined {
	if (skip && !cfg.security.allowSkipPermissions) {
		return (
			"agy_run: skipPermissions requires the project config " +
			`(.pi/antigravity.json) to set "security.allowSkipPermissions": true ` +
			"(double opt-in: both the tool parameter and the config flag are required)."
		);
	}
	return undefined;
}
