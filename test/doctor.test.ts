import { describe, expect, it } from "vitest";
import {
	defaultSettingsPath,
	formatDoctorReport,
	parseSettings,
	runDoctor,
} from "../.pi/extensions/agy-subagent/lib/doctor.js";
import { isSuccessfulStatus } from "../.pi/extensions/agy-subagent/lib/types.js";

describe("parseSettings", () => {
	it("extracts modelProvider and permissions.allow count", () => {
		const raw = JSON.stringify({
			modelProvider: "gemini",
			permissions: { allow: ["tool.a", "tool.b", { tool: "shell" }] },
		});
		expect(parseSettings(raw)).toEqual({ modelProvider: "gemini", permissionsAllow: 3 });
	});

	it("defaults to zero allow rules when permissions is missing", () => {
		expect(parseSettings("{}")).toEqual({ modelProvider: undefined, permissionsAllow: 0 });
		expect(parseSettings('{"permissions":{}}').permissionsAllow).toBe(0);
		expect(parseSettings('{"permissions":{"allow":"not-an-array"}}').permissionsAllow).toBe(0);
	});

	it("reports a parseError for invalid JSON without throwing", () => {
		const parsed = parseSettings("{broken");
		expect(parsed.parseError).toBeTruthy();
		expect(parsed.permissionsAllow).toBe(0);
	});
});

describe("defaultSettingsPath", () => {
	it("points inside ~/.gemini/antigravity-cli", () => {
		expect(defaultSettingsPath()).toMatch(/[\\/]\.gemini[\\/]antigravity-cli[\\/]settings\.json$/);
	});
});

describe("runDoctor / formatDoctorReport", () => {
	it("never throws even without agy installed", async () => {
		const report = await runDoctor();
		expect(report.binary.requested).toBeTruthy();
		expect(Array.isArray(report.hints)).toBe(true);
		expect(typeof report.env.geminiApiKeySet).toBe("boolean");
	});

	it("produces an install hint when the binary is missing", async () => {
		const report = await runDoctor();
		if (!report.binary.found) {
			expect(report.hints.join("\n")).toMatch(/install/i);
			const text = formatDoctorReport(report);
			expect(text).toMatch(/\[fail\]/);
			expect(text).toMatch(/hint:/);
		}
	});

	it("formats a found binary with version and AGY_BIN line", () => {
		const text = formatDoctorReport({
			binary: { requested: "agy", found: true, resolvedPath: "C:/agy/bin/agy.exe", version: "1.1.22" },
			settings: { path: "s.json", exists: true, modelProvider: "gemini", permissionsAllow: 2 },
			env: { geminiApiKeySet: false },
			hints: ['modelProvider is "gemini" but GEMINI_API_KEY is not set: headless runs will fail auth.'],
		});
		expect(text).toContain("1.1.22");
		expect(text).toContain("C:/agy/bin/agy.exe");
		expect(text).toContain("permissions.allow: 2");
		expect(text).toMatch(/GEMINI_API_KEY: not set/);
	});
});

describe("isSuccessfulStatus", () => {
	it("narrows only SUCCESS", () => {
		expect(isSuccessfulStatus("SUCCESS")).toBe(true);
		expect(isSuccessfulStatus("ERROR")).toBe(false);
		expect(isSuccessfulStatus("TIMEOUT")).toBe(false);
		expect(isSuccessfulStatus("CANCELLED")).toBe(false);
		expect(isSuccessfulStatus("SOMETHING_NEW")).toBe(false);
	});
});
