/**
 * Formatting helpers and width-aware TUI component for agy_run live progress
 * and result rendering.
 *
 * Assumption: `step_update.usage` reports per-step deltas, so cumulative
 * totals are obtained by summing DONE steps only (ACTIVE events are ignored
 * to avoid double counting). The authoritative totals come from
 * `result.usage` at the end of the run.
 */

import {
	truncateToWidth as piTruncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
} from "@earendil-works/pi-tui";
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

const MAX_RESPONSE_LINES = 120;
const MAX_RESPONSE_CHARS = 16_000;
const MAX_ROW_NAME_COLS = 24;
const DEFAULT_RENDER_WIDTH = 80;
const WIDE_PREVIEW_MIN_WIDTH = 100;
const MIN_OUTPUT_PREVIEW_COLS = 16;
const TARGET_SHARE_WITH_PREVIEW = 0.62;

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
	/** Optional 1s UI refresh hook (TUI only); does not alter emit/heartbeat silence tracking. */
	onTick?: (() => void) | undefined;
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
	private readonly onTick: (() => void) | undefined;
	private readonly now: () => number;
	private readonly scheduleIntervalOverride: ReporterOptions["scheduleInterval"];
	private lastSentAt: number;
	private lastRenderedSecond = -1;
	private stopInterval: (() => void) | undefined;

	constructor(opts: ReporterOptions) {
		this.progress = createRunProgress(opts.now?.() ?? Date.now());
		this.emit = opts.emit;
		this.throttleMs = opts.throttleMs;
		this.heartbeatMs = opts.heartbeatMs;
		this.showToolOutput = opts.showToolOutput ?? true;
		this.onTick = opts.onTick;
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
		const now = this.now();
		if (now - this.lastSentAt >= this.heartbeatMs) {
			this.send(describeActiveStep(this.progress, now));
			return;
		}
		if (this.onTick) {
			const elapsedSec = Math.max(0, Math.floor((now - this.progress.startedAt) / 1000));
			if (elapsedSec !== this.lastRenderedSecond) {
				this.lastRenderedSecond = elapsedSec;
				this.onTick();
			}
		}
	}

	/** Current active-step status text for live UI tick updates. */
	activeStatusText(): string {
		return describeActiveStep(this.progress, this.now());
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
		const now = this.now();
		this.lastSentAt = now;
		this.lastRenderedSecond = Math.max(0, Math.floor((now - this.progress.startedAt) / 1000));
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

function formatRunMeta(a: RunHeaderArgs): string[] {
	const parts: string[] = [];
	if (a.cwd) parts.push(displayText(a.cwd));
	if (a.model) parts.push(`model=${displayText(a.model)}`);
	if (a.effort) parts.push(`effort=${displayText(a.effort)}`);
	if (a.mode) parts.push(`mode=${displayText(a.mode)}`);
	if (a.agent) parts.push(`agent=${displayText(a.agent)}`);
	return parts;
}

/** Compact one-line header for renderCall. */
export function formatRunHeader(a: RunHeaderArgs): string {
	return [`"${truncateOneline(displayText(a.prompt), 80)}"`, ...formatRunMeta(a)].join(" · ");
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

/** Format agy_run call header (collapsed: 1 line; expanded: full Task without repeating a truncated header summary). */
export function renderRunCall(args: RunHeaderArgs, expanded: boolean, theme: RenderTheme): string {
	const cleaned = typeof args.prompt === "string" ? displayText(args.prompt) : "";
	const alreadyFullyInHeader = cleaned === truncateOneline(cleaned, 80);
	const showTaskBlock = expanded && Boolean(cleaned) && !alreadyFullyInHeader;

	if (!showTaskBlock) {
		return theme.fg("toolTitle", theme.bold("agy_run ")) + theme.fg("dim", formatRunHeader(args));
	}

	const meta = formatRunMeta(args).join(" · ");
	let content = meta
		? theme.fg("toolTitle", theme.bold("agy_run ")) + theme.fg("dim", meta)
		: theme.fg("toolTitle", theme.bold("agy_run"));
	const taskLines = cleaned.split("\n").map((line) => `  ${line}`);
	content += `\n${theme.fg("dim", "Task:")}\n${theme.fg("toolOutput", taskLines.join("\n"))}`;
	return content;
}

function renderStepRow(step: TraceStep, theme: RenderTheme, width: number): string[] {
	const safeWidth = Math.max(1, Math.floor(width));
	const icon = stepIcon(step.state);
	const label = `#${step.index + 1}`;
	const maxNameCols = Math.min(MAX_ROW_NAME_COLS, Math.max(1, safeWidth - 16));
	const name = truncateToWidth(step.name, maxNameCols);

	let head: string;
	if (step.state === "DONE") {
		head = `  ${theme.fg("success", icon)} ${theme.fg("dim", label)} ${theme.fg("toolOutput", name)}`;
	} else if (isFailedStepState(step.state)) {
		head = `  ${theme.fg("error", icon)} ${theme.fg("error", label)} ${theme.fg("error", theme.bold(name))}`;
	} else {
		head = `  ${theme.fg("accent", icon)} ${theme.fg("accent", label)} ${theme.fg("accent", theme.bold(name))}`;
	}

	let tailText = "";
	let tailStyled: string | undefined;
	if (step.state === "ACTIVE") {
		tailText = "running…";
		tailStyled = theme.fg("accent", tailText);
	} else if (step.durationSeconds !== undefined) {
		tailText = `(${formatStepDuration(step.durationSeconds)})`;
		tailStyled = theme.fg("dim", tailText);
	}

	const headCols = visibleWidth(`  ${icon} ${label} ${name}`);
	const tailCols = tailText ? 1 + visibleWidth(tailText) : 0;
	const remaining = safeWidth - headCols - tailCols;

	const cleanTarget = step.target ? displayText(step.target).replace(/\s+/g, " ").trim() : "";
	const cleanPreview =
		step.state === "DONE" && safeWidth >= WIDE_PREVIEW_MIN_WIDTH && step.outputPreview
			? displayText(step.outputPreview).replace(/\s+/g, " ").trim()
			: "";

	let targetText = "";
	let previewText = "";

	if (cleanTarget && cleanPreview) {
		const targetFullCols = visibleWidth(cleanTarget);
		const previewFullCols = visibleWidth(cleanPreview);
		const availableBoth = remaining - 4; // " " before target + " → " before preview
		if (availableBoth >= MIN_OUTPUT_PREVIEW_COLS + 8) {
			let targetBudget: number;
			let previewBudget: number;
			if (targetFullCols + previewFullCols <= availableBoth) {
				targetBudget = targetFullCols;
				previewBudget = previewFullCols;
			} else {
				const baseTarget = Math.max(8, Math.floor(availableBoth * TARGET_SHARE_WITH_PREVIEW));
				const basePreview = availableBoth - baseTarget;
				if (targetFullCols < baseTarget) {
					targetBudget = targetFullCols;
					previewBudget = availableBoth - targetBudget;
				} else if (previewFullCols < basePreview) {
					previewBudget = previewFullCols;
					targetBudget = availableBoth - previewBudget;
				} else {
					targetBudget = baseTarget;
					previewBudget = basePreview;
				}
			}
			if (previewBudget >= MIN_OUTPUT_PREVIEW_COLS) {
				targetText = truncateToWidth(cleanTarget, targetBudget);
				previewText = truncateToWidth(cleanPreview, previewBudget);
			} else if (remaining > 2) {
				targetText = truncateToWidth(cleanTarget, remaining - 1);
			}
		} else if (remaining > 2) {
			targetText = truncateToWidth(cleanTarget, remaining - 1);
		}
	} else if (cleanTarget) {
		if (remaining > 2) {
			targetText = truncateToWidth(cleanTarget, remaining - 1);
		}
	} else if (cleanPreview) {
		const previewBudget = remaining - 3; // " → "
		if (previewBudget >= MIN_OUTPUT_PREVIEW_COLS) {
			previewText = truncateToWidth(cleanPreview, previewBudget);
		}
	}

	const parts = [head];
	if (targetText) {
		parts.push(theme.fg("muted", targetText));
	}
	if (previewText) {
		parts.push(`${theme.fg("dim", "→")} ${theme.fg("dim", previewText)}`);
	}
	if (tailStyled) {
		parts.push(tailStyled);
	}

	let mainRow = parts.join(" ");
	if (visibleWidth(mainRow) > safeWidth) {
		mainRow = piTruncateToWidth(mainRow, safeWidth, "…");
	}

	const rows = [mainRow];
	if (step.subagentSummary) {
		const subBudget = Math.max(12, safeWidth - 8);
		rows.push(theme.fg("dim", `      ↳ ${truncateToWidth(step.subagentSummary, subBudget)}`));
	}
	if (step.error) {
		const errLines = displayText(step.error).split("\n");
		for (let i = 0; i < errLines.length; i += 1) {
			const prefix = i === 0 ? "      ↳ Error: " : "        ";
			const errBudget = Math.max(12, safeWidth - visibleWidth(prefix));
			const errLine = truncateToWidth(errLines[i] ?? "", errBudget);
			rows.push(theme.fg("error", `${prefix}${errLine}`));
		}
	} else if (isFailedStepState(step.state) && step.outputPreview) {
		const prefix = "      ↳ Output: ";
		const outBudget = Math.max(12, safeWidth - visibleWidth(prefix));
		rows.push(theme.fg("error", `${prefix}${truncateToWidth(step.outputPreview, outBudget)}`));
	}
	return rows;
}

function renderThemedTrace(trace: TraceSnapshot | undefined, theme: RenderTheme, width: number): string[] {
	if (!trace) return [];
	const lines: string[] = [];

	if (Array.isArray(trace.steps)) {
		if (trace.steps.length > 0) {
			const total = trace.totalSteps ?? trace.steps.length;
			const failed = trace.failedSteps ?? trace.steps.filter((s) => isFailedStepState(s.state)).length;
			const visible = trace.steps;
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
				lines.push(...renderStepRow(step, theme, width));
			}
		}
	} else if (Array.isArray(trace.lines) && trace.lines.length > 0) {
		// Legacy v0.4.0 snapshot fallback for existing Pi sessions.
		lines.push(theme.fg("dim", "Operation trace (legacy):"));
		for (const rawLine of trace.lines) {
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
	width: number,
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
		const targetCols = Math.max(20, Math.min(80, width - 44));
		const target = activeStep.target ? ` ${truncateToWidth(activeStep.target, targetCols)}` : "";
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
export function renderRunResult(input: RenderRunResultInput, theme: RenderTheme, width = DEFAULT_RENDER_WIDTH): string {
	const safeWidth = Math.max(1, Math.floor(width));
	const { content, details, expanded, isPartial, isError } = input;
	const partial = details as PartialRunDetails | undefined;
	const d = details as AgyRunDetails | undefined;
	const trace = partial?.trace;
	const traceLines = expanded ? renderThemedTrace(trace, theme, safeWidth) : [];

	if (isPartial) {
		const lastText = [...content].reverse().find((c) => c.type === "text" && typeof c.text === "string")?.text;
		const statusLine = formatLiveStatusLine(partial?.live, trace, lastText, expanded, theme, safeWidth);
		if (!expanded || traceLines.length === 0) {
			return statusLine;
		}
		return [...traceLines, "", statusLine].join("\n");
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
	const summaryLine =
		theme.fg(ok ? "success" : "error", head) +
		(failedOps > 0 ? theme.fg("dim", " · ") + theme.fg("error", `${failedOps} op error(s)`) : "");
	const lines: string[] = [];
	const withSummary = () => [...(lines[0] === "" ? lines.slice(1) : lines), summaryLine].join("\n");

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
		return withSummary();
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

	if (traceLines.length > 0) {
		lines.push("", ...traceLines);
	}

	return withSummary();
}

/** Width-aware Pi TUI component for agy_run results (adapts to Component.render(width)). */
export class AgyRunResultComponent implements Component {
	private input: RenderRunResultInput;
	private theme: RenderTheme;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;
	private cachedTrace: TraceSnapshot | undefined;
	private cachedTraceTheme: RenderTheme | undefined;
	private cachedTraceWidth: number | undefined;
	private cachedTraceWrappedLines: string[] | undefined;

	constructor(input: RenderRunResultInput, theme: RenderTheme) {
		this.input = input;
		this.theme = theme;
	}

	update(input: RenderRunResultInput, theme: RenderTheme): void {
		this.input = input;
		this.theme = theme;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		this.cachedTrace = undefined;
		this.cachedTraceTheme = undefined;
		this.cachedTraceWidth = undefined;
		this.cachedTraceWrappedLines = undefined;
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, Math.floor(width));
		if (this.cachedLines && this.cachedWidth === safeWidth) {
			return this.cachedLines;
		}
		if (this.input.isPartial && this.input.expanded) {
			const partial = this.input.details as PartialRunDetails | undefined;
			const trace = partial?.trace;
			if (trace) {
				let wrappedTrace = this.cachedTraceWrappedLines;
				if (
					!wrappedTrace ||
					this.cachedTrace !== trace ||
					this.cachedTraceTheme !== this.theme ||
					this.cachedTraceWidth !== safeWidth
				) {
					const traceLines = renderThemedTrace(trace, this.theme, safeWidth);
					wrappedTrace =
						traceLines.length > 0 ? wrapTextWithAnsi(traceLines.join("\n").replace(/\t/g, "   "), safeWidth) : [];
					this.cachedTrace = trace;
					this.cachedTraceTheme = this.theme;
					this.cachedTraceWidth = safeWidth;
					this.cachedTraceWrappedLines = wrappedTrace;
				}
				const lastText = [...this.input.content]
					.reverse()
					.find((c) => c.type === "text" && typeof c.text === "string")?.text;
				const statusLine = formatLiveStatusLine(partial?.live, trace, lastText, true, this.theme, safeWidth);
				const wrappedStatus = wrapTextWithAnsi(statusLine.replace(/\t/g, "   "), safeWidth);
				const lines = wrappedTrace.length > 0 ? [...wrappedTrace, "", ...wrappedStatus] : wrappedStatus;
				this.cachedWidth = safeWidth;
				this.cachedLines = lines;
				return lines;
			}
		}
		const content = renderRunResult(this.input, this.theme, safeWidth);
		if (!content) {
			this.cachedWidth = safeWidth;
			this.cachedLines = [];
			return this.cachedLines;
		}
		const lines = wrapTextWithAnsi(content.replace(/\t/g, "   "), safeWidth);
		this.cachedWidth = safeWidth;
		this.cachedLines = lines;
		return lines;
	}
}
