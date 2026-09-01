/**
 * Pure error-diagnosis helpers: build actionable messages for the ways an
 * `agy` run can fail (missing binary, auth problems, no result). No I/O, so
 * they are unit-testable.
 */

export const AUTH_KEYWORDS = ["auth", "login", "oauth", "credential", "token", "unauthoriz", "api key"] as const;

/** Message for spawn ENOENT: the binary was not found at all. */
export function formatBinaryNotFound(requested: string): string {
	return (
		`Antigravity CLI binary not found (tried: "${requested}"). ` +
		`Fix: install agy and make sure it is on PATH, or set the AGY_BIN environment variable to the full binary path ` +
		`(on Windows the default install location is %LOCALAPPDATA%\\agy\\bin). ` +
		`Tip: run the agy_doctor tool for a full diagnosis.`
	);
}

/**
 * Diagnosis for "the process exited without producing a result".
 * Returns the message body (without the generic exit-code prefix).
 */
export function diagnoseNoResult(exitCode: number | null, stderrTail: string[]): string {
	const tail = stderrTail.join("\n").toLowerCase();
	if (AUTH_KEYWORDS.some((k) => tail.includes(k))) {
		return (
			"stderr mentions authentication: run `agy` interactively once to authenticate " +
			"(Windows credentials are stored in the keyring), or configure headless auth with " +
			'modelProvider "gemini" + GEMINI_API_KEY in ~/.gemini/antigravity-cli/settings.json. ' +
			"Tip: run the agy_doctor tool for a structured diagnosis."
		);
	}
	if (!stderrTail.some((l) => l.trim())) {
		return "No diagnostics were captured. Is `agy` installed and authenticated? Tip: run the agy_doctor tool.";
	}
	return "Check the stderr diagnostics above; run the agy_doctor tool for a structured diagnosis.";
}

/** Prompt limits (configurability arrives with project config in Phase 4). */
export const MAX_PROMPT_CHARS = 100_000;

/** Reject empty/whitespace-only or oversized prompts before spawning agy. */
export function validatePrompt(prompt: string, maxChars: number = MAX_PROMPT_CHARS): void {
	if (!prompt.trim()) {
		throw new Error("agy_run: `prompt` is empty. Provide a self-contained task description.");
	}
	if (prompt.length > maxChars) {
		throw new Error(`agy_run: \`prompt\` is too long (${prompt.length} chars, max ${maxChars}).`);
	}
}

export type SchemaCheck = { ok: true; parsed: unknown } | { ok: false; error: string };

/**
 * Validate the `jsonSchema` tool parameter (a JSON schema passed as a string)
 * before spawning agy, so malformed schemas fail immediately instead of
 * surfacing as an opaque agy runtime error.
 */
export function validateJsonSchema(raw: string): SchemaCheck {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as unknown;
	} catch (e) {
		return { ok: false, error: `not valid JSON: ${(e as Error).message}` };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { ok: false, error: 'must be a JSON object (e.g. {"type": "object", ...})' };
	}
	const type = (parsed as { type?: unknown }).type;
	if (type !== undefined && type !== "object") {
		return { ok: false, error: `"type" must be "object" for a structured output schema (got "${String(type)}")` };
	}
	return { ok: true, parsed };
}
