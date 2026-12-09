# agy-subagent

A fork of [AChiabodo/pi-agy-subagent](https://github.com/AChiabodo/pi-agy-subagent) focused on inspecting live runs in Pi.

[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

Delegate coding tasks to the **Google Antigravity CLI (`agy`)** as an external sub-agent for
[pi](https://pi.dev) — the coding agent. Unofficial, independent project; not affiliated with Google.

`agy` runs headless in a working directory: it plans, reads and edits files and runs commands
autonomously, streaming progress back into pi's TUI, then returns a structured final result.

## Install

```bash
pi install git:github.com/outmost9271/agy-subagent@v0.6.6
```

If you already have this fork installed under its former name, or have the upstream
npm package installed, run `pi list` and remove the old source with `pi remove`
before installing. Both packages register the same tool names.

Requirements: `agy` on PATH (or `AGY_BIN` env var) and an authenticated session
(run `agy` interactively once, or configure headless auth with `GEMINI_API_KEY`).

## Inspect a live run

- Collapsed: `agy_run` shows a compact one-line header and live status (current step/tool, completed and
  failed counts, tokens, elapsed time). After completion it shows the summary, workspace diffstat, and a
  one-line response preview.
- Expanded (Pi's tool-expand shortcut, `Ctrl+O` by default):
  - **Task**: displays the full original prompt (preserving newlines and stripping only terminal control
    sequences) whenever the prompt is longer or multi-line, without repeating a truncated prompt summary in
    the header.
  - **Operations**: deduplicated per-step timeline (`✓` done, `▸` running, `✗` failed) that adapts to the
    available terminal width passed to `Component.render(width)`. Narrow terminals (e.g. 80 columns) keep
    each step on a single compact line with target summary, status/duration, and failure reasons underneath;
    wider terminals (≥ 100 columns) expand target summaries and append a single-line output preview (`→ …`)
    on completed steps without dumping multi-line raw output. The timeline keeps all observed operations
    while running, while Antigravity writes its reply, and after completion or failure. After completion,
    the expanded timeline follows the reply. Scroll back in the Pi transcript to inspect earlier rows.
  - **Raw log & live status**: links to a private local `events.jsonl` file with the full parsed `agy`
    stdout events (up to 64 MiB per run) for inspecting raw parameters or untruncated tool outputs. While
    running in TUI mode, the live status bar sits below Operations and Raw log and refreshes elapsed time
    every second even during quiet steps (while headless modes retain the configured heartbeat interval).
    The log is not a record of anything the CLI did not emit (including stderr and any output already
    clipped by the CLI).
- The log is created in a private temporary directory with a user-only file (`0600`) on POSIX and is never
  uploaded. Tool arguments and outputs may contain sensitive workspace data; Pi session details also retain
  the operation timeline and log path (older session entries remain readable, but previously discarded
  rows are not reconstructed). Delete the
  temporary log when no longer needed, and set `streaming.showToolOutput: false` in `.pi/antigravity.json`
  to skip both the operation timeline and the local log.

## AGY quota in the terminal footer

Quota badges are drawn by the separate [pi-footer v0.1.0](https://github.com/outmost9271/pi-footer/tree/v0.1.0) extension. To enable the display:

```bash
pi install git:github.com/outmost9271/pi-footer@v0.1.0
```

In the Pi TUI, badges appear after `agy_run` reports a recognized Antigravity model (or a successful run records token usage and has a resolved model pin). Gemini models use `AGY-G`; recognized third-party models (`claude-*`, `gpt-*`) use `AGY-3P`. Each used pool shows the remaining 5-hour and 7-day quotas and optional reset countdowns. Pi's own selected model does not affect the badges.

The provider queries `agy usage --json` in the first recognized run's working directory using the same CLI and inherited environment. It refreshes every minute or at an observed reset, with backoff on failure. `⋯` means pending, `—` means no bucket data, `~` marks older cached data during a refresh, and `?` marks a failed refresh. Quota values stay in memory. Reloading or resuming a session restores which pools were used from its run history and queries fresh values; a new session starts with no visible pools. No quota queries run in headless modes.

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
