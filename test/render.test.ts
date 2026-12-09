import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	ACTIVE_THROTTLE_MS,
	AgyRunResultComponent,
	applyStepUpdate,
	createRunProgress,
	describeActiveStep,
	formatDuration,
	formatRunHeader,
	formatRunSummary,
	formatTokens,
	renderRunCall,
	renderRunResult,
	type RenderTheme,
	RunProgressReporter,
	truncateOneline,
} from "../.pi/extensions/agy-subagent/lib/render.js";
import { displayWidth, RunTrace, type TraceSnapshot } from "../.pi/extensions/agy-subagent/lib/trace.js";
import { describeStep } from "../.pi/extensions/agy-subagent/lib/utils.js";
import type { AgyEvent, AgyRunDetails, AgyStepUpdate } from "../.pi/extensions/agy-subagent/lib/types.js";

function step(partial: Partial<AgyStepUpdate>): AgyStepUpdate {
	return { conversation_id: "c", step_index: 1, state: "ACTIVE", step_type: "tool", ...partial };
}

describe("applyStepUpdate", () => {
	it("tracks the highest step_index", () => {
		const p = createRunProgress();
		applyStepUpdate(p, step({ step_index: 3, state: "DONE" }));
		applyStepUpdate(p, step({ step_index: 2, state: "ACTIVE" }));
		expect(p.lastStepIndex).toBe(3);
	});

	it("counts DONE steps and clears activeTool", () => {
		const p = createRunProgress();
		applyStepUpdate(p, step({ step_index: 1, tool_name: "edit" }));
		expect(p.activeTool).toBe("edit");
		applyStepUpdate(p, step({ step_index: 1, state: "DONE", tool_name: "edit" }));
		expect(p.doneSteps).toBe(1);
		expect(p.activeTool).toBeUndefined();
	});

	it("accumulates usage from DONE steps only (ACTIVE double-count guard)", () => {
		const p = createRunProgress();
		applyStepUpdate(
			p,
			step({
				step_index: 1,
				usage: { input_tokens: 100, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 110 },
			}),
		);
		expect(p.tokensIn).toBe(0);
		applyStepUpdate(
			p,
			step({
				step_index: 1,
				state: "DONE",
				usage: { input_tokens: 100, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 110 },
			}),
		);
		applyStepUpdate(
			p,
			step({
				step_index: 2,
				state: "DONE",
				usage: { input_tokens: 50, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 55 },
			}),
		);
		expect(p.tokensIn).toBe(150);
		expect(p.tokensOut).toBe(15);
	});
});

describe("formatTokens", () => {
	it("formats compactly", () => {
		expect(formatTokens(0)).toBe("0");
		expect(formatTokens(999)).toBe("999");
		expect(formatTokens(1000)).toBe("1.0k");
		expect(formatTokens(3200)).toBe("3.2k");
		expect(formatTokens(15300)).toBe("15k");
		expect(formatTokens(1_200_000)).toBe("1.2M");
		expect(formatTokens(12_000_000)).toBe("12M");
	});
});

describe("formatDuration", () => {
	it("formats seconds, minutes and hours", () => {
		expect(formatDuration(42)).toBe("42s");
		expect(formatDuration(65)).toBe("1m05s");
		expect(formatDuration(120)).toBe("2m00s");
		expect(formatDuration(3720)).toBe("1h02m");
		expect(formatDuration(-5)).toBe("0s");
	});
});

describe("describeActiveStep", () => {
	it("shows step number, tool, tokens and elapsed time", () => {
		const p = createRunProgress(1_000_000);
		p.lastStepIndex = 6;
		p.activeTool = "edit";
		p.tokensIn = 3200;
		p.tokensOut = 1100;
		const line = describeActiveStep(p, 1_000_000 + 45_000);
		expect(line).toBe("[agy] ▸ step 7 · edit · running… · 3.2k in/1.1k out · 45s");
	});

	it("falls back to 'working' when no tool is active", () => {
		const p = createRunProgress(0);
		const line = describeActiveStep(p, 5_000);
		expect(line).toMatch(/· working · running…/);
	});
});

describe("truncateOneline", () => {
	it("collapses whitespace and truncates with ellipsis", () => {
		expect(truncateOneline("a\n  b\tc", 20)).toBe("a b c");
		expect(truncateOneline("x".repeat(50), 10)).toBe("xxxxxxxxx…");
		expect(truncateOneline("short", 10)).toBe("short");
	});
});

describe("formatRunHeader", () => {
	it("joins defined parts with separators and truncates the prompt", () => {
		const h = formatRunHeader({
			prompt: "fix the bug",
			cwd: "F:/repo",
			model: "m1",
			effort: "high",
			mode: "plan",
			agent: "reviewer",
		});
		expect(h).toBe('"fix the bug" · F:/repo · model=m1 · effort=high · mode=plan · agent=reviewer');

		const minimal = formatRunHeader({ prompt: "x".repeat(100) });
		expect(minimal).toBe(`"${"x".repeat(79)}…"`);
	});
});

describe("formatRunSummary", () => {
	it("joins status, turns, duration, tokens and conversation id", () => {
		const s = formatRunSummary({
			status: "SUCCESS",
			conversationId: "abc",
			numTurns: 3,
			durationSeconds: 12.4,
			tokensIn: 8200,
			tokensOut: 1400,
		});
		expect(s).toBe("SUCCESS · 3 turn(s) · 12s · 8.2k in/1.4k out · conv abc");
	});
});

describe("describeStep output preview (DONE tool steps)", () => {
	it("appends a truncated single-line output preview", () => {
		const event = {
			event: "step_update" as const,
			step_update: step({
				state: "DONE",
				step_index: 4,
				tool_name: "run_command",
				tool_info: { name: "run_command", parameters: { CommandLine: "npm test" }, output: "all 12 tests\npassed\nok" },
			}),
		};
		expect(describeStep(event)).toBe("[agy] step 4 · run_command npm test → all 12 tests passed ok");
	});

	it("skips empty/whitespace output", () => {
		const event = {
			event: "step_update" as const,
			step_update: step({
				state: "DONE",
				tool_name: "read",
				tool_info: { name: "read", parameters: { path: "a.ts" }, output: "   \n  " },
			}),
		};
		expect(describeStep(event)).toBe("[agy] step 1 · read a.ts");
	});
});

describe("ACTIVE_THROTTLE_MS", () => {
	it("keeps the throttle sane for TUI updates", () => {
		expect(ACTIVE_THROTTLE_MS).toBeGreaterThanOrEqual(200);
		expect(ACTIVE_THROTTLE_MS).toBeLessThanOrEqual(2000);
	});
});

describe("charsGenerated (text_delta + tool output)", () => {
	it("accumulates text_delta chunk lengths across ACTIVE events", () => {
		const p = createRunProgress();
		applyStepUpdate(p, step({ step_index: 1, step_type: "agent_response", text_delta: "Hello " }));
		applyStepUpdate(p, step({ step_index: 1, step_type: "agent_response", text_delta: "world" }));
		expect(p.charsGenerated).toBe(11);
	});

	it("counts tool output once per step (ACTIVE + DONE of the same step)", () => {
		const p = createRunProgress();
		const output = "x".repeat(100);
		applyStepUpdate(p, step({ step_index: 2, tool_name: "run", tool_info: { name: "run", parameters: {}, output } }));
		applyStepUpdate(
			p,
			step({ step_index: 2, state: "DONE", tool_name: "run", tool_info: { name: "run", parameters: {}, output } }),
		);
		expect(p.charsGenerated).toBe(100);
	});

	it("counts output present only on DONE", () => {
		const p = createRunProgress();
		applyStepUpdate(p, step({ step_index: 3, tool_name: "run" }));
		expect(p.charsGenerated).toBe(0);
		applyStepUpdate(
			p,
			step({
				step_index: 3,
				state: "DONE",
				tool_name: "run",
				tool_info: { name: "run", parameters: {}, output: "abcde" },
			}),
		);
		expect(p.charsGenerated).toBe(5);
	});

	it("describeActiveStep includes chars only when present", () => {
		const p = createRunProgress(0);
		p.charsGenerated = 2400;
		p.lastStepIndex = 6;
		expect(describeActiveStep(p, 45_000)).toContain("· 2.4k chars ·");
		const empty = createRunProgress(0);
		expect(describeActiveStep(empty, 45_000)).not.toContain("chars");
	});
});

describe("RunProgressReporter (fake clock)", () => {
	interface FakeInterval {
		handler: () => void;
		ms: number;
		stopped: boolean;
	}

	function makeReporter(
		emit: (line: string) => void,
		over: Partial<{ throttleMs: number; heartbeatMs: number; onTick: () => void }> = {},
	) {
		let t = 1_000_000;
		const intervals: FakeInterval[] = [];
		const reporter = new RunProgressReporter({
			emit,
			...(over.onTick ? { onTick: over.onTick } : {}),
			throttleMs: over.throttleMs ?? 500,
			heartbeatMs: over.heartbeatMs ?? 10_000,
			now: () => t,
			scheduleInterval: (handler, ms) => {
				const iv: FakeInterval = { handler, ms, stopped: false };
				intervals.push(iv);
				return () => {
					iv.stopped = true;
				};
			},
		});
		return {
			reporter,
			intervals,
			advance: (ms: number) => {
				t += ms;
			},
			fireHeartbeatChecks: () => {
				for (const iv of intervals) {
					if (!iv.stopped) iv.handler();
				}
			},
		};
	}

	const activeEvent = (index: number) => ({
		event: "step_update" as const,
		step_update: step({ step_index: index, tool_name: "edit" }),
	});

	it("emits the first ACTIVE immediately, then throttles, then emits again", () => {
		const lines: string[] = [];
		const { reporter, advance } = makeReporter((l) => lines.push(l));
		reporter.onEvent(activeEvent(1));
		expect(lines.length).toBe(1); // first event: always emitted

		advance(200); // within throttle window
		reporter.onEvent(activeEvent(1));
		expect(lines.length).toBe(1);

		advance(400); // total 600ms since last send ≥ 500ms throttle
		reporter.onEvent(activeEvent(1));
		expect(lines.length).toBe(2);
		expect(lines[1]).toMatch(/step 2 · edit · running/);
	});

	it("always emits DONE step summaries", () => {
		const lines: string[] = [];
		const { reporter } = makeReporter((l) => lines.push(l));
		reporter.onEvent({
			event: "step_update",
			step_update: step({
				state: "DONE",
				step_index: 1,
				tool_name: "run",
				tool_info: { name: "run", parameters: { command: "ls" } },
			}),
		});
		expect(lines).toEqual(["[agy] step 1 · run ls"]);
	});

	it("heartbeat fires after heartbeatMs of silence and honors the throttle", () => {
		const lines: string[] = [];
		const { reporter, advance, fireHeartbeatChecks, intervals } = makeReporter((l) => lines.push(l));
		reporter.startHeartbeat();
		expect(intervals.length).toBe(1);
		expect(intervals[0]?.ms).toBe(1000); // poll interval = min(heartbeatMs, 1000)

		// 9s of silence: below the 10s heartbeat threshold → nothing.
		advance(9_000);
		fireHeartbeatChecks();
		expect(lines.length).toBe(0);

		// Past 10s of silence → heartbeat line.
		advance(1_200);
		fireHeartbeatChecks();
		expect(lines.length).toBe(1);
		expect(lines[0]).toMatch(/\[agy\] ▸ step 1 · working · running/);

		// A fresh event resets the silence clock only when it actually emits:
		// after 600ms (past the 500ms throttle) the ACTIVE event emits...
		advance(600);
		reporter.onEvent(activeEvent(2));
		expect(lines.length).toBe(2);

		// ...and 9s of silence after it stay quiet (silence measured from last send).
		advance(9_000);
		fireHeartbeatChecks();
		expect(lines.length).toBe(2);

		// Then the heartbeat kicks in again past the 10s threshold.
		advance(1_200);
		fireHeartbeatChecks();
		expect(lines.length).toBe(3);
	});

	it("stopHeartbeat detaches the interval; double start is a no-op", () => {
		const { reporter, intervals } = makeReporter(() => {});
		reporter.startHeartbeat();
		reporter.startHeartbeat();
		expect(intervals.length).toBe(1);
		reporter.stopHeartbeat();
		expect(intervals[0]?.stopped).toBe(true);
	});

	it("fires onTick every second without new events while preserving 10s heartbeat emit semantics", () => {
		const emitted: string[] = [];
		const tickElapsed: number[] = [];
		const { reporter, advance, fireHeartbeatChecks, intervals } = makeReporter((l) => emitted.push(l), {
			onTick: () => {
				tickElapsed.push(Math.floor(reporter.liveSnapshot().elapsedSeconds));
			},
		});
		reporter.startHeartbeat();
		expect(intervals.length).toBe(1);

		for (let sec = 1; sec <= 3; sec += 1) {
			advance(1_000);
			fireHeartbeatChecks();
		}
		expect(tickElapsed).toEqual([1, 2, 3]);
		expect(emitted).toHaveLength(0);

		// Same second does not trigger a duplicate tick.
		advance(200);
		fireHeartbeatChecks();
		expect(tickElapsed).toEqual([1, 2, 3]);

		// Reaching 10s emits a single heartbeat and does not double-fire onTick in the same tick.
		advance(7_000);
		fireHeartbeatChecks();
		expect(emitted).toHaveLength(1);
		expect(tickElapsed).toEqual([1, 2, 3]);

		// Stopping detaches the single interval so no further ticks fire.
		reporter.stopHeartbeat();
		expect(intervals[0]?.stopped).toBe(true);
		advance(2_000);
		fireHeartbeatChecks();
		expect(tickElapsed).toEqual([1, 2, 3]);
	});

	it("snapshot mirrors the folded progress", () => {
		const { reporter } = makeReporter(() => {});
		reporter.onEvent({
			event: "step_update",
			step_update: step({
				state: "DONE",
				step_index: 1,
				usage: { input_tokens: 100, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 110 },
			}),
		});
		expect(reporter.snapshot()).toEqual({ stepsDone: 1, tokensIn: 100, tokensOut: 10 });
	});

	it("liveSnapshot exposes current active tool, tokens and elapsed seconds", () => {
		const { reporter, advance } = makeReporter(() => {});
		reporter.onEvent(activeEvent(2));
		advance(5_000);
		expect(reporter.liveSnapshot()).toEqual({
			stepIndex: 2,
			doneSteps: 0,
			activeTool: "edit",
			tokensIn: 0,
			tokensOut: 0,
			charsGenerated: 0,
			elapsedSeconds: 5,
		});
	});
});

const PLAIN_THEME: RenderTheme = {
	fg: (_color, text) => text,
	bold: (text) => text,
};

describe("renderRunCall", () => {
	it("shows a compact 1-line header when collapsed and does not duplicate short prompts when expanded", () => {
		const collapsed = renderRunCall({ prompt: "fix tests", model: "m1" }, false, PLAIN_THEME);
		expect(collapsed).toBe('agy_run "fix tests" · model=m1');

		const expandedShort = renderRunCall({ prompt: "fix tests", model: "m1" }, true, PLAIN_THEME);
		expect(expandedShort).toBe('agy_run "fix tests" · model=m1');
	});

	it("shows the full multiline/long Task when expanded, strips escapes, and omits duplicate header summary", () => {
		const longPrompt = Array.from(
			{ length: 12 },
			(_, i) => `\x1b[31mline ${i + 1}: ${"detail-".repeat(8)}end-${i + 1}\x1b[0m`,
		).join("\r\n");
		const out = renderRunCall({ prompt: longPrompt, cwd: "/repo", model: "m1" }, true, PLAIN_THEME);
		const lines = out.split("\n");
		expect(lines[0]).toBe("agy_run /repo · model=m1");
		expect(lines[0]).not.toContain("line 1");
		expect(out).toContain("Task:");
		expect(out).toContain("  line 1: ");
		expect(out).toContain("  line 7: ");
		expect(out).toContain("  line 12: ");
		expect(out).toContain("end-12");
		expect(out).not.toContain("more line(s)");
		expect(out).not.toContain("\x1b");
		expect(out).not.toContain("\r");

		const noMeta = renderRunCall({ prompt: "first line\nsecond line" }, true, PLAIN_THEME);
		expect(noMeta).toBe("agy_run\nTask:\n  first line\n  second line");
	});
});

describe("renderRunResult", () => {
	const structuredTrace: TraceSnapshot = {
		version: 2,
		steps: [
			{ index: 0, state: "DONE", name: "read_file", stepType: "tool", target: "lib/trace.ts", durationSeconds: 0.4 },
			{
				index: 1,
				state: "ERROR",
				name: "run_command",
				stepType: "tool",
				target: "npm test",
				durationSeconds: 2.1,
				error: "1 test failed",
			},
			{ index: 2, state: "ACTIVE", name: "edit_file", stepType: "tool", target: "lib/render.ts" },
		],
		totalSteps: 3,
		omittedSteps: 0,
		failedSteps: 1,
		omitted: false,
		path: "/tmp/pi-agy-trace-123/events.jsonl",
	};

	it("renders live partial runs cleanly in collapsed and expanded modes", () => {
		const details = {
			trace: structuredTrace,
			live: {
				stepIndex: 2,
				doneSteps: 1,
				activeTool: "edit_file",
				tokensIn: 3200,
				tokensOut: 400,
				charsGenerated: 0,
				elapsedSeconds: 18,
			},
		};

		const collapsed = renderRunResult(
			{ content: [{ type: "text", text: "[agy] running" }], details, expanded: false, isPartial: true, isError: false },
			PLAIN_THEME,
		);
		expect(collapsed).toBe("▸ #3 edit_file lib/render.ts · 1 done · 1 failed · 3.2k in/400 out · 18s");

		const expanded = renderRunResult(
			{ content: [{ type: "text", text: "[agy] running" }], details, expanded: true, isPartial: true, isError: false },
			PLAIN_THEME,
		);
		expect(expanded).toContain("▸ running… · 1 done · 1 failed · 3.2k in/400 out · 18s");
		expect(expanded).toContain("Operations (3) · 1 failed:");
		expect(expanded).toContain("✓ #1 read_file lib/trace.ts (0.4s)");
		expect(expanded).toContain("✗ #2 run_command npm test (2.1s)");
		expect(expanded).toContain("↳ Error: 1 test failed");
		expect(expanded).toContain("▸ #3 edit_file lib/render.ts running…");
		expect(expanded).toContain("Raw log: /tmp/pi-agy-trace-123/events.jsonl");

		// Expanded live status bar sits below Operations and Raw log.
		const opsIdx = expanded.indexOf("Operations (3) · 1 failed:");
		const logIdx = expanded.indexOf("Raw log: /tmp/pi-agy-trace-123/events.jsonl");
		const statusIdx = expanded.indexOf("▸ running… · 1 done · 1 failed · 3.2k in/400 out · 18s");
		expect(opsIdx).toBeGreaterThanOrEqual(0);
		expect(logIdx).toBeGreaterThan(opsIdx);
		expect(statusIdx).toBeGreaterThan(logIdx);
	});

	it("adapts operation rows via Component.render(width) across 80 and 140 cols for English and Chinese", () => {
		const trace: TraceSnapshot = {
			version: 2,
			steps: [
				{
					index: 0,
					state: "DONE",
					name: "run_command",
					stepType: "tool",
					target: "npm run very-long-script-name --with-many-flags-and-arguments-that-would-wrap",
					outputPreview: "PASS test/render.test.ts (24 tests passed)",
					outputLines: 80,
					durationSeconds: 1.8,
				},
				{
					index: 1,
					state: "DONE",
					name: "read_file",
					stepType: "tool",
					target: "文档目录/非常长的中文文件路径/用来验证宽终端展示更多内容而窄终端保持单行.ts",
					outputPreview: "导出 renderRunResult 与 AgyRunResultComponent 组件实现",
					outputLines: 200,
					durationSeconds: 0.2,
				},
				{
					index: 2,
					state: "ERROR",
					name: "run_command",
					stepType: "tool",
					target: "npm test",
					outputPreview: "AssertionError: expected 1 to be 2",
					durationSeconds: 3.0,
				},
			],
			totalSteps: 3,
			omittedSteps: 0,
			failedSteps: 1,
			omitted: true,
			path: "/tmp/trace/events.jsonl",
			warning: "The local event log reached its size limit; later events were not saved.",
		};

		const component = new AgyRunResultComponent(
			{
				content: [{ type: "text", text: "running" }],
				details: {
					trace,
					live: {
						stepIndex: 2,
						doneSteps: 2,
						tokensIn: 1200,
						tokensOut: 300,
						charsGenerated: 0,
						elapsedSeconds: 18,
					},
				},
				expanded: true,
				isPartial: true,
				isError: false,
			},
			PLAIN_THEME,
		);

		const narrowLines = component.render(80);
		const narrowText = narrowLines.join("\n");
		const wideLines = component.render(140);

		// Narrow (80 cols): single-line step rows, no DONE output preview, preserves status & failure hint.
		expect(narrowText).not.toContain("PASS test/render.test.ts");
		expect(narrowText).not.toContain("导出 renderRunResult");
		expect(narrowText).toContain("↳ Output: AssertionError: expected 1 to be 2");
		expect(narrowText).toContain("Raw log (full details): /tmp/trace/events.jsonl");
		expect(narrowText).toContain("⚠ The local event log reached its size limit");

		const narrowStepRows = narrowLines.filter((l) => /^\s+[✓✗▸] #\d+/.test(l));
		expect(narrowStepRows).toHaveLength(3);
		for (const line of narrowLines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		}
		for (const row of narrowStepRows) {
			expect(displayWidth(row)).toBeLessThanOrEqual(80);
		}

		// Wide (140 cols): single-line step rows, shows more target AND single-line DONE output previews.
		const wideStepRows = wideLines.filter((l) => /^\s+[✓✗▸] #\d+/.test(l));
		expect(wideStepRows).toHaveLength(3);
		for (const line of wideLines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(140);
		}
		expect(wideStepRows[0]).toContain("--with-many-flags-and-arguments");
		expect(wideStepRows[0]).toContain("→ PASS test/render.test.ts (24 tests passed)");
		expect(wideStepRows[0]).toContain("(1.8s)");
		expect(wideStepRows[1]).toContain("用来验证宽终端展示更多内容而窄终端");
		expect(wideStepRows[1]).toContain("→ 导出 renderRunResult");
		expect(wideStepRows[1]).toContain("(0.2s)");
		expect(visibleWidth(wideStepRows[0]!)).toBeGreaterThan(visibleWidth(narrowStepRows[0]!));
		expect(visibleWidth(wideStepRows[1]!)).toBeGreaterThan(visibleWidth(narrowStepRows[1]!));

		// Updating component invalidates cache and refreshes elapsed seconds.
		component.update(
			{
				content: [{ type: "text", text: "running" }],
				details: {
					trace,
					live: {
						stepIndex: 2,
						doneSteps: 2,
						tokensIn: 1200,
						tokensOut: 300,
						charsGenerated: 0,
						elapsedSeconds: 19,
					},
				},
				expanded: true,
				isPartial: true,
				isError: false,
			},
			PLAIN_THEME,
		);
		expect(component.render(140).join("\n")).toContain("19s");
	});

	it("shows the full timeline from step #1 while running and once completed (while still honoring pre-truncated snapshots)", () => {
		const steps = Array.from({ length: 15 }, (_, i) => ({
			index: i,
			state: i === 2 ? ("ERROR" as const) : i === 14 ? ("ACTIVE" as const) : ("DONE" as const),
			name: "run_command",
			stepType: "tool",
			target: `step-cmd-${i + 1}`,
			...(i === 2 ? { error: "early failure" } : {}),
		}));
		const trace: TraceSnapshot = {
			version: 2,
			steps,
			totalSteps: 15,
			omittedSteps: 0,
			failedSteps: 1,
			omitted: false,
			path: "/tmp/trace/events.jsonl",
		};

		const liveExpanded = renderRunResult(
			{
				content: [{ type: "text", text: "running" }],
				details: { trace },
				expanded: true,
				isPartial: true,
				isError: false,
			},
			PLAIN_THEME,
		);
		expect(liveExpanded).toContain("Operations (15) · 1 failed:");
		expect(liveExpanded).not.toContain("earlier step(s) omitted");
		expect(liveExpanded).toContain("✓ #1 run_command step-cmd-1");
		expect(liveExpanded).toContain("✗ #3 run_command step-cmd-3");
		expect(liveExpanded).toContain("↳ Error: early failure");
		expect(liveExpanded).toContain("▸ #15 run_command step-cmd-15 running…");

		const doneDetails: AgyRunDetails = {
			conversationId: "conv-15",
			status: "SUCCESS",
			response: "Finished.",
			cwd: "/repo",
			durationSeconds: 30,
			numTurns: 2,
			progress: { stepsDone: 14, tokensIn: 1000, tokensOut: 200 },
			trace: {
				...trace,
				steps: steps.map((s) => (s.state === "ACTIVE" ? { ...s, state: "DONE" as const } : s)),
			},
			softDeniedNotices: [],
			stderrTail: [],
			resolvedModel: "m1",
			gitRepo: false,
		};
		const completedExpanded = renderRunResult(
			{ content: [], details: doneDetails, expanded: true, isPartial: false, isError: false },
			PLAIN_THEME,
		);
		expect(completedExpanded).toContain("Operations (15) · 1 failed:");
		expect(completedExpanded).toContain("✓ #1 run_command step-cmd-1");
		expect(completedExpanded).toContain("✗ #3 run_command step-cmd-3");
		expect(completedExpanded).toContain("↳ Error: early failure");
		expect(completedExpanded).toContain("✓ #15 run_command step-cmd-15");

		// Pre-truncated snapshots from older sessions or explicit maxSteps still show the omission notice.
		const truncatedTrace: TraceSnapshot = {
			version: 2,
			steps: steps.slice(5),
			totalSteps: 15,
			omittedSteps: 5,
			failedSteps: 1,
			omitted: true,
		};
		const legacyTruncated = renderRunResult(
			{
				content: [],
				details: { ...doneDetails, trace: truncatedTrace },
				expanded: true,
				isPartial: false,
				isError: false,
			},
			PLAIN_THEME,
		);
		expect(legacyTruncated).toContain("Operations (last 10 of 15) · 1 failed:");
		expect(legacyTruncated).toContain("… 5 earlier step(s) omitted");
	});

	it("preserves all 45 steps across running, agent_response streaming, completion, and failure without ACTIVE duplicates", () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-render-45-"));
		const trace = new RunTrace({ showToolOutput: true, directory: dir });
		let now = 10_000;
		const reporter = new RunProgressReporter({
			emit: () => {},
			throttleMs: 500,
			heartbeatMs: 10_000,
			now: () => now,
		});

		try {
			const makeToolEvent = (index: number, state: "ACTIVE" | "DONE"): AgyEvent => ({
				event: "step_update",
				step_update: {
					conversation_id: "conv-45",
					step_index: index,
					step_type: "tool",
					state,
					tool_name: "run_command",
					tool_info: {
						name: "run_command",
						parameters: state === "ACTIVE" ? { CommandLine: `step-task-${index + 1}` } : {},
						...(state === "DONE" ? { output: `done-output-${index + 1}` } : {}),
					},
					...(state === "DONE" ? { duration_seconds: 0.3 } : {}),
				},
			});

			// Steps 0..43: ACTIVE -> DONE; step 44: ACTIVE (running).
			for (let i = 0; i < 44; i += 1) {
				const active = makeToolEvent(i, "ACTIVE");
				trace.add(active);
				reporter.onEvent(active);
				now += 300;
				const done = makeToolEvent(i, "DONE");
				trace.add(done);
				reporter.onEvent(done);
			}
			const lastActive = makeToolEvent(44, "ACTIVE");
			trace.add(lastActive);
			reporter.onEvent(lastActive);

			// 1) Running state: first (#1) and last (#45 ACTIVE) are both visible, and DONE steps have no ACTIVE duplicate.
			const runningTrace = trace.snapshot();
			const runningExpanded = renderRunResult(
				{
					content: [{ type: "text", text: "[agy] running" }],
					details: { trace: runningTrace, live: reporter.liveSnapshot() },
					expanded: true,
					isPartial: true,
					isError: false,
				},
				PLAIN_THEME,
				120,
			);
			expect(runningExpanded).toContain("Operations (45):");
			expect(runningExpanded).not.toContain("earlier step(s) omitted");
			expect(runningExpanded).toContain("✓ #1 run_command step-task-1");
			expect(runningExpanded).toContain("▸ #45 run_command step-task-45 running…");
			expect(runningExpanded).not.toContain("▸ #1 run_command");
			expect(runningExpanded).not.toContain("▸ #44 run_command");
			expect(runningExpanded.match(/^\s+[✓✗▸] #\d+/gm)).toHaveLength(45);

			// Finish step 44 -> DONE, then start agent_response streaming deltas.
			now += 400;
			const lastDone = makeToolEvent(44, "DONE");
			trace.add(lastDone);
			reporter.onEvent(lastDone);

			for (const chunk of ["Final answer part 1. ", "Final answer part 2."]) {
				now += 250;
				const responseDelta: AgyEvent = {
					event: "step_update",
					step_update: {
						conversation_id: "conv-45",
						step_index: 45,
						step_type: "agent_response",
						state: "ACTIVE",
						text_delta: chunk,
					},
				};
				trace.add(responseDelta);
				reporter.onEvent(responseDelta);
			}

			// 2) agent_response streaming phase: full timeline (#1..#45) remains visible with no ACTIVE step rows.
			const streamingTrace = trace.snapshot();
			const streamingInput = {
				content: [{ type: "text", text: "[agy] streaming" }],
				details: { trace: streamingTrace, live: reporter.liveSnapshot() },
				expanded: true,
				isPartial: true,
				isError: false,
			};
			const streamingExpanded = renderRunResult(streamingInput, PLAIN_THEME, 120);
			expect(streamingExpanded).toContain("Operations (45):");
			expect(streamingExpanded).toContain("✓ #1 run_command step-task-1");
			expect(streamingExpanded).toContain("✓ #45 run_command step-task-45");
			expect(streamingExpanded).not.toContain("▸ #45 run_command");
			expect(streamingExpanded.match(/^\s+▸ #\d+/gm)).toBeNull();
			expect(streamingExpanded.match(/^\s+✓ #\d+/gm)).toHaveLength(45);
			expect(streamingExpanded).toContain("▸ running… · 45 done");

			// Component tick update reuses cached trace rendering and updates elapsed seconds identically.
			const component = new AgyRunResultComponent(streamingInput, PLAIN_THEME);
			expect(component.render(120).join("\n")).toBe(streamingExpanded);
			now += 1_000;
			const nextStreamingInput = {
				...streamingInput,
				details: { trace: trace.snapshot(), live: reporter.liveSnapshot() },
			};
			component.update(nextStreamingInput, PLAIN_THEME);
			expect(component.render(120).join("\n")).toBe(renderRunResult(nextStreamingInput, PLAIN_THEME, 120));

			// 3) Completed state with long response & diagnostics: Operations (#1..#45) appears AFTER Response and Diagnostics.
			const doneDetails: AgyRunDetails = {
				conversationId: "conv-45",
				status: "SUCCESS",
				response: Array.from({ length: 80 }, (_, i) => `long-reply-line-${i + 1}`).join("\n"),
				cwd: "/repo",
				durationSeconds: 42,
				numTurns: 1,
				progress: reporter.snapshot(),
				trace: trace.snapshot(),
				softDeniedNotices: [],
				stderrTail: ["diag-line-1"],
				resolvedModel: "m1",
				gitRepo: false,
			};
			const completedExpanded = renderRunResult(
				{ content: [], details: doneDetails, expanded: true, isPartial: false, isError: false },
				PLAIN_THEME,
				120,
			);
			expect(completedExpanded).toContain("Operations (45):");
			expect(completedExpanded).toContain("✓ #1 run_command step-task-1");
			expect(completedExpanded).toContain("✓ #45 run_command step-task-45");
			expect(completedExpanded.match(/^\s+▸ #\d+/gm)).toBeNull();
			expect(completedExpanded.match(/^\s+✓ #\d+/gm)).toHaveLength(45);
			const responseIdx = completedExpanded.indexOf("Response:");
			const diagIdx = completedExpanded.indexOf("Diagnostics:");
			const opsIdx = completedExpanded.indexOf("Operations (45):");
			expect(responseIdx).toBe(0);
			expect(diagIdx).toBeGreaterThan(responseIdx);
			expect(opsIdx).toBeGreaterThan(diagIdx);
			expect(completedExpanded.lastIndexOf("✓ SUCCESS")).toBeGreaterThan(opsIdx);

			// 4) Failed state: preserves all received operations from #1 through #45.
			const failedExpanded = renderRunResult(
				{
					content: [{ type: "text", text: "agy run timed out after 10m." }],
					details: { trace: trace.snapshot(), failure: true },
					expanded: true,
					isPartial: false,
					isError: true,
				},
				PLAIN_THEME,
				120,
			);
			expect(failedExpanded).toContain("✗ agy run timed out after 10m.");
			expect(failedExpanded).toContain("Operations (45):");
			expect(failedExpanded).toContain("✓ #1 run_command step-task-1");
			expect(failedExpanded).toContain("✓ #45 run_command step-task-45");
			expect(failedExpanded.indexOf("Operations (45):")).toBeGreaterThan(
				failedExpanded.indexOf("✗ agy run timed out after 10m."),
			);
		} finally {
			trace.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("renders failed runs with the error and preserved operation trace when expanded", () => {
		const details = { trace: structuredTrace, failure: true };
		const collapsed = renderRunResult(
			{
				content: [{ type: "text", text: "\x1b[31magy run timed out\x1b[0m\ndetails" }],
				details,
				expanded: false,
				isPartial: false,
				isError: true,
			},
			PLAIN_THEME,
		);
		expect(collapsed).toBe("✗ agy run timed out details");

		const expanded = renderRunResult(
			{
				content: [{ type: "text", text: "\x1b[31magy run timed out\x1b[0m\ndetails" }],
				details,
				expanded: true,
				isPartial: false,
				isError: true,
			},
			PLAIN_THEME,
		);
		expect(expanded).toContain("✗ agy run timed out\ndetails");
		expect(expanded).toContain("Operations (3) · 1 failed:");
		expect(expanded).toContain("Raw log: /tmp/pi-agy-trace-123/events.jsonl");
		expect(expanded).not.toContain("\x1b");
	});

	it("renders completed runs with workspace diffstat, trace, bounded response and notices", () => {
		const details: AgyRunDetails = {
			conversationId: "conv-1",
			status: "SUCCESS",
			response: Array.from({ length: 140 }, (_, i) => `resp-line-${i + 1}`).join("\n"),
			cwd: "/repo",
			durationSeconds: 12,
			numTurns: 2,
			progress: { stepsDone: 3, tokensIn: 1200, tokensOut: 300 },
			trace: {
				version: 2,
				steps: [{ index: 0, state: "DONE", name: "edit_file", stepType: "tool", target: "a.ts" }],
				totalSteps: 1,
				omittedSteps: 0,
				failedSteps: 0,
				omitted: false,
				path: "/tmp/trace/events.jsonl",
			},
			softDeniedNotices: ["permission denied for \x1b[31mrm\x1b[0m"],
			stderrTail: ["warn line"],
			resolvedModel: "m1",
			gitRepo: true,
			workspaceChanges: { changed: 2, insertions: 10, deletions: 3, files: ["a.ts", "b.ts"] },
			fullOutputPath: "/tmp/full-output.txt",
		};

		const collapsed = renderRunResult(
			{ content: [], details, expanded: false, isPartial: false, isError: false },
			PLAIN_THEME,
		);
		const summary = "✓ SUCCESS · 2 turn(s) · 12s · 1.2k in/300 out · conv conv-1";
		expect(collapsed.split("\n").at(-1)).toBe(summary);
		expect(collapsed).toContain("↯ workspace: 2 file(s) changed, +10 -3 (a.ts, b.ts)");
		expect(collapsed).toContain("resp-line-1");

		const expanded = renderRunResult(
			{ content: [], details, expanded: true, isPartial: false, isError: false },
			PLAIN_THEME,
		);
		expect(expanded).toContain("Operations (1):");
		expect(expanded).toContain("✓ #1 edit_file a.ts");
		expect(expanded).toContain("Response:");
		expect(expanded).toContain("resp-line-120");
		expect(expanded).not.toContain("resp-line-121");
		expect(expanded).toContain("response truncated in view; see full output: /tmp/full-output.txt");
		expect(expanded).toContain("Permission notices:");
		expect(expanded).toContain("⚠ permission denied for rm");
		expect(expanded).toContain("Diagnostics:");
		expect(expanded.indexOf("Operations (1):")).toBeGreaterThan(expanded.indexOf("Response:"));
		expect(expanded.indexOf("Operations (1):")).toBeGreaterThan(expanded.indexOf("Diagnostics:"));
		expect(expanded.split("\n").at(-1)).toBe(summary);
		expect(expanded).not.toContain("\x1b");
	});

	it("remains compatible with legacy v0.4.0 line traces and v0.3.0 sessions without trace", () => {
		const baseDetails: AgyRunDetails = {
			conversationId: "old-conv",
			status: "SUCCESS",
			response: "Done.",
			cwd: "/repo",
			durationSeconds: 5,
			numTurns: 1,
			progress: { stepsDone: 1, tokensIn: 100, tokensOut: 20 },
			softDeniedNotices: [],
			stderrTail: [],
			resolvedModel: "m1",
			gitRepo: false,
		};

		const v030 = renderRunResult(
			{ content: [], details: baseDetails, expanded: true, isPartial: false, isError: false },
			PLAIN_THEME,
		);
		expect(v030).toContain("✓ SUCCESS");
		expect(v030).toContain("Response:\nDone.");
		expect(v030).not.toContain("Operations");

		const v040 = renderRunResult(
			{
				content: [],
				details: {
					...baseDetails,
					trace: {
						lines: ["[1] DONE · run_command", "  Output: \x1b[32mok\x1b[0m"],
						omitted: false,
						path: "/tmp/old/events.jsonl",
					},
				},
				expanded: true,
				isPartial: false,
				isError: false,
			},
			PLAIN_THEME,
		);
		expect(v040).toContain("Operation trace (legacy):");
		expect(v040).toContain("[1] DONE · run_command");
		expect(v040).toContain("Raw log: /tmp/old/events.jsonl");
		expect(v040).not.toContain("\x1b");
	});
});
