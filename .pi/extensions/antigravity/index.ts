/**
 * Antigravity CLI extension for pi.
 *
 * Registers tools that delegate self-contained coding tasks to the Google
 * Antigravity CLI (`agy`) as an external sub-agent, running in headless
 * (print) mode with the NDJSON stream protocol.
 *
 * Project-local extension: loaded automatically from `.pi/extensions/`
 * once this project is trusted in pi. No global pi settings are modified.
 *
 * Requirements:
 *   - `agy` on PATH (or AGY_BIN env var pointing to the binary)
 *   - An authenticated `agy` session (run `agy` interactively once), or
 *     `modelProvider: "gemini"` + GEMINI_API_KEY for headless auth.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { isAbsolute, resolve } from "node:path";
import { runAgyCommand, runAgyStream } from "./lib/process.js";
import type { AgyEvent, AgyUsage } from "./lib/types.js";

const DEFAULT_TIMEOUT_MIN = 10;
const MAX_TIMEOUT_MIN = 120;

const AGY_RUN_PARAMS = Type.Object({
	prompt: Type.String({
		description:
			"Self-contained task for the Antigravity agent. Include all context needed to complete the task: goal, relevant paths, constraints, and what output to produce. The agent can read/edit files and run commands in the working directory.",
	}),
	cwd: Type.Optional(
		Type.String({
			description:
				"Working directory for the agy run (absolute, or relative to the current session directory). Defaults to the current session directory.",
		}),
	),
	model: Type.Optional(
		Type.String({ description: "Model slug to pin for this run (see agy_models). Example: gemini-3.7-flash-high" }),
	),
	effort: Type.Optional(StringEnum(["low", "medium", "high"], { description: "Reasoning effort for this run." })),
	mode: Type.Optional(
		StringEnum(["accept-edits", "plan"], {
			description: "Agent execution mode. 'plan' restricts the agent to planning without edits.",
		}),
	),
	agent: Type.Optional(
		Type.String({ description: "Custom Antigravity agent name for this run (see agy_agents)." }),
	),
	conversationId: Type.Optional(
		Type.String({ description: "Resume a previous agy conversation by ID (from a previous run's details)." }),
	),
	continueLast: Type.Optional(
		Type.Boolean({ description: "Resume the most recent agy conversation instead of starting fresh." }),
	),
	jsonSchema: Type.Optional(
		Type.String({
			description:
				"JSON schema (string) to enforce a structured answer. The parsed object is returned in details.structuredOutput.",
		}),
	),
	timeoutMinutes: Type.Optional(
		Type.Number({
			description: `Wall-clock limit in minutes (default ${DEFAULT_TIMEOUT_MIN}, max ${MAX_TIMEOUT_MIN}). The agy process is killed when exceeded.`,
		}),
	),
	skipPermissions: Type.Optional(
		Type.Boolean({
			description:
				"DANGEROUS. When true, auto-approves ALL agy tool calls (--dangerously-skip-permissions), including file writes and command execution. Only use when the task and workspace are fully trusted. Default false: ungranted actions are soft-denied by agy.",
		}),
	),
});

const AGY_LIST_PARAMS = Type.Object({});

function toPiUsage(u: AgyUsage | undefined): Usage {
	const input = u?.input_tokens ?? 0;
	const output = u?.output_tokens ?? 0;
	const cacheRead = u?.cache_read_tokens ?? 0;
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		reasoning: u?.thinking_tokens,
		totalTokens: u?.total_tokens ?? input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function resolveCwd(requested: string | undefined, sessionCwd: string): string {
	// Some models prefix tool paths with '@'; strip it like built-in tools do.
	let candidate = (requested ?? "").trim();
	if (candidate.startsWith("@")) {
		candidate = candidate.slice(1).trim();
	}
	if (!candidate) {
		return sessionCwd;
	}
	return isAbsolute(candidate) ? candidate : resolve(sessionCwd, candidate);
}

function describeStep(event: AgyEvent): string | undefined {
	if (event.event !== "step_update") {
		return undefined;
	}
	const s = event.step_update;
	if (s.state !== "DONE") {
		return undefined;
	}
	if (s.step_type === "tool" && s.tool_name) {
		const cmd = s.tool_info?.parameters;
		let summary = "";
		if (cmd) {
			const first =
				(cmd.CommandLine as string) ?? (cmd.command as string) ?? (cmd.path as string) ?? undefined;
			summary = typeof first === "string" ? ` ${first.slice(0, 100)}` : "";
		}
		return `[agy] step ${s.step_index} · ${s.tool_name}${summary}`;
	}
	if (s.step_type === "agent_response") {
		const out = s.usage?.output_tokens;
		return `[agy] step ${s.step_index} · response${out ? ` (${out} out tok)` : ""}`;
	}
	if (s.step_type === "checkpoint") {
		return undefined; // Not useful to surface.
	}
	if (s.step_type === "user_input") {
		return undefined;
	}
	return `[agy] step ${s.step_index} · ${s.step_type}`;
}

export default function antigravityExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "agy_run",
		label: "Antigravity Run",
		description:
			"Delegate a self-contained coding task to the Antigravity CLI agent (Google `agy`) as an external sub-agent. " +
			"The agent runs headless in the given working directory: it can plan, read and edit files, and run commands autonomously, then returns its final response. " +
			"Use for bounded, well-specified subtasks (implement a module, fix a failing test, run research over the codebase). " +
			"Note: the sub-agent shares the workspace and may modify files; avoid running multiple agy_run tasks that write to the same files in parallel.",
		promptSnippet: "Delegate a self-contained coding task to the Antigravity CLI (agy) sub-agent",
		promptGuidelines: [
			"Use agy_run to delegate a bounded, self-contained coding subtask to the Antigravity CLI agent; write the prompt with all needed context and the expected deliverable.",
			"Use agy_models before pinning model in agy_run; do not guess model slugs.",
			"Do not run multiple agy_run tasks that mutate the same files in parallel; agy shares the workspace with this session.",
		],
		parameters: AGY_RUN_PARAMS,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const cwd = resolveCwd(params.cwd, ctx.cwd);
			const timeoutMin = Math.min(Math.max(params.timeoutMinutes ?? DEFAULT_TIMEOUT_MIN, 1), MAX_TIMEOUT_MIN);

			const args: string[] = [
				"-p",
				params.prompt,
				"--output-format",
				"stream-json",
				"--disable-slash-commands",
				"--print-timeout",
				`${timeoutMin}m`,
			];
			if (params.model) {
				args.push("--model", params.model);
			}
			if (params.effort) {
				args.push("--effort", params.effort);
			}
			if (params.mode) {
				args.push("--mode", params.mode);
			}
			if (params.agent) {
				args.push("--agent", params.agent);
			}
			if (params.conversationId) {
				args.push("--conversation", params.conversationId);
			} else if (params.continueLast) {
				args.push("--continue");
			}
			if (params.jsonSchema) {
				args.push("--json-schema", params.jsonSchema);
			}
			if (params.skipPermissions) {
				args.push("--dangerously-skip-permissions");
			}

			onUpdate?.({
				content: [{ type: "text", text: `[agy] starting in ${cwd}${params.model ? ` (model: ${params.model})` : ""}` }],
				details: {},
			});

			const outcome = await runAgyStream({
				args,
				cwd,
				timeoutMs: timeoutMin * 60_000 + 15_000,
				signal,
				onEvent: (event) => {
					const line = describeStep(event);
					if (line) {
						onUpdate?.({ content: [{ type: "text", text: line }], details: {} });
					}
				},
			});

			if (outcome.aborted) {
				throw new Error("agy run aborted.");
			}
			if (outcome.timedOut) {
				throw new Error(
					`agy run timed out after ${timeoutMin}m. Partial diagnostics:\n${outcome.stderrTail.join("\n").slice(-1000)}`,
				);
			}

			const result = outcome.result;
			if (!result) {
				const tail = outcome.stderrTail.join("\n").slice(-1500);
				throw new Error(
					`agy exited (code ${outcome.exitCode}) without producing a result. ` +
						(tail ? `Diagnostics:\n${tail}` : "No diagnostics captured. Is `agy` installed and authenticated?"),
				);
			}
			if (result.status !== "SUCCESS") {
				throw new Error(
					`agy run failed (status: ${result.status}, exit code ${outcome.exitCode}).` +
						(result.error ? `\nError: ${result.error}` : "") +
						(outcome.stderrTail.length ? `\nDiagnostics tail:\n${outcome.stderrTail.join("\n").slice(-800)}` : ""),
				);
			}

			let text = result.response.trim() || "(agy returned an empty response)";
			if (result.structured_output !== undefined) {
				text += `\n\nstructured_output:\n${JSON.stringify(result.structured_output, null, 2)}`;
			}
			const softDenied = outcome.stderrTail.filter((l) => /permission|soft.den/i.test(l)).slice(-5);
			// `details` is not visible to the model: surface the conversation id in the
			// content as well so the model can chain multi-turn runs via `conversationId`.
			text += `\n\n[agy] conversationId: ${result.conversation_id} · status: ${result.status} · ${result.num_turns} turn(s) · ${result.duration_seconds.toFixed(1)}s`;
			if (softDenied.length) {
				text += `\n[agy] permission notices (actions soft-denied, grant via agy permissions or skipPermissions):\n${softDenied.join("\n")}`;
			}

			return {
				content: [{ type: "text", text }],
				details: {
					conversationId: result.conversation_id,
					status: result.status,
					durationSeconds: result.duration_seconds,
					numTurns: result.num_turns,
					structuredOutput: result.structured_output,
					permissionMode: outcome.init?.permission_mode,
					resolvedModel: outcome.init?.model ?? params.model,
					effort: params.effort,
					agent: outcome.init?.agent ?? params.agent,
					softDeniedNotices: softDenied,
					stderrTail: outcome.stderrTail.slice(-10),
				},
				usage: toPiUsage(result.usage),
			};
		},
	});

	pi.registerTool({
		name: "agy_models",
		label: "Antigravity Models",
		description: "List model slugs available to the Antigravity CLI (agy). Use before pinning model in agy_run.",
		promptSnippet: "List Antigravity CLI model slugs",
		parameters: AGY_LIST_PARAMS,
		async execute() {
			const out = await runAgyCommand(["models"]);
			return { content: [{ type: "text", text: out.trim() }], details: {} };
		},
	});

	pi.registerTool({
		name: "agy_agents",
		label: "Antigravity Agents",
		description:
			"List custom agents available to the Antigravity CLI (agy). Use before selecting agent in agy_run. Returns an empty list when no custom agents are configured.",
		promptSnippet: "List Antigravity CLI custom agents",
		parameters: AGY_LIST_PARAMS,
		async execute() {
			const out = await runAgyCommand(["agents"]);
			return { content: [{ type: "text", text: out.trim() || "(no custom agents configured)" }], details: {} };
		},
	});
}
