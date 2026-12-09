import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	displayText,
	displayWidth,
	extractToolTarget,
	RunTrace,
	truncateToWidth,
	type RunTraceOptions,
} from "../.pi/extensions/agy-subagent/lib/trace.js";
import type { AgyEvent } from "../.pi/extensions/agy-subagent/lib/types.js";

function update(
	index: number,
	state: string,
	opts: {
		tool?: string;
		parameters?: Record<string, unknown>;
		output?: string;
		error?: { type: string; message: string };
		durationSeconds?: number;
	} = {},
): AgyEvent {
	const tool = opts.tool ?? "run_command";
	return {
		event: "step_update",
		step_update: {
			conversation_id: "test",
			step_index: index,
			step_type: "tool",
			state,
			tool_name: tool,
			...(opts.durationSeconds !== undefined ? { duration_seconds: opts.durationSeconds } : {}),
			tool_info: {
				name: tool,
				parameters: opts.parameters ?? { CommandLine: "printf line" },
				...(opts.output !== undefined ? { output: opts.output } : {}),
				...(opts.error !== undefined
					? { error: opts.error }
					: state === "ERROR"
						? { error: { type: "test", message: "command failed" } }
						: {}),
			},
		},
	};
}

function withTrace(options: Partial<RunTraceOptions>, test: (trace: RunTrace) => void) {
	const directory = mkdtempSync(join(tmpdir(), "agy-trace-test-"));
	const trace = new RunTrace({ showToolOutput: true, directory, ...options });
	try {
		test(trace);
	} finally {
		trace.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

describe("displayText & displayWidth", () => {
	it("strips ANSI/VT escapes and C0/C1 control characters while preserving newlines", () => {
		expect(displayText("\x1b[31mred\x1b[0m\r\n\x07ok\t\x1b]0;title\x07end")).toBe("red\nok\tend");
	});

	it("truncates ASCII and CJK text within a conservative terminal column budget", () => {
		expect(displayWidth("abc中文")).toBe(7);
		const cjk = truncateToWidth("这是一段很长的中文工具参数路径用来测试终端列宽上限", 20);
		expect(displayWidth(cjk)).toBeLessThanOrEqual(20);
		expect(cjk.endsWith("…")).toBe(true);
	});
});

describe("extractToolTarget", () => {
	it("extracts commands, search queries, relative file paths with line ranges, and URLs", () => {
		expect(extractToolTarget({ CommandLine: "npm run check" })).toBe("npm run check");
		expect(extractToolTarget({ Query: "renderRunResult", SearchPath: "/repo/src" }, "/repo")).toBe(
			'"renderRunResult" in src',
		);
		expect(extractToolTarget({ AbsolutePath: "/repo/lib/trace.ts", StartLine: 10, EndLine: 40 }, "/repo")).toBe(
			"lib/trace.ts:10-40",
		);
		expect(extractToolTarget({ Url: "https://example.com/docs" })).toBe("https://example.com/docs");
		expect(extractToolTarget({ TypeName: "research", Role: "Codebase Researcher" })).toBe(
			"research (Codebase Researcher)",
		);
		expect(extractToolTarget({ foo: "bar", count: 3 })).toBe("foo=bar, count=3");
	});

	it("preserves wide targets for wide terminals while bounding oversized ASCII and CJK inputs", () => {
		const wideCmd = extractToolTarget({
			CommandLine: "npm run very-long-script-name --with-many-flags-and-arguments-that-fits-wide-terminals",
		});
		expect(wideCmd).toBe("npm run very-long-script-name --with-many-flags-and-arguments-that-fits-wide-terminals");

		const hugeCmd = extractToolTarget({ CommandLine: `npm run ${"very-long-arg-".repeat(30)}` });
		expect(hugeCmd).toBeDefined();
		expect(displayWidth(hugeCmd!)).toBeLessThanOrEqual(240);
		expect(hugeCmd!.endsWith("…")).toBe(true);

		const longCjk = extractToolTarget({
			Query: "这是一个非常非常长的中文检索关键词用于验证宽终端下保留更多内容同时仍有安全上限".repeat(3),
		});
		expect(longCjk).toBeDefined();
		expect(displayWidth(longCjk!)).toBeGreaterThan(44);
		expect(displayWidth(longCjk!)).toBeLessThanOrEqual(240);
	});
});

describe("RunTrace", () => {
	it("deduplicates ACTIVE and DONE updates per step_index while archiving all raw events", () => {
		let now = 1_000;
		withTrace({ now: () => now }, (trace) => {
			const events = [
				update(0, "ACTIVE"),
				update(0, "ACTIVE", { output: "\x1b[31mline\x1b[0m" }),
				update(0, "DONE", { parameters: {}, output: "\x1b[31mline\x1b[0m\nnext" }),
				update(1, "ERROR"),
			];
			trace.add(events[0]!);
			const before = trace.snapshot();
			expect(before.steps).toHaveLength(1);
			expect(before.steps?.[0]).toMatchObject({
				index: 0,
				state: "ACTIVE",
				name: "run_command",
				target: "printf line",
			});

			now += 1_500;
			for (const event of events.slice(1)) trace.add(event);
			const after = trace.snapshot();
			expect(after.version).toBe(2);
			expect(after.steps).toHaveLength(2);
			expect(after.totalSteps).toBe(2);
			expect(after.failedSteps).toBe(1);
			// Preserved target from ACTIVE even though DONE had empty parameters.
			expect(after.steps?.[0]).toMatchObject({
				index: 0,
				state: "DONE",
				name: "run_command",
				target: "printf line",
				outputPreview: "line",
				outputLines: 2,
				durationSeconds: 1.5,
			});
			expect(after.steps?.[1]).toMatchObject({
				index: 1,
				state: "ERROR",
				error: "command failed",
			});

			expect(
				readFileSync(after.path!, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line)),
			).toEqual(events);
			if (process.platform !== "win32") expect(statSync(after.path!).mode & 0o777).toBe(0o600);
		});
	});

	it("retains all operations by default without evicting early steps and deduplicates ACTIVE to DONE", () => {
		withTrace({}, (trace) => {
			for (let i = 0; i < 45; i += 1) {
				trace.add(update(i, "ACTIVE", { parameters: { CommandLine: `cmd-${i + 1}` } }));
				trace.add(update(i, "DONE", { parameters: {}, output: `ok-${i + 1}` }));
			}

			const snapshot = trace.snapshot();
			expect(snapshot.totalSteps).toBe(45);
			expect(snapshot.omittedSteps).toBe(0);
			expect(snapshot.omitted).toBe(false);
			expect(snapshot.steps).toHaveLength(45);
			expect(snapshot.steps?.[0]).toMatchObject({
				index: 0,
				state: "DONE",
				target: "cmd-1",
				outputPreview: "ok-1",
			});
			expect(snapshot.steps?.[44]).toMatchObject({
				index: 44,
				state: "DONE",
				target: "cmd-45",
				outputPreview: "ok-45",
			});
			expect(snapshot.steps?.filter((s) => s.state === "ACTIVE")).toHaveLength(0);
			expect(new Set(snapshot.steps?.map((s) => s.index)).size).toBe(45);
		});
	});

	it("caches unchanged snapshots across agent_response deltas while keeping prior snapshots independent", () => {
		withTrace({}, (trace) => {
			trace.add(update(0, "ACTIVE", { parameters: { CommandLine: "first" } }));
			trace.add(update(1, "ACTIVE", { parameters: { CommandLine: "second" } }));
			const before = trace.snapshot();

			// Repeated snapshots without tracked changes (including agent_response deltas) reuse the cached snapshot.
			expect(trace.snapshot()).toBe(before);
			trace.add({
				event: "step_update",
				step_update: {
					conversation_id: "test",
					step_index: 2,
					step_type: "agent_response",
					state: "ACTIVE",
					text_delta: "streaming reply...",
				},
			});
			expect(trace.snapshot()).toBe(before);

			// Updating step 1 produces a new snapshot without mutating `before`, while reusing untouched step 0.
			trace.add(update(1, "DONE", { parameters: {}, output: "done-2" }));
			const after = trace.snapshot();
			expect(after).not.toBe(before);
			expect(after.steps).not.toBe(before.steps);
			expect(before.steps?.[1]?.state).toBe("ACTIVE");
			expect(after.steps?.[1]?.state).toBe("DONE");
			expect(after.steps?.[0]).toBe(before.steps?.[0]);
		});
	});

	it("bounds inline step history and long output independently from the full raw archive", () => {
		withTrace({ maxSteps: 3 }, (trace) => {
			for (let i = 0; i < 5; i += 1) {
				trace.add(
					update(i, "DONE", {
						parameters: { CommandLine: `cmd-${i}` },
						output: `first-${i}\n` + "line\n".repeat(150) + `last-${i}`,
					}),
				);
			}
			const snapshot = trace.snapshot();
			expect(snapshot.omitted).toBe(true);
			expect(snapshot.totalSteps).toBe(5);
			expect(snapshot.omittedSteps).toBe(2);
			expect(snapshot.steps?.map((s) => s.index)).toEqual([2, 3, 4]);
			expect(snapshot.steps?.[0]?.outputLines).toBe(152);
			expect(readFileSync(snapshot.path!, "utf8")).toContain("first-0");
		});
	});

	it("reports the archive size limit and still retains later operations in snapshot", () => {
		withTrace({ maxBytes: 1 }, (trace) => {
			trace.add(update(0, "DONE", { output: "kept in snapshot" }));
			const snapshot = trace.snapshot();
			expect(snapshot.warning).toContain("size limit");
			expect(snapshot.steps).toHaveLength(1);
			expect(snapshot.steps?.[0]?.name).toBe("run_command");
			expect(readFileSync(snapshot.path!, "utf8")).toBe("");
		});
	});

	it("does not retain operations or create a log when tool output is disabled", () => {
		withTrace({ showToolOutput: false }, (trace) => {
			trace.add(update(0, "DONE", { output: "private" }));
			const snap = trace.snapshot();
			expect(snap).toEqual({
				version: 2,
				steps: [],
				totalSteps: 0,
				omittedSteps: 0,
				failedSteps: 0,
				omitted: false,
			});
			expect(snap.path).toBeUndefined();
		});
	});
});
