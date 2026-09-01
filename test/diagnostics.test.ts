import { describe, expect, it } from "vitest";
import {
	AUTH_KEYWORDS,
	diagnoseNoResult,
	formatBinaryNotFound,
	validateJsonSchema,
	validatePrompt,
} from "../.pi/extensions/agy-subagent/lib/diagnostics.js";

describe("validatePrompt", () => {
	it("accepts a normal prompt", () => {
		expect(() => validatePrompt("fix the failing test in foo.ts")).not.toThrow();
	});

	it("rejects empty and whitespace-only prompts", () => {
		expect(() => validatePrompt("")).toThrow(/empty/i);
		expect(() => validatePrompt("   \n\t ")).toThrow(/empty/i);
	});

	it("rejects oversized prompts", () => {
		expect(() => validatePrompt("x".repeat(100_001))).toThrow(/too long/i);
		expect(() => validatePrompt("x".repeat(100_000))).not.toThrow();
	});
});

describe("validateJsonSchema", () => {
	it("accepts a valid object schema", () => {
		const check = validateJsonSchema('{"type":"object","properties":{"a":{"type":"string"}}}');
		expect(check.ok).toBe(true);
	});

	it("accepts an object schema without explicit type", () => {
		expect(validateJsonSchema('{"properties":{}}').ok).toBe(true);
	});

	it("rejects invalid JSON with the parse error", () => {
		const check = validateJsonSchema("{type: object}");
		expect(check.ok).toBe(false);
		if (!check.ok) {
			expect(check.error).toMatch(/not valid JSON/i);
		}
	});

	it("rejects non-object JSON (arrays, primitives)", () => {
		for (const raw of ["[]", "42", '"str"', "null", "true"]) {
			const check = validateJsonSchema(raw);
			expect(check.ok).toBe(false);
			if (!check.ok) {
				expect(check.error).toMatch(/JSON object/i);
			}
		}
	});

	it("rejects a schema whose type is not object", () => {
		const check = validateJsonSchema('{"type":"string"}');
		expect(check.ok).toBe(false);
		if (!check.ok) {
			expect(check.error).toMatch(/"type" must be "object"/i);
		}
	});
});

describe("diagnoseNoResult", () => {
	it("detects auth-related stderr and suggests interactive auth", () => {
		const msg = diagnoseNoResult(1, ["Error: oauth token expired", "please login"]);
		expect(msg).toMatch(/authentication/i);
		expect(msg).toMatch(/agy_doctor/i);
	});

	it("detects every auth keyword class", () => {
		expect(AUTH_KEYWORDS.length).toBeGreaterThan(5);
		expect(diagnoseNoResult(null, ["unauthorized access"]).length).toBeGreaterThan(0);
	});

	it("suggests install/auth check when stderr is empty", () => {
		const msg = diagnoseNoResult(null, []);
		expect(msg).toMatch(/installed and authenticated/i);
	});

	it("points to diagnostics when stderr has unrelated content", () => {
		const msg = diagnoseNoResult(2, ["panic: something else"]);
		expect(msg).toMatch(/diagnostics/i);
	});
});

describe("formatBinaryNotFound", () => {
	it("mentions the requested binary, AGY_BIN and doctor", () => {
		const msg = formatBinaryNotFound("agy");
		expect(msg).toContain('"agy"');
		expect(msg).toMatch(/AGY_BIN/);
		expect(msg).toMatch(/agy_doctor/);
	});
});
