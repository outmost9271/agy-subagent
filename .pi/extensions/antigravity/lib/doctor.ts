/**
 * Doctor for the local Antigravity CLI setup: binary presence/version,
 * CLI settings file, and actionable hints. Designed to be usable even when
 * `agy` is missing or unauthenticated (it reports, it never throws).
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { agyBinary, runAgyCommand } from "./process.js";

const execFileAsync = promisify(execFile);

export interface AgyDoctorReport {
	binary: {
		requested: string;
		/** True when `agy --version` ran successfully. */
		found: boolean;
		/** Resolved path (via where/which), when the binary is a bare name. */
		resolvedPath?: string;
		version?: string;
		error?: string;
	};
	settings: {
		path: string;
		exists: boolean;
		modelProvider?: string;
		/** Number of entries in permissions.allow, when present. */
		permissionsAllow: number;
		parseError?: string;
	};
	env: {
		/** Whether GEMINI_API_KEY is set (value never reported). */
		geminiApiKeySet: boolean;
	};
	hints: string[];
}

/** Pure parser for the CLI settings file (unit-testable). */
export function parseSettings(raw: string): { modelProvider?: string; permissionsAllow: number; parseError?: string } {
	try {
		const parsed = JSON.parse(raw) as { modelProvider?: unknown; permissions?: { allow?: unknown } };
		const result: { modelProvider?: string; permissionsAllow: number; parseError?: string } = {
			permissionsAllow: Array.isArray(parsed.permissions?.allow) ? parsed.permissions.allow.length : 0,
		};
		if (typeof parsed.modelProvider === "string") {
			result.modelProvider = parsed.modelProvider;
		}
		return result;
	} catch (e) {
		return { permissionsAllow: 0, parseError: (e as Error).message };
	}
}

export function defaultSettingsPath(): string {
	return join(homedir(), ".gemini", "antigravity-cli", "settings.json");
}

async function loadSettings(): Promise<AgyDoctorReport["settings"]> {
	const path = defaultSettingsPath();
	try {
		const raw = await readFile(path, "utf8");
		return { path, exists: true, ...parseSettings(raw) };
	} catch {
		return { path, exists: false, permissionsAllow: 0 };
	}
}

/** Best-effort full-path lookup for a bare binary name. */
async function whichAgy(bin: string): Promise<string | undefined> {
	if (bin.includes("/") || bin.includes("\\")) {
		return undefined; // Already a path; nothing to resolve.
	}
	try {
		const cmd = process.platform === "win32" ? "where" : "which";
		const { stdout } = await execFileAsync(cmd, [bin], { windowsHide: true });
		return stdout
			.split(/\r?\n/)
			.map((l) => l.trim())
			.find((l) => l.length > 0);
	} catch {
		return undefined;
	}
}

async function checkVersion(): Promise<{ version?: string; error?: string }> {
	try {
		return { version: (await runAgyCommand(["--version"], 15_000)).trim() };
	} catch (e) {
		const err = e as Error & { code?: string };
		return { error: err.code === "ENOENT" ? "binary not found" : err.message.slice(0, 200) };
	}
}

export async function runDoctor(): Promise<AgyDoctorReport> {
	const requested = agyBinary();
	const [{ version, error }, resolvedPath, settings] = await Promise.all([
		checkVersion(),
		whichAgy(requested),
		loadSettings(),
	]);
	const found = version !== undefined;
	const env = { geminiApiKeySet: Boolean(process.env.GEMINI_API_KEY) };

	const hints: string[] = [];
	if (!found) {
		hints.push(
			"Install agy (https://antigravity.google) and ensure it is on PATH, or set AGY_BIN to the full binary path.",
		);
	} else {
		if (!settings.exists) {
			hints.push(
				"No CLI settings found. Run `agy` interactively once to authenticate (credentials go to the OS keyring), " +
					'or configure headless auth with modelProvider "gemini" + GEMINI_API_KEY in ' +
					`${settings.path}.`,
			);
		} else if (settings.parseError) {
			hints.push(`Settings file at ${settings.path} is not valid JSON: fix or remove it (${settings.parseError}).`);
		}
		if (settings.modelProvider === "gemini" && !env.geminiApiKeySet) {
			hints.push(`modelProvider is "gemini" but GEMINI_API_KEY is not set: headless runs will fail auth.`);
		}
	}
	if (found && !hints.length) {
		hints.push("Setup looks good: try a small agy_run task.");
	}

	return {
		binary: {
			requested,
			found,
			...(resolvedPath ? { resolvedPath } : {}),
			...(version ? { version } : {}),
			...(error ? { error } : {}),
		},
		settings,
		env,
		hints,
	};
}

/** Compact human-readable rendering of a doctor report. */
export function formatDoctorReport(r: AgyDoctorReport): string {
	const lines: string[] = [];
	lines.push(
		r.binary.found
			? `[ok] agy binary: ${r.binary.version ?? "?"}`
			: `[fail] agy binary: ${r.binary.error ?? "not found"}`,
	);
	if (r.binary.resolvedPath) {
		lines.push(`     path: ${r.binary.resolvedPath}`);
	}
	lines.push(`     AGY_BIN: ${r.binary.requested === "agy" ? "(not set, using PATH)" : r.binary.requested}`);
	lines.push(
		r.settings.exists
			? `[ok] settings: ${r.settings.path}` +
					(r.settings.parseError
						? " (INVALID JSON)"
						: ` (modelProvider: ${r.settings.modelProvider ?? "default"}, permissions.allow: ${r.settings.permissionsAllow})`)
			: `[warn] settings: not found at ${r.settings.path}`,
	);
	lines.push(`     GEMINI_API_KEY: ${r.env.geminiApiKeySet ? "set" : "not set"}`);
	for (const h of r.hints) {
		lines.push(`hint: ${h}`);
	}
	return lines.join("\n");
}
