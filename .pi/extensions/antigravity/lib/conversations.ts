/**
 * Conversation memory for multi-turn agy runs.
 *
 * Each agy_run records its resolved cwd + conversation id in the tool result
 * `details` (the official pi state-management pattern: state lives in details
 * and is rebuilt from the session branch, so branching/forking keep working).
 *
 * Pure helpers only: the in-memory mirror and the session_start hook live in
 * index.ts.
 */

import { isAbsolute, resolve } from "node:path";
import type { AgyRunDetails } from "./types.js";

export interface ConversationRecord {
	conversationId: string;
	/** Resolved working directory of the run. */
	cwd: string;
	model: string;
	status: string;
	numTurns: number;
}

/**
 * Canonical key for a cwd: absolute path, lowercased on Windows (case
 * insensitive filesystems). Records must already store absolute cwds.
 */
export function normalizeCwdKey(cwd: string): string {
	const abs = isAbsolute(cwd) ? cwd : resolve(cwd);
	return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/**
 * Rebuild the conversation records from a session branch: scan agy_run tool
 * results in chronological order (branch order), keeping only records that
 * carry a cwd (older details versions may not have it).
 */
export function recordsFromBranch(entries: unknown[]): ConversationRecord[] {
	const records: ConversationRecord[] = [];
	for (const entry of entries) {
		const e = entry as { type?: string; message?: { role?: string; toolName?: string; details?: unknown } };
		if (e?.type !== "message" || e.message?.role !== "toolResult" || e.message.toolName !== "agy_run") {
			continue;
		}
		const d = e.message.details as Partial<AgyRunDetails> | undefined;
		if (d?.conversationId && d.cwd && isSuccessful(d.status)) {
			records.push({
				conversationId: d.conversationId,
				cwd: d.cwd,
				model: d.resolvedModel ?? "(default)",
				status: d.status ?? "SUCCESS",
				numTurns: d.numTurns ?? 0,
			});
		}
	}
	return records;
}

function isSuccessful(status: string | undefined): boolean {
	return typeof status === "string" && status.length > 0;
}

/** Most recent record for the given cwd (branch order = chronological). */
export function latestForCwd(records: ConversationRecord[], cwd: string): ConversationRecord | undefined {
	const key = normalizeCwdKey(cwd);
	for (let i = records.length - 1; i >= 0; i--) {
		if (normalizeCwdKey(records[i]?.cwd ?? "") === key) {
			return records[i];
		}
	}
	return undefined;
}

/** Register a completed run (in-memory mirror, latest last). */
export function recordConversation(records: ConversationRecord[], record: ConversationRecord): void {
	records.push(record);
}

/** Plain-text listing for the agy_history tool (most recent first). */
export function formatConversationList(records: ConversationRecord[]): string {
	if (!records.length) {
		return "(no agy conversations recorded in this session)";
	}
	const lines: string[] = [];
	for (let i = records.length - 1; i >= 0; i--) {
		const r = records[i] as ConversationRecord;
		lines.push(`${r.cwd} · conv ${r.conversationId} · ${r.status} · ${r.numTurns} turn(s) · model ${r.model}`);
	}
	return lines.join("\n");
}
