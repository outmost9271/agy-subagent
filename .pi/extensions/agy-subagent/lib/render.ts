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

import type { AgyEvent, AgyStepUpdate } from "./types.js";
import { describeStep } from "./utils.js";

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
	/**
	 * Chars generated so far: sum of `text_delta` chunks (response streaming)
	 * plus tool output, counted at most once per step to avoid double counting
	 * when the same output appears on both ACTIVE and DONE updates.
	 */
	charsGenerated: number;
	/** Internal dedup: step_index whose tool output was already counted. */
	lastToolOutputStep: number;
}

export function createRunProgress(startedAt = Date.now()): RunProgress {
	return {
		startedAt,
		lastStepIndex: 0,
		doneSteps: 0,
		tokensIn: 0,
		tokensOut: 0,
		charsGenerated: 0,
		lastToolOutputStep: -1,
	};
}

/** Fold a step_update into the running progress (mutates and returns it). */
export function applyStepUpdate(p: RunProgress, s: AgyStepUpdate): RunProgress {
	if (s.step_index > p.lastStepIndex) {
		p.lastStepIndex = s.step_index;
	}
	// Response streaming deltas (agent_response steps): always deltas, never cumulative.
	if (s.text_delta) {
		p.charsGenerated += s.text_delta.length;
	}
	// Tool output: counted at most once per step (may appear on ACTIVE and/or DONE).
	const output = s.tool_info?.output;
	if (output && p.lastToolOutputStep !== s.step_index) {
		p.charsGenerated += output.length;
		p.lastToolOutputStep = s.step_index;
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
	const chars = p.charsGenerated > 0 ? ` · ${formatTokens(p.charsGenerated)} chars` : "";
	return `[agy] ▸ step ${step} · ${tool} · running…${chars} · ${formatTokens(p.tokensIn)} in/${formatTokens(p.tokensOut)} out · ${elapsed}`;
}

export interface ReporterOptions {
	/** Sink for progress lines (wired to onUpdate in index.ts). */
	emit: (line: string) => void;
	/** Min interval between ACTIVE-step / delta updates. */
	throttleMs: number;
	/** Max silence interval: a heartbeat line is emitted when exceeded. */
	heartbeatMs: number;
	/** Toggle for the tool-output preview on DONE steps (passed to describeStep). */
	showToolOutput?: boolean | undefined;
	/** Injectable clock (epoch ms) for tests; defaults to Date.now. */
	now?: () => number;
	/** Injectable interval scheduler for tests; defaults to setInterval/clearInterval. */
	scheduleInterval?: (handler: () => void, ms: number) => () => void;
}

/**
 * Owns the live progress of a run: folds step_updates into RunProgress and
 * emits throttled progress lines, with a heartbeat that guarantees user
 * feedback even when agy is silent inside a long single step (e.g. one huge
 * agent_response with no intermediate events).
 *
 * The clock and interval scheduler are injectable so throttle/heartbeat
 * rhythm is unit-testable with a simulated clock.
 */
export class RunProgressReporter {
	private readonly progress: RunProgress;
	private readonly emit: (line: string) => void;
	private readonly throttleMs: number;
	private readonly heartbeatMs: number;
	private readonly showToolOutput: boolean;
	private readonly now: () => number;
	private readonly scheduleIntervalOverride: ReporterOptions["scheduleInterval"];
	private lastSentAt: number;
	private stopInterval: (() => void) | undefined;

	constructor(opts: ReporterOptions) {
		this.progress = createRunProgress(opts.now?.() ?? Date.now());
		this.emit = opts.emit;
		this.throttleMs = opts.throttleMs;
		this.heartbeatMs = opts.heartbeatMs;
		this.showToolOutput = opts.showToolOutput ?? true;
		this.now = opts.now ?? (() => Date.now());
		this.scheduleIntervalOverride = opts.scheduleInterval;
		// Start "expired" so the first ACTIVE/delta event emits immediately.
		this.lastSentAt = this.progress.startedAt - this.throttleMs;
	}

	/** Feed one NDJSON event; DONE steps always emit, ACTIVE/deltas are throttled. */
	onEvent(event: AgyEvent): void {
		if (event.event !== "step_update") {
			return;
		}
		const s = event.step_update;
		applyStepUpdate(this.progress, s);
		if (s.state === "ERROR" || s.state === "CANCELLED") {
			this.progress.activeTool = undefined;
			this.send(`[agy] step ${s.step_index} · ${s.tool_name ?? s.step_type} · ${s.state}`);
			return;
		}
		if (s.state === "DONE") {
			const line = describeStep(event, { showToolOutput: this.showToolOutput });
			if (line) {
				this.send(line);
			}
			return;
		}
		if (this.now() - this.lastSentAt >= this.throttleMs) {
			this.send(describeActiveStep(this.progress, this.now()));
		}
	}

	/** Start the heartbeat: guarantees a line at most every heartbeatMs of silence. */
	startHeartbeat(): void {
		if (this.stopInterval) {
			return;
		}
		const schedule =
			this.scheduleIntervalOverride ??
			((handler: () => void, ms: number) => {
				const t = setInterval(handler, ms);
				return () => clearInterval(t);
			});
		// Poll frequently; emit at most once per heartbeatMs of silence.
		this.stopInterval = schedule(() => this.checkHeartbeat(), Math.min(this.heartbeatMs, 1000));
	}

	/** Called by the interval; public so tests can drive it with a fake clock. */
	checkHeartbeat(): void {
		if (this.now() - this.lastSentAt >= this.heartbeatMs) {
			this.send(describeActiveStep(this.progress, this.now()));
		}
	}

	stopHeartbeat(): void {
		this.stopInterval?.();
		this.stopInterval = undefined;
	}

	/** Snapshot for tool result details. */
	snapshot() {
		return {
			stepsDone: this.progress.doneSteps,
			tokensIn: this.progress.tokensIn,
			tokensOut: this.progress.tokensOut,
		};
	}

	private send(line: string): void {
		this.lastSentAt = this.now();
		this.emit(line);
	}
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
