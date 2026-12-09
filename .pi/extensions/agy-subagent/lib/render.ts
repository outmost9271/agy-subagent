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

import {
	displayText,
	formatStepDuration,
	isFailedStepState,
	stepIcon,
	truncateToWidth,
	type TraceSnapshot,
	type TraceStep,
} from "./trace.js";
import { isSuccessfulStatus, type AgyEvent, type AgyRunDetails, type AgyStepUpdate } from "./types.js";
import { describeStep } from "./utils.js";

/** Min interval between ACTIVE-step progress updates (throttle). */
export const ACTIVE_THROTTLE_MS = 500;

/** Max characters of a tool output preview on DONE steps. */
export const OUTPUT_PREVIEW_CHARS = 200;

const MAX_TASK_LINES = 6;
const MAX_TASK_CHARS = 480;
const MAX_RESPONSE_LINES = 120;
const MAX_RESPONSE_CHARS = 16_000;
const MAX_LEGACY_TRACE_LINES = 40;
const LIVE_VISIBLE_STEPS = 10;
const MAX_ROW_NAME_COLS = 24;
const MAX_ROW_TARGET_COLS = 44;
const MAX_ROW_ERROR_COLS = 72;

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

export interface LiveRunState {
	stepIndex: number;
	doneSteps: number;
	activeTool?: string | undefined;
	tokensIn: number;
	tokensOut: number;
	charsGenerated: number;
	elapsedSeconds: number;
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

	/** Live snapshot for partial TUI rendering. */
	liveSnapshot(): LiveRunState {
		return {
			stepIndex: this.progress.lastStepIndex,
			doneSteps: this.progress.doneSteps,
			...(this.progress.activeTool !== undefined ? { activeTool: this.progress.activeTool } : {}),
			tokensIn: this.progress.tokensIn,
			tokensOut: this.progress.tokensOut,
			charsGenerated: this.progress.charsGenerated,
			elapsedSeconds: Math.max(0, (this.now() - this.progress.startedAt) / 1000),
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
	const parts = [`"${truncateOneline(displayText(a.prompt), 80)}"`];
	if (a.cwd) parts.push(displayText(a.cwd));
	if (a.model) parts.push(`model=${displayText(a.model)}`);
	if (a.effort) parts.push(`effort=${displayText(a.effort)}`);
	if (a.mode) parts.push(`mode=${displayText(a.mode)}`);
	if (a.agent) parts.push(`agent=${displayText(a.agent)}`);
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

/** Subset of Pi's Theme used by pure TUI formatters (keeps lib/ free of pi imports). */
export type RenderThemeColor =
	"toolTitle" | "toolOutput" | "success" | "error" | "warning" | "accent" | "muted" | "dim";

export interface RenderTheme {
	fg(color: RenderThemeColor, text: string): string;
	bold(text: string): string;
}

function truncateMultiline(
	text: string,
	maxLines: number,
	maxChars: number,
): { text: string; truncated: boolean; hiddenLines: number; totalChars: number } {
	const totalChars = text.length;
	const lines = text.split("\n");
	const kept: string[] = [];
	let chars = 0;
	let truncated = false;

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		if (kept.length >= maxLines) {
			truncated = true;
			break;
		}
		const sep = kept.length > 0 ? 1 : 0;
		if (chars + sep + line.length > maxChars) {
			const remaining = Math.max(1, maxChars - chars - sep);
			kept.push(`${line.slice(0, Math.max(1, remaining - 1))}…`);
			truncated = true;
			break;
		}
		kept.push(line);
		chars += sep + line.length;
	}

	const hiddenLines = Math.max(0, lines.length - kept.length);
	return { text: kept.join("\n"), truncated, hiddenLines, totalChars };
}

/** Format agy_run call header (collapsed: 1 line; expanded: adds a bounded Task block when needed). */
export function renderRunCall(args: RunHeaderArgs, expanded: boolean, theme: RenderTheme): string {
	let content = theme.fg("toolTitle", theme.bold("agy_run "));
	content += theme.fg("dim", formatRunHeader(args));

	if (expanded && typeof args.prompt === "string") {
		const cleaned = displayText(args.prompt).trim();
		const alreadyFullyInHeader = !cleaned.includes("\n") && cleaned.length <= 80;
		if (cleaned && !alreadyFullyInHeader) {
			const bounded = truncateMultiline(cleaned, MAX_TASK_LINES, MAX_TASK_CHARS);
			const taskLines = bounded.text.split("\n").map((line) => `  ${line}`);
			content += `\n${theme.fg("dim", "Task:")}\n${theme.fg("toolOutput", taskLines.join("\n"))}`;
			if (bounded.truncated) {
				const extra =
					bounded.hiddenLines > 0
						? `+${bounded.hiddenLines} more line(s), ${bounded.totalChars} chars total`
						: `${bounded.totalChars} chars total`;
				content += `\n${theme.fg("dim", `  … (${extra})`)}`;
			}
		}
	}
	return content;
}

function renderStepRow(step: TraceStep, theme: RenderTheme): string[] {
	const icon = stepIcon(step.state);
	const label = `#${step.index + 1}`;
	const name = truncateToWidth(step.name, MAX_ROW_NAME_COLS);

	let head: string;
	if (step.state === "DONE") {
		head = `  ${theme.fg("success", icon)} ${theme.fg("dim", label)} ${theme.fg("toolOutput", name)}`;
	} else if (isFailedStepState(step.state)) {
		head = `  ${theme.fg("error", icon)} ${theme.fg("error", label)} ${theme.fg("error", theme.bold(name))}`;
	} else {
		head = `  ${theme.fg("accent", icon)} ${theme.fg("accent", label)} ${theme.fg("accent", theme.bold(name))}`;
	}

	const parts = [head];
	if (step.target) {
		parts.push(theme.fg("muted", truncateToWidth(step.target, MAX_ROW_TARGET_COLS)));
	}
	if (step.state === "ACTIVE") {
		parts.push(theme.fg("accent", "running…"));
	} else if (step.durationSeconds !== undefined) {
		parts.push(theme.fg("dim", `(${formatStepDuration(step.durationSeconds)})`));
	}

	const rows = [parts.join(" ")];
	if (step.subagentSummary) {
		rows.push(theme.fg("dim", `      ↳ ${truncateToWidth(step.subagentSummary, 56)}`));
	}
	if (step.error) {
		const errLines = displayText(step.error).split("\n");
		for (let i = 0; i < errLines.length; i += 1) {
			const errLine = truncateToWidth(errLines[i] ?? "", MAX_ROW_ERROR_COLS);
			const prefix = i === 0 ? "      ↳ Error: " : "        ";
			rows.push(theme.fg("error", `${prefix}${errLine}`));
		}
	} else if (isFailedStepState(step.state) && step.outputPreview) {
		rows.push(theme.fg("error", `      ↳ Output: ${truncateToWidth(step.outputPreview, MAX_ROW_ERROR_COLS)}`));
	}
	return rows;
}

function selectVisibleSteps(steps: readonly TraceStep[], maxVisibleSteps: number | undefined): TraceStep[] {
	if (maxVisibleSteps === undefined || steps.length <= maxVisibleSteps) {
		return [...steps];
	}
	const tail = steps.slice(-maxVisibleSteps);
	const earlierActive = steps.slice(0, steps.length - maxVisibleSteps).filter((s) => s.state === "ACTIVE");
	if (earlierActive.length === 0) {
		return tail;
	}
	const keepTail = Math.max(0, maxVisibleSteps - earlierActive.length);
	return [...earlierActive.slice(-maxVisibleSteps), ...(keepTail > 0 ? tail.slice(-keepTail) : [])];
}

function renderThemedTrace(
	trace: TraceSnapshot | undefined,
	theme: RenderTheme,
	opts?: { maxVisibleSteps?: number | undefined },
): string[] {
	if (!trace) return [];
	const lines: string[] = [];

	if (Array.isArray(trace.steps)) {
		if (trace.steps.length > 0) {
			const total = trace.totalSteps ?? trace.steps.length;
			const failed = trace.failedSteps ?? trace.steps.filter((s) => isFailedStepState(s.state)).length;
			const visible = selectVisibleSteps(trace.steps, opts?.maxVisibleSteps);
			const hiddenSteps = Math.max(0, total - visible.length);
			const countText = hiddenSteps > 0 ? `last ${visible.length} of ${total}` : String(total);
			let header = theme.fg("dim", `Operations (${countText})`);
			if (failed > 0) {
				header += theme.fg("dim", " · ") + theme.fg("error", `${failed} failed`);
			}
			header += theme.fg("dim", ":");
			lines.push(header);

			if (hiddenSteps > 0) {
				lines.push(theme.fg("dim", `  … ${hiddenSteps} earlier step(s) omitted`));
			}
			for (const step of visible) {
				lines.push(...renderStepRow(step, theme));
			}
		}
	} else if (Array.isArray(trace.lines) && trace.lines.length > 0) {
		// Legacy v0.4.0 snapshot fallback for existing Pi sessions.
		lines.push(theme.fg("dim", "Operation trace (legacy):"));
		const visible = trace.lines.slice(-MAX_LEGACY_TRACE_LINES);
		if (trace.lines.length > MAX_LEGACY_TRACE_LINES) {
			lines.push(theme.fg("dim", `  … ${trace.lines.length - MAX_LEGACY_TRACE_LINES} earlier line(s) omitted`));
		}
		for (const rawLine of visible) {
			lines.push(theme.fg("muted", `  ${displayText(rawLine)}`));
		}
	}

	if (trace.path) {
		const label = trace.omitted ? "Raw log (full details)" : "Raw log";
		lines.push(theme.fg("dim", `${label}: ${displayText(trace.path)}`));
	} else if (trace.omitted) {
		lines.push(theme.fg("dim", "Earlier or oversized output omitted from this view."));
	}
	if (trace.warning) {
		lines.push(theme.fg("warning", `⚠ ${displayText(trace.warning)}`));
	}
	return lines;
}

function findActiveStep(trace: TraceSnapshot | undefined): TraceStep | undefined {
	if (!trace?.steps?.length) return undefined;
	for (let i = trace.steps.length - 1; i >= 0; i -= 1) {
		const step = trace.steps[i];
		if (step?.state === "ACTIVE") return step;
	}
	return undefined;
}

function formatLiveStatusLine(
	live: LiveRunState | undefined,
	trace: TraceSnapshot | undefined,
	fallbackText: string | undefined,
	expanded: boolean,
	theme: RenderTheme,
): string {
	if (!live) {
		const cleaned = fallbackText
			? truncateOneline(displayText(fallbackText).replace(/^\[agy\]\s*/, ""), 160)
			: "running…";
		return `${theme.fg("accent", "▸")} ${theme.fg("muted", cleaned)}`;
	}

	const activeStep = findActiveStep(trace);
	const failed = trace?.failedSteps ?? trace?.steps?.filter((s) => isFailedStepState(s.state)).length ?? 0;
	const hasVisibleSteps = Boolean(trace?.steps?.length);

	const parts: string[] = [];
	if (!expanded && activeStep) {
		const target = activeStep.target ? ` ${truncateToWidth(activeStep.target, 36)}` : "";
		const head = theme.fg("accent", `#${activeStep.index + 1} ${truncateToWidth(activeStep.name, MAX_ROW_NAME_COLS)}`);
		parts.push(head + theme.fg("muted", target));
	} else if (!expanded || !hasVisibleSteps) {
		const tool = live.activeTool ? displayText(live.activeTool) : "working";
		parts.push(theme.fg("accent", `step ${live.stepIndex + 1} · ${tool}`));
	} else {
		parts.push(theme.fg("accent", "running…"));
	}

	if (live.doneSteps > 0) {
		parts.push(theme.fg("muted", `${live.doneSteps} done`));
	}
	if (failed > 0) {
		parts.push(theme.fg("error", `${failed} failed`));
	}
	if (live.charsGenerated > 0) {
		parts.push(theme.fg("dim", `${formatTokens(live.charsGenerated)} chars`));
	}
	if (live.tokensIn > 0 || live.tokensOut > 0) {
		parts.push(theme.fg("dim", `${formatTokens(live.tokensIn)} in/${formatTokens(live.tokensOut)} out`));
	}
	parts.push(theme.fg("dim", formatDuration(live.elapsedSeconds)));

	return `${theme.fg("accent", "▸")} ${parts.join(theme.fg("dim", " · "))}`;
}

export interface RenderRunResultInput {
	content: ReadonlyArray<{ type: string; text?: string }>;
	details: unknown;
	expanded: boolean;
	isPartial: boolean;
	isError: boolean;
}

interface PartialRunDetails {
	trace?: TraceSnapshot;
	live?: LiveRunState;
	failure?: boolean;
}

/** Render agy_run result across live, failed, and completed states (collapsed & expanded). */
export function renderRunResult(input: RenderRunResultInput, theme: RenderTheme): string {
	const { content, details, expanded, isPartial, isError } = input;
	const partial = details as PartialRunDetails | undefined;
	const d = details as AgyRunDetails | undefined;
	const trace = partial?.trace;
	const traceLines = expanded
		? renderThemedTrace(trace, theme, isPartial ? { maxVisibleSteps: LIVE_VISIBLE_STEPS } : undefined)
		: [];

	if (isPartial) {
		const lastText = [...content].reverse().find((c) => c.type === "text" && typeof c.text === "string")?.text;
		const statusLine = formatLiveStatusLine(partial?.live, trace, lastText, expanded, theme);
		if (!expanded || traceLines.length === 0) {
			return statusLine;
		}
		return [statusLine, "", ...traceLines].join("\n");
	}

	if (isError || !d?.progress) {
		const firstText = content.find((c) => c.type === "text" && typeof c.text === "string")?.text;
		const error = displayText(firstText ?? "agy_run failed");
		if (!expanded) {
			return theme.fg("error", `✗ ${truncateOneline(error, 200)}`);
		}
		const bounded = truncateMultiline(error, MAX_RESPONSE_LINES, MAX_RESPONSE_CHARS);
		const lines = [theme.fg("error", `✗ ${bounded.text}`)];
		if (bounded.truncated) {
			lines.push(theme.fg("dim", `… (${bounded.hiddenLines} more line(s) omitted in view)`));
		}
		if (traceLines.length > 0) {
			lines.push("", ...traceLines);
		}
		return lines.join("\n");
	}

	const ok = isSuccessfulStatus(d.status);
	const head = `${ok ? "✓" : "✗"} ${formatRunSummary({
		status: d.status,
		conversationId: d.conversationId,
		numTurns: d.numTurns,
		durationSeconds: d.durationSeconds,
		tokensIn: d.progress.tokensIn,
		tokensOut: d.progress.tokensOut,
	})}`;
	const failedOps = trace?.failedSteps ?? trace?.steps?.filter((s) => isFailedStepState(s.state)).length ?? 0;
	const headLine =
		theme.fg(ok ? "success" : "error", head) +
		(failedOps > 0 ? theme.fg("dim", " · ") + theme.fg("error", `${failedOps} op error(s)`) : "");
	const lines: string[] = [headLine];

	// Workspace diffstat (when cwd is a git repo and files changed).
	const ws = d.workspaceChanges;
	if (ws && ws.changed > 0) {
		const safeFiles = ws.files.map((f) => displayText(f));
		let wsLine = theme.fg("accent", `↯ workspace: ${ws.changed} file(s) changed, +${ws.insertions} -${ws.deletions}`);
		if (!expanded && safeFiles.length) {
			wsLine += theme.fg("dim", ` (${truncateOneline(safeFiles.join(", "), 80)})`);
		}
		lines.push(wsLine);
		if (expanded) {
			for (const f of safeFiles.slice(0, 10)) {
				lines.push(theme.fg("dim", `  ${f}`));
			}
			if (safeFiles.length > 10) {
				lines.push(theme.fg("dim", `  … +${safeFiles.length - 10} more`));
			}
		}
	}

	if (!expanded) {
		if (d.response) {
			lines.push("", theme.fg("dim", truncateOneline(displayText(d.response), 160)));
		}
		return lines.join("\n");
	}

	if (traceLines.length > 0) {
		lines.push("", ...traceLines);
	}

	if (d.response) {
		const cleanedResponse = displayText(d.response);
		const bounded = truncateMultiline(cleanedResponse, MAX_RESPONSE_LINES, MAX_RESPONSE_CHARS);
		lines.push("", theme.fg("dim", "Response:"), theme.fg("toolOutput", bounded.text));
		if (bounded.truncated) {
			const hint = d.fullOutputPath
				? `see full output: ${displayText(d.fullOutputPath)}`
				: trace?.path
					? `see raw log: ${displayText(trace.path)}`
					: `${bounded.hiddenLines} more line(s) omitted in view`;
			lines.push(theme.fg("dim", `… (response truncated in view; ${hint})`));
		}
	}

	if (d.softDeniedNotices?.length) {
		lines.push("", theme.fg("warning", "Permission notices:"));
		for (const n of d.softDeniedNotices) {
			lines.push(theme.fg("warning", `  ⚠ ${truncateOneline(displayText(n), 160)}`));
		}
	}

	if (d.fullOutputPath) {
		lines.push("", theme.fg("dim", `Full output: ${displayText(d.fullOutputPath)}`));
	}

	if (d.stderrTail?.length) {
		lines.push("", theme.fg("dim", "Diagnostics:"));
		for (const l of d.stderrTail) {
			lines.push(theme.fg("dim", `  ${displayText(l)}`));
		}
	}

	return lines.join("\n");
}
