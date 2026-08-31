/**
 * Pure formatting helpers for agy_run live progress and TUI rendering.
 *
 * Strings in, strings out: no pi/tui imports here, so everything is
 * unit-testable. The Component wiring (renderCall/renderResult) lives in
 * index.ts.
 *
 * Assumption: `step_update.usage` reports per-step deltas, so cumulative
 * totals are obtained by summing DONE steps only (ACTIVE events are ignored
 * to avoid double counting). The authoritative totals come from
 * `result.usage` at the end of the run.
 */

import type { AgyStepUpdate } from "./types.js";

/** Min interval between ACTIVE-step progress updates (throttle). */
export const ACTIVE_THROTTLE_MS = 500;

/** Max characters of a tool output preview on DONE steps. */
export const OUTPUT_PREVIEW_CHARS = 200;

export interface RunProgress {
	/** Epoch ms when the run started. */
	startedAt: number;
	/** Highest step_index seen so far. */
	lastStepIndex: number;
	/** Number of DONE steps observed (tool calls + responses). */
	doneSteps: number;
	/** Name of the step currently ACTIVE, if any. */
	activeTool?: string | undefined;
	tokensIn: number;
	tokensOut: number;
}

export function createRunProgress(startedAt = Date.now()): RunProgress {
	return { startedAt, lastStepIndex: 0, doneSteps: 0, tokensIn: 0, tokensOut: 0 };
}

/** Fold a step_update into the running progress (mutates and returns it). */
export function applyStepUpdate(p: RunProgress, s: AgyStepUpdate): RunProgress {
	if (s.step_index > p.lastStepIndex) {
		p.lastStepIndex = s.step_index;
	}
	if (s.state === "DONE") {
		p.doneSteps += 1;
		p.activeTool = undefined;
		if (s.usage) {
			p.tokensIn += s.usage.input_tokens ?? 0;
			p.tokensOut += s.usage.output_tokens ?? 0;
		}
	} else {
		p.activeTool = s.tool_name;
	}
	return p;
}

/** Compact token count: 999 → "999", 3200 → "3.2k", 1200000 → "1.2M". */
export function formatTokens(n: number): string {
	if (n >= 1_000_000) {
		return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
	}
	if (n >= 1_000) {
		return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
	}
	return String(n);
}

/** Compact duration: 42s · 1m05s · 1h02m. */
export function formatDuration(totalSeconds: number): string {
	const s = Math.max(0, Math.floor(totalSeconds));
	if (s < 60) {
		return `${s}s`;
	}
	const m = Math.floor(s / 60);
	if (m < 60) {
		return `${m}m${String(s % 60).padStart(2, "0")}s`;
	}
	const h = Math.floor(m / 60);
	return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

/** Collapse to a single line, trimming and appending an ellipsis when cut. */
export function truncateOneline(s: string, max: number): string {
	const oneline = s.replace(/\s+/g, " ").trim();
	return oneline.length <= max ? oneline : `${oneline.slice(0, Math.max(1, max - 1))}…`;
}

/** Live progress line for an ACTIVE step (throttled by the caller). */
export function describeActiveStep(p: RunProgress, now: number): string {
	const step = p.lastStepIndex + 1;
	const tool = p.activeTool ?? "working";
	const elapsed = formatDuration((now - p.startedAt) / 1000);
	return `[agy] ▸ step ${step} · ${tool} · running… · ${formatTokens(p.tokensIn)} in/${formatTokens(p.tokensOut)} out · ${elapsed}`;
}

export interface RunHeaderArgs {
	prompt: string;
	cwd?: string | undefined;
	model?: string | undefined;
	effort?: string | undefined;
	mode?: string | undefined;
	agent?: string | undefined;
}

/** Compact one-line header for renderCall. */
export function formatRunHeader(a: RunHeaderArgs): string {
	const parts = [`"${truncateOneline(a.prompt, 80)}"`];
	if (a.cwd) parts.push(a.cwd);
	if (a.model) parts.push(`model=${a.model}`);
	if (a.effort) parts.push(`effort=${a.effort}`);
	if (a.mode) parts.push(`mode=${a.mode}`);
	if (a.agent) parts.push(`agent=${a.agent}`);
	return parts.join(" · ");
}

export interface RunSummary {
	status: string;
	conversationId: string;
	numTurns: number;
	durationSeconds: number;
	tokensIn: number;
	tokensOut: number;
}

/** Compact footer line for renderResult. */
export function formatRunSummary(d: RunSummary): string {
	return (
		`${d.status} · ${d.numTurns} turn(s) · ${formatDuration(d.durationSeconds)} · ` +
		`${formatTokens(d.tokensIn)} in/${formatTokens(d.tokensOut)} out · conv ${d.conversationId}`
	);
}
