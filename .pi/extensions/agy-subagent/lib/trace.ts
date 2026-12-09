import { closeSync, mkdtempSync, openSync, rmdirSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgyEvent, AgyStepUpdate } from "./types.js";

const MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_STEPS = 30;
const MAX_TARGET_COLS = 44;
const MAX_TOOL_NAME_COLS = 24;
const MAX_OUTPUT_PREVIEW_COLS = 72;
const MAX_SUBAGENT_COLS = 56;
const MAX_ERROR_LINES = 3;
const MAX_ERROR_LINE_COLS = 72;

export type TraceStepState = "ACTIVE" | "DONE" | "ERROR" | "CANCELLED" | (string & Record<never, never>);

export interface TraceStep {
	/** 0-based step_index from agy (displayed 1-based as #1, #2, …). */
	index: number;
	/** Latest observed state for this step (ACTIVE → DONE / ERROR / CANCELLED). */
	state: TraceStepState;
	/** Tool name or step kind (sanitized). */
	name: string;
	/** Raw step_type from agy ("tool", "agent_response", …). */
	stepType: string;
	/** Concise single-line summary of the main parameter/target (command, path, query, …). */
	target?: string;
	/** Single-line preview of tool output (sanitized, bounded). */
	outputPreview?: string;
	/** Total line count of tool output when non-empty. */
	outputLines?: number;
	/** Bounded error message when the step failed or reported a tool error. */
	error?: string;
	/** Duration of this step in seconds (from agy or measured locally). */
	durationSeconds?: number;
	/** Concise summary when subagent_info is attached to the step. */
	subagentSummary?: string;
}

export interface TraceSnapshot {
	/** Schema version for structured step traces (v2). Absent on legacy v0.4.0 snapshots. */
	version?: 2;
	/** Deduplicated, bounded list of recent operations. */
	steps?: TraceStep[];
	/** Total unique operations observed in the run. */
	totalSteps?: number;
	/** Count of earlier operations dropped from `steps` due to the inline cap. */
	omittedSteps?: number;
	/** Total unique operations that ended in ERROR or CANCELLED. */
	failedSteps?: number;
	/** True when earlier steps or long tool outputs were omitted/truncated in the inline view. */
	omitted: boolean;
	/** Path to the local private events.jsonl archive (only when showToolOutput is true). */
	path?: string;
	/** Non-fatal warning about the local archive (size limit, I/O error, …). */
	warning?: string;
	/** Legacy v0.4.0 pre-formatted trace lines (read-only fallback for old Pi sessions). */
	lines?: string[];
}

export function displayText(text: string): string {
	// Normalize CRLF first, then strip VT/ANSI escape sequences and C0/C1 control chars (keeping \t and \n).
	// eslint-disable-next-line no-control-regex
	return stripVTControlCharacters(text.replace(/\r\n/g, "\n")).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function isWideCodePoint(cp: number): boolean {
	return (
		cp >= 0x1100 &&
		(cp <= 0x115f || // Hangul Jamo
			cp === 0x2329 ||
			cp === 0x232a ||
			(cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals / punctuation
			(cp >= 0x3040 && cp <= 0xa4cf) || // Hiragana, Katakana, CJK Unified, Yi
			(cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
			(cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
			(cp >= 0xfe10 && cp <= 0xfe19) || // Vertical forms
			(cp >= 0xfe30 && cp <= 0xfe6f) || // CJK Compatibility Forms
			(cp >= 0xff00 && cp <= 0xff60) || // Fullwidth Forms
			(cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth Symbols
			(cp >= 0x1f300 && cp <= 0x1faff) || // Emoji / symbols
			(cp >= 0x20000 && cp <= 0x3fffd)) // CJK Extensions
	);
}

/** Approximate terminal column width (CJK/fullwidth/emoji = 2, others = 1). */
export function displayWidth(text: string): number {
	let cols = 0;
	for (const ch of text) {
		const cp = ch.codePointAt(0) ?? 0;
		cols += isWideCodePoint(cp) ? 2 : 1;
	}
	return cols;
}

/** Truncate single-line text to a conservative terminal column budget. */
export function truncateToWidth(text: string, maxCols: number): string {
	const cleaned = displayText(text).replace(/\s+/g, " ").trim();
	if (maxCols <= 1) return cleaned ? "…" : "";
	let cols = 0;
	let out = "";
	for (const ch of cleaned) {
		const cp = ch.codePointAt(0) ?? 0;
		const w = isWideCodePoint(cp) ? 2 : 1;
		if (cols + w > maxCols) {
			// Back off if needed so appending "…" (1 col) stays within maxCols.
			while (out.length > 0 && cols + 1 > maxCols) {
				const chars = [...out];
				const last = chars.pop() ?? "";
				const lastCp = last.codePointAt(0) ?? 0;
				cols -= isWideCodePoint(lastCp) ? 2 : 1;
				out = chars.join("");
			}
			return `${out}…`;
		}
		out += ch;
		cols += w;
	}
	return out;
}

function collapseInline(text: string, maxCols: number): string {
	return truncateToWidth(text, maxCols);
}

export function isFailedStepState(state: string): boolean {
	return state === "ERROR" || state === "CANCELLED";
}

function isTerminalStepState(state: string): boolean {
	return state === "DONE" || state === "ERROR" || state === "CANCELLED";
}

function normalizeSlashes(p: string): string {
	return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

export function shortenPath(rawPath: string, cwd?: string): string {
	const cleaned = displayText(rawPath).trim();
	if (!cwd || !cleaned) return cleaned;
	const normPath = normalizeSlashes(cleaned);
	const normCwd = normalizeSlashes(displayText(cwd).trim());
	if (!normCwd) return cleaned;
	const lowerMatch = process.platform === "win32";
	const cmpPath = lowerMatch ? normPath.toLowerCase() : normPath;
	const cmpCwd = lowerMatch ? normCwd.toLowerCase() : normCwd;
	if (cmpPath === cmpCwd) return ".";
	if (cmpPath.startsWith(`${cmpCwd}/`)) {
		return normPath.slice(normCwd.length + 1);
	}
	return cleaned;
}

function firstString(params: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = params[key];
		if (typeof value === "string" && value.trim()) {
			return value.trim();
		}
	}
	return undefined;
}

function firstNumber(params: Record<string, unknown>, keys: readonly string[]): number | undefined {
	for (const key of keys) {
		const value = params[key];
		if (typeof value === "number" && Number.isFinite(value)) {
			return value;
		}
	}
	return undefined;
}

/** Extract a concise, human-readable target from tool parameters (command, path, query, …). */
export function extractToolTarget(parameters: Record<string, unknown> | undefined, cwd?: string): string | undefined {
	if (!parameters) return undefined;

	const cmd = firstString(parameters, ["CommandLine", "command", "cmd"]);
	if (cmd) {
		return collapseInline(cmd, MAX_TARGET_COLS);
	}

	const query = firstString(parameters, ["Query", "query", "Pattern", "pattern", "regex"]);
	if (query) {
		const scope = firstString(parameters, ["SearchPath", "DirectoryPath", "path", "dir", "cwd"]);
		const q = collapseInline(query, 24);
		if (scope) {
			return collapseInline(`"${q}" in ${shortenPath(scope, cwd)}`, MAX_TARGET_COLS);
		}
		return collapseInline(`"${q}"`, MAX_TARGET_COLS);
	}

	const filePath = firstString(parameters, [
		"AbsolutePath",
		"TargetFile",
		"Path",
		"path",
		"file_path",
		"filePath",
		"file",
		"DirectoryPath",
		"SearchPath",
		"dir",
	]);
	if (filePath) {
		let label = shortenPath(filePath, cwd);
		const start = firstNumber(parameters, ["StartLine", "start_line", "startLine"]);
		const end = firstNumber(parameters, ["EndLine", "end_line", "endLine"]);
		if (start !== undefined) {
			label += end !== undefined && end >= start ? `:${start}-${end}` : `:${start}`;
		}
		return collapseInline(label, MAX_TARGET_COLS);
	}

	const url = firstString(parameters, ["Url", "url", "uri"]);
	if (url) {
		return collapseInline(url, MAX_TARGET_COLS);
	}

	const role = firstString(parameters, ["Role", "role"]);
	const typeName = firstString(parameters, ["TypeName", "type_name"]);
	if (role || typeName) {
		const label = typeName && role ? `${typeName} (${role})` : (role ?? typeName ?? "");
		return collapseInline(label, MAX_TARGET_COLS);
	}

	const parts: string[] = [];
	for (const [key, value] of Object.entries(parameters)) {
		if (parts.length >= 2) break;
		if (typeof value === "string" && value.trim()) {
			parts.push(`${key}=${collapseInline(value, 20)}`);
		} else if (typeof value === "number" || typeof value === "boolean") {
			parts.push(`${key}=${String(value)}`);
		}
	}
	return parts.length ? collapseInline(parts.join(", "), MAX_TARGET_COLS) : undefined;
}

function summarizeOutput(output: string): { preview?: string; lines: number; truncated: boolean } {
	const cleaned = displayText(output);
	const rawLines = cleaned.split("\n");
	// Ignore a single trailing newline when counting lines.
	const lineCount = rawLines.length > 1 && rawLines[rawLines.length - 1] === "" ? rawLines.length - 1 : rawLines.length;
	const firstNonEmpty = rawLines.map((l) => l.trim()).find((l) => l.length > 0);
	if (!firstNonEmpty) {
		return { lines: 0, truncated: false };
	}
	const preview = collapseInline(firstNonEmpty, MAX_OUTPUT_PREVIEW_COLS);
	const truncated = lineCount > 1 || displayWidth(firstNonEmpty) > MAX_OUTPUT_PREVIEW_COLS;
	return { preview, lines: lineCount, truncated };
}

function summarizeError(error: unknown): string | undefined {
	if (!error) return undefined;
	let raw: string;
	if (typeof error === "string") {
		raw = error;
	} else if (
		typeof error === "object" &&
		"message" in error &&
		typeof (error as { message: unknown }).message === "string"
	) {
		raw = (error as { message: string }).message;
	} else {
		try {
			raw = JSON.stringify(error);
		} catch {
			raw = String(error);
		}
	}
	const cleaned = displayText(raw).trim();
	if (!cleaned) return undefined;
	const rawLines = cleaned.split("\n").map((l) => l.trimEnd());
	const bounded = rawLines.slice(0, MAX_ERROR_LINES).map((line) => truncateToWidth(line, MAX_ERROR_LINE_COLS));
	if (rawLines.length > MAX_ERROR_LINES && bounded.length > 0) {
		const lastIdx = bounded.length - 1;
		const last = bounded[lastIdx] ?? "";
		bounded[lastIdx] = last.endsWith("…") ? last : `${last}…`;
	}
	return bounded.join("\n");
}

function summarizeSubagents(info: AgyStepUpdate["subagent_info"]): string | undefined {
	const list = info?.subagents;
	if (!list?.length) return undefined;
	const labels = list
		.slice(0, 3)
		.map((s) => collapseInline(s.role || s.type_name || s.conversation_id, 20))
		.filter(Boolean);
	const more = list.length > 3 ? ` +${list.length - 3} more` : "";
	const noun = list.length === 1 ? "subagent" : "subagents";
	const text = labels.length ? `${list.length} ${noun}: ${labels.join(", ")}${more}` : `${list.length} ${noun}`;
	return collapseInline(text, MAX_SUBAGENT_COLS);
}

export function formatStepDuration(seconds: number): string {
	if (seconds < 10) {
		return `${seconds.toFixed(1)}s`;
	}
	const s = Math.floor(seconds);
	if (s < 60) {
		return `${s}s`;
	}
	const m = Math.floor(s / 60);
	return `${m}m${String(s % 60).padStart(2, "0")}s`;
}

export interface RunTraceOptions {
	showToolOutput: boolean;
	cwd?: string | undefined;
	directory?: string | undefined;
	maxBytes?: number | undefined;
	maxSteps?: number | undefined;
	now?: (() => number) | undefined;
}

/**
 * Raw parsed stdout events go to a private file.
 * Only a deduplicated, bounded step timeline enters Pi tool details.
 */
export class RunTrace {
	private fd: number | undefined;
	private path: string | undefined;
	private warning: string | undefined;
	private bytes = 0;
	private readonly stepsByIndex = new Map<number, TraceStep>();
	private readonly stepOrder: number[] = [];
	private readonly startedAtByIndex = new Map<number, number>();
	private totalSteps = 0;
	private omittedSteps = 0;
	private failedSteps = 0;
	private omitted = false;
	private readonly maxSteps: number;
	private readonly now: () => number;

	constructor(private readonly options: RunTraceOptions) {
		this.maxSteps = Math.max(1, options.maxSteps ?? DEFAULT_MAX_STEPS);
		this.now = options.now ?? (() => Date.now());
		// Honor the existing output visibility opt-out, including the local archive.
		if (!options.showToolOutput) return;
		let dir: string | undefined;
		try {
			dir = mkdtempSync(join(options.directory ?? tmpdir(), "pi-agy-trace-"));
			const path = join(dir, "events.jsonl");
			this.fd = openSync(path, "wx", 0o600);
			this.path = path;
		} catch {
			this.warning = "Could not open a local event log.";
			if (dir) {
				try {
					rmdirSync(dir);
				} catch {
					// Leave an empty directory rather than disrupting the run.
				}
			}
		}
	}

	add(event: AgyEvent): void {
		if (!this.options.showToolOutput) return;
		this.appendRawEvent(event);
		if (event.event !== "step_update") return;
		const s = event.step_update;
		if (!this.shouldTrackStep(s)) return;

		let step = this.stepsByIndex.get(s.step_index);
		const wasFailed = step ? isFailedStepState(step.state) : false;
		if (!step) {
			step = {
				index: s.step_index,
				state: s.state,
				name: collapseInline(s.tool_name || s.tool_info?.name || s.step_type || "step", MAX_TOOL_NAME_COLS),
				stepType: s.step_type,
			};
			this.stepsByIndex.set(s.step_index, step);
			this.stepOrder.push(s.step_index);
			this.startedAtByIndex.set(s.step_index, this.now());
			this.totalSteps += 1;
			while (this.stepOrder.length > this.maxSteps) {
				const oldest = this.stepOrder.shift();
				if (oldest !== undefined) {
					this.stepsByIndex.delete(oldest);
					this.startedAtByIndex.delete(oldest);
					this.omittedSteps += 1;
					this.omitted = true;
				}
			}
		}

		step.state = s.state;
		const resolvedName = s.tool_name || s.tool_info?.name;
		if (resolvedName) {
			step.name = collapseInline(resolvedName, MAX_TOOL_NAME_COLS);
		}
		if (!wasFailed && isFailedStepState(s.state)) {
			this.failedSteps += 1;
		}

		const target = extractToolTarget(s.tool_info?.parameters, this.options.cwd);
		if (target) {
			step.target = target;
		}

		if (s.tool_info?.output) {
			const summary = summarizeOutput(s.tool_info.output);
			if (summary.preview) {
				step.outputPreview = summary.preview;
				step.outputLines = summary.lines;
			}
			if (summary.truncated) {
				this.omitted = true;
			}
		}

		if (s.tool_info?.error) {
			const err = summarizeError(s.tool_info.error);
			if (err) {
				step.error = err;
			}
		}

		const subagents = summarizeSubagents(s.subagent_info);
		if (subagents) {
			step.subagentSummary = subagents;
		}

		if (typeof s.duration_seconds === "number" && Number.isFinite(s.duration_seconds)) {
			step.durationSeconds = s.duration_seconds;
		} else if (isTerminalStepState(s.state) && step.durationSeconds === undefined) {
			const started = this.startedAtByIndex.get(s.step_index);
			if (started !== undefined) {
				const elapsed = (this.now() - started) / 1000;
				if (elapsed >= 0.1) {
					step.durationSeconds = elapsed;
				}
			}
		}
	}

	snapshot(): TraceSnapshot {
		const steps: TraceStep[] = [];
		for (const idx of this.stepOrder) {
			const step = this.stepsByIndex.get(idx);
			if (step) {
				steps.push({ ...step });
			}
		}
		return {
			version: 2,
			steps,
			totalSteps: this.totalSteps,
			omittedSteps: this.omittedSteps,
			failedSteps: this.failedSteps,
			omitted: this.omitted,
			...(this.path ? { path: this.path } : {}),
			...(this.warning ? { warning: this.warning } : {}),
		};
	}

	close(): void {
		if (this.fd === undefined) return;
		try {
			closeSync(this.fd);
		} catch {
			this.warning ??= "Closing the local event log failed.";
		} finally {
			this.fd = undefined;
		}
	}

	private shouldTrackStep(s: AgyStepUpdate): boolean {
		if (isFailedStepState(s.state)) return true;
		if (s.step_type === "checkpoint" || s.step_type === "user_input") return false;
		return Boolean(s.step_type === "tool" || s.tool_info || s.subagent_info || s.tool_name);
	}

	private appendRawEvent(event: AgyEvent): void {
		if (this.fd === undefined) return;
		try {
			const line = Buffer.from(`${JSON.stringify(event)}\n`);
			if (this.bytes + line.length > (this.options.maxBytes ?? MAX_BYTES)) {
				this.warning = "The local event log reached its size limit; later events were not saved.";
				this.close();
			} else {
				for (let offset = 0; offset < line.length;) {
					const size = writeSync(this.fd, line, offset, line.length - offset);
					if (size <= 0) throw new Error("Short event log write");
					offset += size;
				}
				this.bytes += line.length;
			}
		} catch {
			this.warning = "Writing the local event log failed; it may be incomplete.";
			this.close();
		}
	}
}

export function stepIcon(state: string): string {
	if (state === "DONE") return "✓";
	if (isFailedStepState(state)) return "✗";
	return "▸";
}
