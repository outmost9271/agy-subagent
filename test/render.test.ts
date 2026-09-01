import { describe, expect, it } from "vitest";
import {
	ACTIVE_THROTTLE_MS,
	applyStepUpdate,
	createRunProgress,
	describeActiveStep,
	formatDuration,
	formatRunHeader,
	formatRunSummary,
	formatTokens,
	RunProgressReporter,
	truncateOneline,
} from "../.pi/extensions/agy-subagent/lib/render.js";
import { describeStep } from "../.pi/extensions/agy-subagent/lib/utils.js";
import type { AgyStepUpdate } from "../.pi/extensions/agy-subagent/lib/types.js";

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

	function makeReporter(emit: (line: string) => void, over: Partial<{ throttleMs: number; heartbeatMs: number }> = {}) {
		let t = 1_000_000;
		const intervals: FakeInterval[] = [];
		const reporter = new RunProgressReporter({
			emit,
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
});
