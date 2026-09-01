/**
 * Output shaping for agy_run results: keeps the model-facing content within
 * pi's recommended truncation limits (50KB / 2000 lines by default) while
 * preserving the full text on disk.
 *
 * Uses pi's official truncation utilities (truncateTail — the end of a run
 * response holds conclusions/QA outcomes — plus formatSize for the notice).
 *
 * The temp-file writer is injectable so unit tests never touch the disk.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSize, truncateTail } from "@earendil-works/pi-coding-agent";

export type OutputMode = "full" | "tail";

export interface OutputLimits {
	maxBytes: number;
	maxLines: number;
}

export interface ShapedOutput {
	/** Model-facing text (response, possibly tail-truncated). */
	text: string;
	truncated: boolean;
	/** Set when truncated: path of the file holding the full response. */
	fullOutputPath?: string;
	/** Set when truncated: one-line notice to append to the model-facing text. */
	notice?: string;
}

export interface ShapeOptions {
	mode: OutputMode;
	limits: OutputLimits;
	/** Injectable writer (defaults to a temp file under the OS tmpdir). */
	writeFullOutput?: (content: string) => Promise<string>;
}

/**
 * Apply the configured output policy to a run response.
 * - "full": never truncate (the model receives the entire response).
 * - "tail": when over the limits, keep the tail and save the full text.
 */
export async function shapeResponse(response: string, opts: ShapeOptions): Promise<ShapedOutput> {
	if (opts.mode === "full") {
		return { text: response, truncated: false };
	}
	const truncation = truncateTail(response, { maxBytes: opts.limits.maxBytes, maxLines: opts.limits.maxLines });
	if (!truncation.truncated) {
		return { text: response, truncated: false };
	}
	const fullOutputPath = await (opts.writeFullOutput ?? createTempWriter())(response);
	const notice =
		`[agy] output truncated: showing last ${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)} ` +
		`(${truncation.outputLines} of ${truncation.totalLines} lines, limit hit: ${truncation.truncatedBy}). ` +
		`Full output saved to: ${fullOutputPath}`;
	return { text: truncation.content, truncated: true, fullOutputPath, notice };
}

/**
 * Default writer: one markdown file per truncated response under
 * `<tmpdir>/antigravity-runs/`. Returns the written file path.
 */
export function createTempWriter(baseDir?: string): (content: string) => Promise<string> {
	return async (content: string) => {
		const dir = baseDir ?? join(tmpdir(), "antigravity-runs");
		await mkdir(dir, { recursive: true });
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const path = join(dir, `agy-run-${stamp}-${Math.random().toString(36).slice(2, 8)}.md`);
		await writeFile(path, content, "utf8");
		return path;
	};
}
