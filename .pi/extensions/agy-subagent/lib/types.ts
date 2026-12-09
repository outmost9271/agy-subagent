/**
 * Types for the Antigravity CLI (`agy`) headless stream-json protocol.
 *
 * Reference: https://antigravity.google/docs/cli/headless/
 */

import type { TraceSnapshot } from "./trace.js";
import type { WorkspaceChanges } from "./workspace.js";

export interface AgyUsage {
	input_tokens: number;
	output_tokens: number;
	thinking_tokens: number;
	cache_read_tokens: number;
	total_tokens: number;
}

/**
 * Terminal status of a headless run. Known values are enumerated for
 * autocomplete/narrowing; unknown future values are still accepted (the CLI
 * may add statuses between versions). Centralize narrowing on
 * `isSuccessfulStatus`, never on raw string comparison.
 */
export type AgyStatus = "SUCCESS" | "ERROR" | "TIMEOUT" | "CANCELLED" | (string & Record<never, never>);

export function isSuccessfulStatus(status: AgyStatus): boolean {
	return status === "SUCCESS";
}

export interface AgyResult {
	conversation_id: string;
	status: AgyStatus;
	response: string;
	error?: string;
	duration_seconds: number;
	num_turns: number;
	structured_output?: unknown;
	json_schema?: unknown;
	usage: AgyUsage;
}

export interface AgyInit {
	cwd: string;
	tools: string[];
	permission_mode: string;
	model?: string;
	agent?: string;
	json_schema?: unknown;
}

export interface AgyToolInfo {
	name: string;
	parameters: Record<string, unknown>;
	output?: string;
	error?: { type: string; message: string };
}

export interface AgyStepUpdate {
	conversation_id: string;
	step_index: number;
	state: "ACTIVE" | "DONE" | "ERROR" | (string & Record<never, never>);
	step_type: string;
	tool_name?: string;
	text_delta?: string;
	duration_seconds?: number;
	usage?: AgyUsage;
	tool_info?: AgyToolInfo;
	subagent_info?: {
		subagents: Array<{ type_name: string; role: string; conversation_id: string; log_uri?: string }>;
	};
}

export type AgyEvent =
	| { event: "init"; conversation_id: string; init: AgyInit }
	| { event: "step_update"; step_update: AgyStepUpdate }
	| { event: "result"; result: AgyResult };

/** Snapshot of live run progress, persisted in tool result details. */
export interface AgyRunProgress {
	stepsDone: number;
	tokensIn: number;
	tokensOut: number;
}

/** Set when the run resumed a previous conversation via continueLast. */
export interface ResumedConversation {
	conversationId: string;
	numTurns: number;
}

/** Details persisted for agy_run tool results (survives session branching). */
export interface AgyRunDetails {
	conversationId: string;
	status: AgyStatus;
	/** Full agent response (without the appended footer line). */
	response: string;
	/** Resolved absolute working directory of the run (used by conversation memory). */
	cwd: string;
	durationSeconds: number;
	numTurns: number;
	progress: AgyRunProgress;
	trace?: TraceSnapshot;
	softDeniedNotices: string[];
	stderrTail: string[];
	resolvedModel: string;
	permissionMode?: string;
	effort?: "low" | "medium" | "high";
	agent?: string;
	structuredOutput?: unknown;
	resumedFrom?: ResumedConversation;
	/** True when cwd is inside a git work tree. */
	gitRepo: boolean;
	/** Present when the git diffstat succeeded (Fase 7c). */
	workspaceChanges?: WorkspaceChanges;
	/** True when the model-facing response was tail-truncated (full text on disk). */
	responseTruncated?: boolean;
	/** Path of the file with the full response (set when truncated). */
	fullOutputPath?: string;
}
