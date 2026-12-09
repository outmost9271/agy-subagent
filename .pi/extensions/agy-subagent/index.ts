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
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { resolve } from "node:path";
import {
	ANTIGRAVITY_CONFIG_REL,
	DEFAULT_TIMEOUT_MIN,
	HARD_MAX_TIMEOUT_MIN,
	loadConfig,
	resolveRunOptions,
	skipPermissionsBlocked,
} from "./lib/config.js";
import { agyBinary, runAgyCommand, runAgyStream } from "./lib/process.js";
import { diagnoseNoResult, formatBinaryNotFound, validateJsonSchema, validatePrompt } from "./lib/diagnostics.js";
import { formatDoctorReport, runDoctor } from "./lib/doctor.js";
import { CwdLock } from "./lib/parallelism.js";
import { shapeResponse, type OutputMode } from "./lib/output.js";
import { formatWorkspaceNotice, snapshotWorkspace, type WorkspaceSnapshot } from "./lib/workspace.js";
import { formatRunHeader, formatRunSummary, RunProgressReporter, truncateOneline } from "./lib/render.js";
import { displayText, formatTrace, RunTrace, type TraceSnapshot } from "./lib/trace.js";
import { isSuccessfulStatus, type AgyRunDetails } from "./lib/types.js";
import { resolveCwd, toPiUsage } from "./lib/utils.js";
import {
	formatConversationList,
	latestForCwd,
	type ConversationRecord,
	recordConversation,
	recordsFromBranch,
} from "./lib/conversations.js";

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
	agent: Type.Optional(Type.String({ description: "Custom Antigravity agent name for this run (see agy_agents)." })),
	conversationId: Type.Optional(
		Type.String({ description: "Resume a previous agy conversation by ID (from a previous run's details)." }),
	),
	continueLast: Type.Optional(
		Type.Boolean({
			description:
				"Resume the most recent agy conversation recorded in this session for the same cwd. Fails explicitly when none exists; an explicit conversationId takes precedence.",
		}),
	),
	jsonSchema: Type.Optional(
		Type.String({
			description:
				"JSON schema (string) to enforce a structured answer. The parsed object is returned in details.structuredOutput.",
		}),
	),
	outputMode: Type.Optional(
		StringEnum(["full", "tail"], {
			description:
				'How to shape the response returned to the model. "full" (default) returns it verbatim; "tail" keeps only the last 50KB/2000 lines when exceeded (thresholds configurable via .pi/antigravity.json limits.*) and saves the full text to a file whose path is returned in the result. structured_output is never truncated.',
		}),
	),
	timeoutMinutes: Type.Optional(
		Type.Number({
			description: `Wall-clock limit in minutes (default ${DEFAULT_TIMEOUT_MIN}, max ${HARD_MAX_TIMEOUT_MIN}). The agy process is killed when exceeded.`,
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

export default function antigravityExtension(pi: ExtensionAPI) {
	// Serializes agy runs on the same cwd (agy mutates the shared workspace).
	const cwdLock = new CwdLock();
	// Conversation memory: rebuilt from the session branch on (re)start, extended
	// after every successful run. Branch order is chronological, so the last
	// record per cwd is the most recent conversation for that directory.
	let conversationRecords: ConversationRecord[] = [];

	pi.on("session_start", async (_event, ctx) => {
		conversationRecords = recordsFromBranch(ctx.sessionManager.getBranch());
	});
	pi.registerTool({
		name: "agy_run",
		label: "Antigravity Run",
		description:
			"Delegate a self-contained coding task to the Antigravity CLI agent (Google `agy`) as an external sub-agent. " +
			"The agent runs headless in the given working directory: it can plan, read and edit files, and run commands autonomously, then returns its final response. " +
			"Use for bounded, well-specified subtasks (implement a module, fix a failing test, run research over the codebase). " +
			"Note: the sub-agent shares the workspace and may modify files; concurrent runs on the same cwd are serialized " +
			"(fail fast by default, configurable via .pi/antigravity.json parallelism.sameCwd).",
		promptSnippet: "Delegate a self-contained coding task to the Antigravity CLI (agy) sub-agent",
		promptGuidelines: [
			"Use agy_run to delegate a bounded, self-contained coding subtask to the Antigravity CLI agent; write the prompt with all needed context and the expected deliverable.",
			"Use agy_models before pinning model in agy_run; do not guess model slugs.",
			"agy_run tasks mutate the shared workspace: concurrent runs on the same cwd are serialized (fail fast by default; .pi/antigravity.json parallelism.sameCwd can queue them instead).",
		],
		parameters: AGY_RUN_PARAMS,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			// Project config (optional .pi/antigravity.json): precedence is explicit
			// tool parameters > project config > built-in defaults.
			const cfgLoaded = await loadConfig(resolve(ctx.cwd, ANTIGRAVITY_CONFIG_REL));
			const cfg = cfgLoaded.config;
			if (cfgLoaded.warning) {
				onUpdate?.({ content: [{ type: "text", text: `[agy] config warning: ${cfgLoaded.warning}` }], details: {} });
			}

			// Validate inputs before touching the process layer.
			validatePrompt(params.prompt, cfg.security.maxPromptChars);
			if (params.jsonSchema !== undefined) {
				const check = validateJsonSchema(params.jsonSchema);
				if (!check.ok) {
					throw new Error(`agy_run: invalid jsonSchema parameter — ${check.error}.`);
				}
			}
			const skipBlock = skipPermissionsBlocked(params.skipPermissions, cfg);
			if (skipBlock) {
				throw new Error(skipBlock);
			}

			const opts = resolveRunOptions(params, cfg);
			const timeoutMin = opts.timeoutMinutes;
			const cwd = resolveCwd(params.cwd, ctx.cwd);

			const args: string[] = [
				"-p",
				params.prompt,
				"--output-format",
				"stream-json",
				"--disable-slash-commands",
				"--print-timeout",
				`${timeoutMin}m`,
			];

			// continueLast: resolve the most recent conversation recorded in this
			// session for the same cwd (reliable across branches/forks). An explicit
			// conversationId always wins. We deliberately do NOT use agy's own
			// `--continue`, which blindly resumes the CLI's last conversation
			// regardless of working directory.
			let resumedFrom: AgyRunDetails["resumedFrom"];
			if (params.conversationId) {
				args.push("--conversation", params.conversationId);
			} else if (params.continueLast) {
				const rec = latestForCwd(conversationRecords, cwd);
				if (!rec) {
					throw new Error(
						`agy_run: continueLast is true but no previous conversation was recorded for cwd ${cwd} in this session. ` +
							`Run agy_run without continueLast first (or pass an explicit conversationId).`,
					);
				}
				args.push("--conversation", rec.conversationId);
				resumedFrom = { conversationId: rec.conversationId, numTurns: rec.numTurns };
			}

			if (opts.model) {
				args.push("--model", opts.model);
			}
			if (opts.effort) {
				args.push("--effort", opts.effort);
			}
			if (opts.mode) {
				args.push("--mode", opts.mode);
			}
			if (opts.agent) {
				args.push("--agent", opts.agent);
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

			// Serialize concurrent runs on the same cwd (agy mutates the shared
			// workspace): fail fast (default) or queue, per project config.
			const releaseLock = await cwdLock.acquire(cwd, cfg.parallelism.sameCwd, signal);

			const trace = new RunTrace({ showToolOutput: cfg.streaming.showToolOutput });
			// Live progress: DONE steps always emit, ACTIVE/delta steps are throttled,
			// and a heartbeat guarantees feedback even when agy is silent inside a
			// long single step (e.g. one huge agent_response).
			const reporter = new RunProgressReporter({
				emit: (text) => {
					onUpdate?.({ content: [{ type: "text", text }], details: { trace: trace.snapshot() } });
				},
				throttleMs: cfg.streaming.stepThrottleMs,
				heartbeatMs: cfg.streaming.heartbeatMs,
				showToolOutput: cfg.streaming.showToolOutput,
			});
			reporter.startHeartbeat();

			let outcome: Awaited<ReturnType<typeof runAgyStream>>;
			let workspace: WorkspaceSnapshot | undefined;
			try {
				outcome = await runAgyStream({
					args,
					cwd,
					timeoutMs: timeoutMin * 60_000 + 15_000,
					signal,
					onEvent: (event) => {
						trace.add(event);
						reporter.onEvent(event);
					},
				});
				// Diffstat while still holding the per-cwd lock (read-only git;
				// silent fallback when cwd is not a git work tree).
				if (outcome.result) {
					workspace = await snapshotWorkspace(cwd);
				}
			} finally {
				reporter.stopHeartbeat();
				trace.close();
				releaseLock();
			}

			const fail = (message: string) => ({
				content: [{ type: "text" as const, text: message }],
				details: { trace: trace.snapshot(), failure: true as const },
				isError: true as const,
			});
			if (outcome.aborted) {
				return fail("agy run aborted.");
			}
			if (outcome.spawnError?.code === "ENOENT") {
				return fail(formatBinaryNotFound(agyBinary()));
			}
			if (outcome.timedOut) {
				return fail(
					`agy run timed out after ${timeoutMin}m. Partial diagnostics:\n${outcome.stderrTail.join("\n").slice(-1000)}`,
				);
			}

			const result = outcome.result;
			if (!result) {
				const tail = outcome.stderrTail.join("\n").slice(-1500);
				return fail(
					`agy exited (code ${outcome.exitCode}) without producing a result. ${diagnoseNoResult(outcome.exitCode, outcome.stderrTail)}` +
						(tail ? `\nDiagnostics:\n${tail}` : ""),
				);
			}
			if (!isSuccessfulStatus(result.status)) {
				return fail(
					`agy run failed (status: ${result.status}, exit code ${outcome.exitCode}).` +
						(result.error ? `\nError: ${result.error}` : "") +
						(outcome.stderrTail.length ? `\nDiagnostics tail:\n${outcome.stderrTail.join("\n").slice(-800)}` : ""),
				);
			}

			// Output policy: "full" (default) passes the response through verbatim;
			// "tail" truncates to the configured thresholds and saves the full text.
			const shaped = await shapeResponse(result.response.trim(), {
				mode: (params.outputMode ?? "full") as OutputMode,
				limits: { maxBytes: cfg.limits.maxOutputBytes, maxLines: cfg.limits.maxOutputLines },
			});
			let text = shaped.text || "(agy returned an empty response)";
			if (shaped.truncated && shaped.notice) {
				text += `\n${shaped.notice}`;
			}
			if (result.structured_output !== undefined) {
				text += `\n\nstructured_output:\n${JSON.stringify(result.structured_output, null, 2)}`;
			}
			const softDenied = outcome.stderrTail.filter((l) => /permission|soft.den/i.test(l)).slice(-5);
			// `details` is not visible to the model: surface the conversation id in the
			// content as well so the model can chain multi-turn runs via `conversationId`.
			text += `\n\n[agy] conversationId: ${result.conversation_id} · status: ${result.status} · ${result.num_turns} turn(s) · ${result.duration_seconds.toFixed(1)}s`;
			if (resumedFrom) {
				text += `\n[agy] resumed conversation ${resumedFrom.conversationId} (${resumedFrom.numTurns} prior turn(s) in this session)`;
			}
			const wsNotice = workspace ? formatWorkspaceNotice(workspace) : undefined;
			if (wsNotice) {
				text += `\n${wsNotice}`;
			}
			if (softDenied.length) {
				text += `\n[agy] permission notices (actions soft-denied, grant via agy permissions or skipPermissions):\n${softDenied.join("\n")}`;
			}

			const details: AgyRunDetails = {
				conversationId: result.conversation_id,
				status: result.status,
				response: result.response.trim(),
				cwd,
				durationSeconds: result.duration_seconds,
				numTurns: result.num_turns,
				progress: reporter.snapshot(),
				trace: trace.snapshot(),
				softDeniedNotices: softDenied,
				stderrTail: outcome.stderrTail.slice(-10),
				resolvedModel: outcome.init?.model ?? params.model ?? "(default)",
				...(outcome.init?.permission_mode !== undefined ? { permissionMode: outcome.init.permission_mode } : {}),
				...(params.effort !== undefined ? { effort: params.effort as "low" | "medium" | "high" } : {}),
				...((outcome.init?.agent ?? params.agent) !== undefined ? { agent: outcome.init?.agent ?? params.agent } : {}),
				...(result.structured_output !== undefined ? { structuredOutput: result.structured_output } : {}),
				...(resumedFrom !== undefined ? { resumedFrom } : {}),
				...(shaped.truncated ? { responseTruncated: true } : {}),
				...(shaped.fullOutputPath !== undefined ? { fullOutputPath: shaped.fullOutputPath } : {}),
				gitRepo: workspace?.gitRepo ?? false,
				...(workspace?.changes !== undefined ? { workspaceChanges: workspace.changes } : {}),
			};

			// Extend the conversation memory (session_start rebuilds it from these
			// details when the session is restored or forked).
			recordConversation(conversationRecords, {
				conversationId: details.conversationId,
				cwd,
				model: details.resolvedModel,
				status: details.status,
				numTurns: details.numTurns,
			});

			return {
				content: [{ type: "text", text }],
				details,
				usage: toPiUsage(result.usage),
			};
		},

		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			let content = theme.fg("toolTitle", theme.bold("agy_run "));
			content += theme.fg(
				"dim",
				formatRunHeader({
					prompt: args.prompt,
					cwd: args.cwd,
					model: args.model,
					effort: args.effort,
					mode: args.mode,
					agent: args.agent,
				}),
			);
			if (context.expanded && typeof args.prompt === "string") {
				content += `\n${theme.fg("dim", "Task:")}\n${displayText(args.prompt)}`;
			}
			text.setText(content);
			return text;
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const d = result.details as AgyRunDetails | undefined;
			const trace = expanded ? formatTrace((result.details as { trace?: TraceSnapshot } | undefined)?.trace) : "";

			if (isPartial) {
				const last = [...result.content].reverse().find((c) => c.type === "text");
				const status = last ? truncateOneline(displayText(last.text), 160) : "running…";
				text.setText(theme.fg("muted", status) + (trace ? `\n${theme.fg("toolOutput", trace)}` : ""));
				return text;
			}

			if (context.isError || !d?.progress) {
				const first = result.content.find((c) => c.type === "text");
				const error = displayText(first?.text ?? "agy_run failed");
				const message = expanded ? error : truncateOneline(error, 200);
				text.setText(theme.fg("error", `✗ ${message}`) + (trace ? `\n${theme.fg("toolOutput", trace)}` : ""));
				return text;
			}

			const ok = isSuccessfulStatus(d.status);
			const head = `${ok ? "✓" : "✗"} ${formatRunSummary({
				status: d.status,
				conversationId: d.conversationId,
				numTurns: d.numTurns,
				durationSeconds: d.durationSeconds,
				tokensIn: d.progress.tokensIn,
				tokensOut: d.progress.tokensOut,
			})}`;
			const lines: string[] = [theme.fg(ok ? "success" : "error", head)];

			// Workspace diffstat (when cwd is a git repo and files changed).
			const ws = d.workspaceChanges;
			if (ws && ws.changed > 0) {
				let wsLine = theme.fg(
					"accent",
					`↯ workspace: ${ws.changed} file(s) changed, +${ws.insertions} -${ws.deletions}`,
				);
				if (!expanded && ws.files.length) {
					wsLine += theme.fg("dim", ` (${truncateOneline(ws.files.join(", "), 80)})`);
				}
				lines.push(wsLine);
				if (expanded) {
					for (const f of ws.files.slice(0, 10)) {
						lines.push(theme.fg("dim", `  ${f}`));
					}
					if (ws.files.length > 10) {
						lines.push(theme.fg("dim", `  … +${ws.files.length - 10} more`));
					}
				}
			}

			if (trace) lines.push("", theme.fg("toolOutput", trace));
			const response = d.response;
			if (response) {
				lines.push("");
				if (expanded) {
					lines.push(theme.fg("toolOutput", response));
				} else {
					lines.push(theme.fg("dim", truncateOneline(response, 160)));
				}
			}
			if (expanded && d.softDeniedNotices.length) {
				lines.push("");
				for (const n of d.softDeniedNotices) {
					lines.push(theme.fg("warning", `⚠ ${truncateOneline(n, 160)}`));
				}
			}
			if (expanded && d.fullOutputPath) {
				lines.push("");
				lines.push(theme.fg("dim", `full output: ${d.fullOutputPath}`));
			}
			if (expanded && d.stderrTail.length) {
				lines.push("");
				for (const l of d.stderrTail) {
					lines.push(theme.fg("dim", l));
				}
			}
			text.setText(lines.join("\n"));
			return text;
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

	pi.registerTool({
		name: "agy_doctor",
		label: "Antigravity Doctor",
		description:
			"Diagnose the local Antigravity CLI (agy) setup: binary presence and version, CLI settings file, auth-related " +
			"environment, and actionable hints. Run this when agy_run fails, before the first run in a new environment, " +
			"or after upgrading the CLI. Never throws: it reports problems instead.",
		promptSnippet: "Diagnose the local Antigravity CLI (agy) setup and auth",
		promptGuidelines: [
			"Use agy_doctor when agy_run fails with a missing binary, auth or diagnostics error, before fixing blind.",
		],
		parameters: AGY_LIST_PARAMS,
		async execute() {
			const report = await runDoctor();
			return { content: [{ type: "text", text: formatDoctorReport(report) }], details: report };
		},
	});

	pi.registerTool({
		name: "agy_history",
		label: "Antigravity History",
		description:
			"List agy conversations recorded in this pi session (most recent first, grouped per working directory). " +
			"Use a listed conversationId with agy_run to continue that conversation.",
		promptSnippet: "List agy conversations recorded in this session",
		promptGuidelines: ["Use agy_history to find an existing conversationId before resuming work with agy_run."],
		parameters: AGY_LIST_PARAMS,
		async execute() {
			return {
				content: [{ type: "text", text: formatConversationList(conversationRecords) }],
				details: { conversations: [...conversationRecords] },
			};
		},
	});
}
