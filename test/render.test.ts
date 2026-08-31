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
	truncateOneline,
} from "../.pi/extensions/antigravity/lib/render.js";
import { describeStep } from "../.pi/extensions/antigravity/lib/utils.js";
import type { AgyStepUpdate } from "../.pi/extensions/antigravity/lib/types.js";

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
