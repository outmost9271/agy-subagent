import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { describeStep, resolveCwd, toPiUsage } from "../.pi/extensions/agy-subagent/lib/utils.js";
import type { AgyEvent } from "../.pi/extensions/agy-subagent/lib/types.js";

const SESSION_CWD = resolve("repo");
const ABS_CWD = resolve("abs");
const ABS_PATH = resolve("abs", "path");

describe("resolveCwd", () => {
	it("falls back to the session cwd for missing/empty values", () => {
		expect(resolveCwd(undefined, SESSION_CWD)).toBe(SESSION_CWD);
		expect(resolveCwd("", SESSION_CWD)).toBe(SESSION_CWD);
		expect(resolveCwd("   ", SESSION_CWD)).toBe(SESSION_CWD);
	});

	it("strips a leading '@' (model path prefix) with optional whitespace", () => {
		expect(resolveCwd(`@${ABS_CWD}`, SESSION_CWD)).toBe(ABS_CWD);
		expect(resolveCwd(`@ ${ABS_CWD}`, SESSION_CWD)).toBe(ABS_CWD);
		expect(resolveCwd("@", SESSION_CWD)).toBe(SESSION_CWD);
	});

	it("returns absolute paths unchanged (trimmed)", () => {
		expect(resolveCwd(ABS_PATH, SESSION_CWD)).toBe(ABS_PATH);
		expect(resolveCwd(`  ${ABS_PATH}  `, SESSION_CWD)).toBe(ABS_PATH);
	});

	it("resolves relative paths against the session cwd", () => {
		const expected = resolve(SESSION_CWD, "sub/dir");
		expect(resolveCwd("sub/dir", SESSION_CWD)).toBe(expected);
	});
});

describe("describeStep", () => {
	it("ignores non step_update events", () => {
		expect(
			describeStep({ event: "init", conversation_id: "c", init: { cwd: "x", tools: [], permission_mode: "default" } }),
		).toBeUndefined();
	});

	it("ignores steps that are not DONE", () => {
		const event: AgyEvent = {
			event: "step_update",
			step_update: { conversation_id: "c", step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "edit" },
		};
		expect(describeStep(event)).toBeUndefined();
	});

	it("summarizes a DONE tool step with its command line", () => {
		const event: AgyEvent = {
			event: "step_update",
			step_update: {
				conversation_id: "c",
				step_index: 3,
				state: "DONE",
				step_type: "tool",
				tool_name: "run_command",
				tool_info: { name: "run_command", parameters: { CommandLine: "npm test" } },
			},
		};
		expect(describeStep(event)).toBe("[agy] step 3 · run_command npm test");
	});

	it("falls back to 'command' then 'path' parameters for the summary", () => {
		const base = { conversation_id: "c", state: "DONE" as const, step_type: "tool" };
		const withCommand: AgyEvent = {
			event: "step_update",
			step_update: {
				...base,
				step_index: 1,
				tool_name: "shell",
				tool_info: { name: "shell", parameters: { command: "ls -la" } },
			},
		};
		expect(describeStep(withCommand)).toBe("[agy] step 1 · shell ls -la");

		const withPath: AgyEvent = {
			event: "step_update",
			step_update: {
				...base,
				step_index: 2,
				tool_name: "read",
				tool_info: { name: "read", parameters: { path: "a.ts" } },
			},
		};
		expect(describeStep(withPath)).toBe("[agy] step 2 · read a.ts");
	});

	it("truncates long commands to 100 characters", () => {
		const long = "x".repeat(150);
		const event: AgyEvent = {
			event: "step_update",
			step_update: {
				conversation_id: "c",
				step_index: 9,
				state: "DONE",
				step_type: "tool",
				tool_name: "run_command",
				tool_info: { name: "run_command", parameters: { CommandLine: long } },
			},
		};
		const line = describeStep(event);
		expect(line).toBe(`[agy] step 9 · run_command ${"x".repeat(100)}`);
	});

	it("summarizes a DONE agent_response with output tokens", () => {
		const event: AgyEvent = {
			event: "step_update",
			step_update: {
				conversation_id: "c",
				step_index: 4,
				state: "DONE",
				step_type: "agent_response",
				usage: { input_tokens: 10, output_tokens: 42, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 52 },
			},
		};
		expect(describeStep(event)).toBe("[agy] step 4 · response (42 out tok)");
	});

	it("skips checkpoint and user_input steps", () => {
		const base = { conversation_id: "c", state: "DONE" as const };
		expect(
			describeStep({ event: "step_update", step_update: { ...base, step_index: 5, step_type: "checkpoint" } }),
		).toBeUndefined();
		expect(
			describeStep({ event: "step_update", step_update: { ...base, step_index: 6, step_type: "user_input" } }),
		).toBeUndefined();
	});

	it("falls back to the raw step_type for unknown DONE steps", () => {
		const event: AgyEvent = {
			event: "step_update",
			step_update: { conversation_id: "c", step_index: 7, state: "DONE", step_type: "exotic_step" },
		};
		expect(describeStep(event)).toBe("[agy] step 7 · exotic_step");
	});
});

describe("toPiUsage", () => {
	it("maps all fields and keeps missing totals derived from input+output", () => {
		const usage = toPiUsage({
			input_tokens: 100,
			output_tokens: 50,
			thinking_tokens: 20,
			cache_read_tokens: 30,
			total_tokens: 200,
		});
		expect(usage).toMatchObject({
			input: 100,
			output: 50,
			cacheRead: 30,
			cacheWrite: 0,
			reasoning: 20,
			totalTokens: 200,
		});
		expect(usage.cost.total).toBe(0);
	});

	it("defaults everything to zero for undefined usage", () => {
		const usage = toPiUsage(undefined);
		expect(usage.input).toBe(0);
		expect(usage.output).toBe(0);
		expect(usage.cacheRead).toBe(0);
		expect(usage.totalTokens).toBe(0);
		expect(usage.reasoning).toBeUndefined();
	});
});
