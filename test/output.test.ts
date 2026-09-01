import { describe, expect, it } from "vitest";
import { readFile, rm } from "node:fs/promises";
import { createTempWriter, shapeResponse, type OutputLimits } from "../.pi/extensions/agy-subagent/lib/output.js";

const LIMITS: OutputLimits = { maxBytes: 50_000, maxLines: 2000 };

describe("shapeResponse", () => {
	it("full mode never truncates, even for huge responses", async () => {
		const big = "x".repeat(500_000);
		let writes = 0;
		const shaped = await shapeResponse(big, {
			mode: "full",
			limits: LIMITS,
			writeFullOutput: async () => {
				writes++;
				return "/tmp/unused";
			},
		});
		expect(shaped).toEqual({ text: big, truncated: false });
		expect(writes).toBe(0);
	});

	it("tail mode leaves short responses untouched", async () => {
		const small = "all good\nQA passed";
		const shaped = await shapeResponse(small, {
			mode: "tail",
			limits: LIMITS,
			writeFullOutput: async () => "/tmp/unused",
		});
		expect(shaped).toEqual({ text: small, truncated: false });
	});

	it("tail mode truncates by bytes, keeps the tail, saves full text and returns a notice", async () => {
		const big = `header\n${"x".repeat(60_000)}\nCONCLUSION: all tests passed`;
		const written: string[] = [];
		const shaped = await shapeResponse(big, {
			mode: "tail",
			limits: LIMITS,
			writeFullOutput: async (content) => {
				written.push(content);
				return "/tmp/full-output.md";
			},
		});
		expect(shaped.truncated).toBe(true);
		expect(shaped.fullOutputPath).toBe("/tmp/full-output.md");
		expect(shaped.text).toContain("CONCLUSION: all tests passed"); // tail preserved
		expect(shaped.text).not.toContain("header"); // head dropped
		expect(shaped.notice).toMatch(/output truncated: .* of .* \(\d+ of \d+ lines, limit hit: bytes\)/);
		expect(shaped.notice).toContain("Full output saved to: /tmp/full-output.md");
		expect(written).toEqual([big]); // FULL original content saved
	});

	it("honors custom line thresholds from config", async () => {
		const manyLines = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
		const shaped = await shapeResponse(manyLines, {
			mode: "tail",
			limits: { maxBytes: 50_000, maxLines: 10 },
			writeFullOutput: async () => "/tmp/x",
		});
		expect(shaped.truncated).toBe(true);
		expect(shaped.text.split("\n").length).toBeLessThanOrEqual(11);
		expect(shaped.text).toContain("line 49"); // last line kept
	});

	it("never truncates structured_output-adjacent empty responses", async () => {
		const shaped = await shapeResponse("", { mode: "tail", limits: LIMITS, writeFullOutput: async () => "/tmp/x" });
		expect(shaped.truncated).toBe(false);
		expect(shaped.text).toBe("");
	});
});

describe("createTempWriter", () => {
	it("writes the content to a real temp file and returns its path", async () => {
		const writer = createTempWriter();
		const path = await writer("full response content\nline 2");
		expect(path).toMatch(/antigravity-runs[\\/]agy-run-.*\.md$/);
		const content = await readFile(path, "utf8");
		expect(content).toBe("full response content\nline 2");
		await rm(path, { force: true });
	});
});
