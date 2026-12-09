import { closeSync, mkdtempSync, openSync, rmdirSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgyEvent, AgyStepUpdate } from "./types.js";

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_LINES = 80;
const MAX_CHARS = 12_000;

export interface TraceSnapshot {
	lines: string[];
	omitted: boolean;
	path?: string;
	warning?: string;
}

export function displayText(text: string): string {
	// eslint-disable-next-line no-control-regex
	return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function formatStep(step: AgyStepUpdate): string {
	const tool = step.tool_info;
	const title = `[${step.step_index + 1}] ${step.state} · ${step.tool_name || tool?.name || step.step_type}`;
	const lines = [title];
	if (tool?.parameters && Object.keys(tool.parameters).length) {
		lines.push(`  Parameters: ${JSON.stringify(tool.parameters, null, 2)}`);
	}
	if (tool?.output) lines.push(`  Output:\n${tool.output}`);
	if (tool?.error) lines.push(`  Error: ${tool.error.message ?? JSON.stringify(tool.error)}`);
	if (step.subagent_info) lines.push(`  Subagents: ${JSON.stringify(step.subagent_info, null, 2)}`);
	return displayText(lines.join("\n"));
}

/** Raw parsed stdout events go to a private file. Only a bounded operation tail enters Pi details. */
export class RunTrace {
	private fd: number | undefined;
	private path: string | undefined;
	private warning: string | undefined;
	private bytes = 0;
	private lines: string[] = [];
	private chars = 0;
	private omitted = false;

	constructor(private readonly options: { showToolOutput: boolean; directory?: string; maxBytes?: number }) {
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
		if (this.fd !== undefined) {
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
		if (event.event !== "step_update") return;
		const s = event.step_update;
		if (s.step_type !== "tool" && !s.tool_info && !s.subagent_info && !s.tool_name) return;
		const text = formatStep(s);
		if (text.length > MAX_CHARS) this.omitted = true;
		for (const line of text.slice(-MAX_CHARS).split("\n")) {
			this.lines.push(line);
			this.chars += line.length;
		}
		while (this.lines.length > MAX_LINES || this.chars > MAX_CHARS) {
			this.chars -= (this.lines.shift() ?? "").length;
			this.omitted = true;
		}
	}

	snapshot(): TraceSnapshot {
		return {
			lines: [...this.lines],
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
}

export function formatTrace(trace: TraceSnapshot | undefined): string {
	if (!trace) return "";
	const lines: string[] = [];
	if (trace.lines.length) lines.push("Operation trace:", ...trace.lines);
	if (trace.omitted) lines.push("Earlier or oversized output omitted from this view.");
	if (trace.path) lines.push(`Local event log: ${trace.path}`);
	if (trace.warning) lines.push(trace.warning);
	return lines.join("\n");
}
