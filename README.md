# pi-agy-subagent-live

A fork of [AChiabodo/pi-agy-subagent](https://github.com/AChiabodo/pi-agy-subagent) focused on inspecting live runs in Pi.

[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

Delegate coding tasks to the **Google Antigravity CLI (`agy`)** as an external sub-agent for
[pi](https://pi.dev) — the coding agent. Unofficial, independent project; not affiliated with Google.

`agy` runs headless in a working directory: it plans, reads and edits files and runs commands
autonomously, streaming progress back into pi's TUI, then returns a structured final result.

## Install

```bash
# If you already use the original release, remove it to avoid duplicate tool names.
pi remove npm:pi-agy-subagent@0.3.0
pi install git:github.com/outmost9271/pi-agy-subagent-live@v0.4.0
```

Requirements: `agy` on PATH (or `AGY_BIN` env var) and an authenticated session
(run `agy` interactively once, or configure headless auth with `GEMINI_API_KEY`).

## Inspect a live run

- Collapsed: `agy_run` shows a task preview and the latest progress line.
- Expanded (Pi's tool-expand shortcut, `Ctrl+O` by default): shows the full task as sent by Pi,
  followed by recent operations, including reported tool parameters, output and errors.
  The same view stays available when the run completes or reports an execution error.
- The inline trace keeps up to 80 lines and 12,000 characters. The expanded view links to a local
  `events.jsonl` file with the parsed `agy` stdout events, up to 64 MiB per run. The log is not a record
  of anything the CLI did not emit (including stderr and any output already clipped by the CLI).
- The log is created in a private temporary directory with a user-only file on POSIX. Tool arguments
  and outputs may contain sensitive workspace data. Pi session details also retain the bounded inline
  operation trace and log path. Delete the temporary log when no longer needed, and set
  `streaming.showToolOutput: false` in `.pi/antigravity.json` to skip both the trace and the local log.

## Tools

| Tool                        | Purpose                                                                                                                             |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `agy_run`                   | Delegate a self-contained coding task; live progress, workspace diffstat, conversation chaining (`conversationId` / `continueLast`) |
| `agy_doctor`                | Diagnose local setup: binary/version, CLI settings, auth hints (never throws)                                                       |
| `agy_models` / `agy_agents` | List model slugs / custom agents                                                                                                    |
| `agy_history`               | List conversations recorded in the current pi session                                                                               |

## Highlights

- **Live progress**: DONE steps always surfaced (tool calls + output preview), ACTIVE steps and
  response streaming throttled, heartbeat guarantees feedback during long silent steps.
- **Workspace diffstat**: `workspace: 3 file(s) changed, +42 -7 (…)` in every result (read-only git,
  silent fallback outside repos) — trust but verify, no extra commands.
- **Conversation memory**: every run records `conversationId + cwd`; `continueLast` resumes the most
  recent conversation for the same working directory (reliable across branch/fork).
- **Per-cwd locking**: concurrent runs on the same workspace are serialized (fail-fast by default,
  queue mode configurable) — no file clobbering.
- **Output policy**: `outputMode: "tail"` keeps the model-facing response within pi's truncation
  limits (50 KiB / 2000 lines) and saves the full text to a file; `structured_output` never truncated.
- **Project config**: `.pi/antigravity.json` for defaults (model/effort/timeout), security guardrails
  (double opt-in for `skipPermissions`, hard timeout cap) and streaming tuning.
- **Diagnostics**: `agy_doctor` reports binary/version/settings/auth with actionable hints.

## Documentation

Full documentation (in Italian): [`.pi/extensions/agy-subagent/README.md`](./.pi/extensions/agy-subagent/README.md) —
tool parameters, configuration reference, troubleshooting, development setup.

## Development

```bash
npm install
npm run check   # typecheck + lint + tests
AGY_SMOKE=1 npx vitest run test/smoke.agy.test.ts   # end-to-end with the real CLI (spends tokens)
```

## License

[MIT](./LICENSE)
