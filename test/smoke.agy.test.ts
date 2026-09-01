/**
 * End-to-end smoke tests against the REAL agy CLI.
 *
 * Skipped by default (they spend tokens and need an authenticated agy).
 * Run manually with:
 *
 *   AGY_SMOKE=1 npx vitest run test/smoke.agy.test.ts
 *
 * Covers the Phase-6 acceptance checklist: doctor, simple run, conversation
 * resume, timeout kill.
 */

import { describe, expect, it } from "vitest";
import { readFile, rm } from "node:fs/promises";
import { runDoctor } from "../.pi/extensions/agy-subagent/lib/doctor.js";
import { runAgyStream } from "../.pi/extensions/agy-subagent/lib/process.js";
import { shapeResponse } from "../.pi/extensions/agy-subagent/lib/output.js";
import { isSuccessfulStatus } from "../.pi/extensions/agy-subagent/lib/types.js";

const enabled = process.env.AGY_SMOKE === "1";
const d = enabled ? describe : describe.skip;

const BASE_ARGS = ["--output-format", "stream-json", "--disable-slash-commands"];

d("smoke: real agy CLI", () => {
	let conversationId = "";

	it("doctor finds the binary and reports setup", async () => {
		const report = await runDoctor();
		expect(report.binary.found).toBe(true);
		expect(report.binary.version).toMatch(/^\d+\.\d+/);
	});

	it(
		"runs a trivial headless task end-to-end",
		async () => {
			const outcome = await runAgyStream({
				args: ["-p", "Reply with exactly: OK", ...BASE_ARGS, "--print-timeout", "3m"],
				cwd: process.cwd(),
				timeoutMs: 3 * 60_000 + 15_000,
			});
			expect(outcome.aborted).toBe(false);
			expect(outcome.timedOut).toBe(false);
			expect(outcome.spawnError).toBeUndefined();
			expect(outcome.result).toBeDefined();
			expect(isSuccessfulStatus(outcome.result!.status)).toBe(true);
			expect(outcome.result!.response.trim()).toContain("OK");
			expect(outcome.result!.usage.total_tokens).toBeGreaterThan(0);
			conversationId = outcome.result!.conversation_id;
			expect(conversationId.length).toBeGreaterThan(0);
		},
		3 * 60_000 + 30_000,
	);

	// Note: agy may fork the conversation on resume (new conversation_id); the
	// meaningful assertions are SUCCESS plus recall of the prior context.
	it(
		"resumes the previous conversation via --conversation",
		async () => {
			const outcome = await runAgyStream({
				args: [
					"-p",
					"What was the exact text I asked you to reply with in the previous message? Answer with just that text.",
					"--conversation",
					conversationId,
					...BASE_ARGS,
					"--print-timeout",
					"3m",
				],
				cwd: process.cwd(),
				timeoutMs: 3 * 60_000 + 15_000,
			});
			expect(outcome.result).toBeDefined();
			expect(isSuccessfulStatus(outcome.result!.status)).toBe(true);
			expect(outcome.result!.response).toMatch(/OK/i);
		},
		3 * 60_000 + 30_000,
	);

	it("timeout kills the process and reports timedOut", async () => {
		const outcome = await runAgyStream({
			args: [
				"-p",
				"Write the numbers from 1 to 100, one per line, with a full sentence of commentary for each.",
				...BASE_ARGS,
				"--print-timeout",
				"5m",
			],
			cwd: process.cwd(),
			timeoutMs: 5_000,
		});
		expect(outcome.timedOut).toBe(true);
		expect(outcome.result).toBeUndefined();
	}, 30_000);

	it(
		"shapeResponse tail mode truncates a real response and writes the full text",
		async () => {
			const outcome = await runAgyStream({
				args: [
					"-p",
					"Write a 10-line story about a robot, one sentence per line.",
					...BASE_ARGS,
					"--print-timeout",
					"3m",
				],
				cwd: process.cwd(),
				timeoutMs: 3 * 60_000 + 15_000,
			});
			expect(outcome.result).toBeDefined();
			expect(isSuccessfulStatus(outcome.result!.status)).toBe(true);

			// Tiny thresholds force truncation on a real response.
			const shaped = await shapeResponse(outcome.result!.response.trim(), {
				mode: "tail",
				limits: { maxBytes: 200, maxLines: 3 },
			});
			expect(shaped.truncated).toBe(true);
			expect(shaped.fullOutputPath).toBeTruthy();
			expect(shaped.notice).toMatch(/Full output saved to:/);
			// The saved file holds the FULL response.
			const saved = await readFile(shaped.fullOutputPath!, "utf8");
			expect(saved).toBe(outcome.result!.response.trim());
			await rm(shaped.fullOutputPath!, { force: true });
		},
		3 * 60_000 + 30_000,
	);
});
