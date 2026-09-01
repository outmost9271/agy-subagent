/**
 * Pure helpers shared by the antigravity extension tools.
 *
 * Kept free of side effects and pi imports so they can be unit-tested
 * without spawning processes or loading the extension host.
 */

import { isAbsolute, resolve } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { AgyEvent, AgyUsage } from "./types.js";
import { OUTPUT_PREVIEW_CHARS, truncateOneline } from "./render.js";

/** Map an agy usage payload onto pi's Usage shape (missing fields default to 0). */
export function toPiUsage(u: AgyUsage | undefined): Usage {
	const input = u?.input_tokens ?? 0;
	const output = u?.output_tokens ?? 0;
	const cacheRead = u?.cache_read_tokens ?? 0;
	const usage: Usage = {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: u?.total_tokens ?? input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	if (u?.thinking_tokens !== undefined) {
		usage.reasoning = u.thinking_tokens;
	}
	return usage;
}

/** Max characters of a tool command echoed in step summaries. */
const COMMAND_PREVIEW_CHARS = 100;

/**
 * Resolve the effective working directory for a run.
 *
 * - Empty/missing values fall back to the session cwd.
 * - A leading "@" (some models prefix tool paths with it, like built-in tools)
 *   is stripped before resolving.
 * - Relative paths resolve against the session cwd.
 */
export function resolveCwd(requested: string | undefined, sessionCwd: string): string {
	let candidate = (requested ?? "").trim();
	if (candidate.startsWith("@")) {
		candidate = candidate.slice(1).trim();
	}
	if (!candidate) {
		return sessionCwd;
	}
	return isAbsolute(candidate) ? candidate : resolve(sessionCwd, candidate);
}

/** One-line progress summary for a DONE step; undefined when nothing worth surfacing. */
export function describeStep(event: AgyEvent, opts?: { showToolOutput?: boolean }): string | undefined {
	if (event.event !== "step_update") {
		return undefined;
	}
	const s = event.step_update;
	if (s.state !== "DONE") {
		return undefined;
	}
	if (s.step_type === "tool" && s.tool_name) {
		const cmd = s.tool_info?.parameters;
		let summary = "";
		if (cmd) {
			const first = (cmd.CommandLine as string) ?? (cmd.command as string) ?? (cmd.path as string) ?? undefined;
			summary = typeof first === "string" ? ` ${first.slice(0, COMMAND_PREVIEW_CHARS)}` : "";
		}
		const showToolOutput = opts?.showToolOutput ?? true;
		const output = s.tool_info?.output;
		if (showToolOutput && output && output.trim()) {
			summary += ` → ${truncateOneline(output, OUTPUT_PREVIEW_CHARS)}`;
		}
		return `[agy] step ${s.step_index} · ${s.tool_name}${summary}`;
	}
	if (s.step_type === "agent_response") {
		const out = s.usage?.output_tokens;
		return `[agy] step ${s.step_index} · response${out ? ` (${out} out tok)` : ""}`;
	}
	if (s.step_type === "checkpoint") {
		return undefined; // Not useful to surface.
	}
	if (s.step_type === "user_input") {
		return undefined;
	}
	return `[agy] step ${s.step_index} · ${s.step_type}`;
}
