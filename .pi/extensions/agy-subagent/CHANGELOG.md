# Changelog

Tutte le modifiche notevoli dell'estensione `agy-subagent` sono documentate qui.
Formato basato su [Keep a Changelog](https://keepachangelog.com/), versionamento semantico.

## [0.6.6] — Restore AGY quota badges on reload

- Rebuild the active quota pools from this Pi session's prior runs. Fetch fresh quota after reload; persist only which pools were used, never account quota values.

## [0.6.5] — Weekly quota badges first

- Show the weekly badge before the five-hour badge within each AGY quota pool, with G still before 3P.

## [0.6.4] — AGY quota provider

- Publish per-session AGY quota badges to the shared `pi-footer` renderer in TUI mode.

## [0.6.3] — Rename the package to agy-subagent

- Rename the repository and Pi package to `agy-subagent`. Existing tool names and settings stay the same.
- Use `extensions/index.ts` so Pi's compact startup list shows only the repository name.

## [0.6.1] — Keep the operation history visible

- Keep all reported operations in expanded live, completed, and failed runs instead of replacing early steps with a rolling window.
- Keep the timeline visible during reply generation and place it below the reply after completion.

## [0.6.0] — Full tasks and responsive operations

- Show the complete task in the expanded view without duplicating its preview.
- Move the live status below the operations and refresh elapsed time every second in the TUI.
- Size operation summaries to the available terminal width and show an output preview when space permits.

## [0.5.0] — Compact live operations

- Merge running and finished events into one row per operation, with a short target and visible failures.
- Show the latest operations during a run without repeating successful output; retain the private raw event log for details.
- Keep old session results readable and keep expanded operation summaries after completion.

## [0.4.0] — Inspect live runs

- Expand `agy_run` during execution to see the full task and a bounded live tool trace.
- Keep the trace after success or execution failure, and save streamed events to a private local log.
- Respect `streaming.showToolOutput: false` by skipping trace and event capture.

## [0.3.0] — Fase 7: feedback dal primo utilizzo

### Packaging

- Rinominato ufficialmente in **pi-agy-subagent**: cartella estensione
  `.pi/extensions/antigravity/` → `.pi/extensions/agy-subagent/`, manifest `pi` in
  `package.json` (estensione, keyword per la galleria), peerDependencies su runtime pi,
  LICENSE MIT, root README (EN) per GitHub/npm.

### Added

- **Heartbeat live** (Fase 7a): riga di progresso garantita ogni `streaming.heartbeatMs`
  (default 10s) anche quando agy è silenzioso dentro uno step lungo — niente più "buca nera"
  su run di minuti.
- **Streaming `text_delta`** (Fase 7a): contatore caratteri generati nel progresso live
  (`RunProgress.charsGenerated`); refactor in `RunProgressReporter` testabile a clock simulato.
- **Diffstat del workspace** (Fase 7c): a run completata, `[agy] workspace: N file(s) changed,
+I -D (files…)` + `details.workspaceChanges` (solo lettura, fallback silenzioso su non-git).

### Changed

- **Output policy** (Fase 7b): nuovo parametro `outputMode` (`"full"` default verbatim,
  `"tail"` tronca sopra soglie); nuovo config `limits.maxOutputBytes`/`maxOutputLines`
  (default 50 KiB / 2000 righe, allineati a pi); testo integrale salvato su file in
  `%TEMP%\antigravity-runs\` con path nel risultato (`details.fullOutputPath`);
  `structured_output` mai troncato.

## [0.2.0] — Fasi 0–5 del piano di miglioramento

### Added

- **Fase 0 — Infrastruttura**: `package.json` con script `check`/`typecheck`/`lint`/`test`/`format`;
  tsconfig portabile (tipi di pi/pi-ai/typebox da devDependencies); vitest + eslint + prettier.
- **Fase 1 — Affidabilità**: tool `agy_doctor` (binario/versione, settings CLI, `GEMINI_API_KEY`,
  hint azionabili, mai throw); errori azionabili per ENOENT e per exit senza risultato con
  diagnosi auth; `AgyStatus` union con narrowing `isSuccessfulStatus`; validazione `jsonSchema`
  pre-spawn; sanitizzazione prompt (`validatePrompt`).
- **Fase 2 — UX**: streaming degli step `ACTIVE` con throttle configurabile; preview single-line
  dell'output dei tool agy nei DONE; `renderCall`/`renderResult` custom per la TUI (header
  compatto, stato ✓/✗ con summary, response espansa/compatta, notice permessi, stderr tail);
  details tipizzati `AgyRunDetails` con snapshot di progresso.
- **Fase 3 — Memoria conversazioni**: ogni run registra `conversationId + cwd` nei details;
  store ricostruito dal branch di sessione (branch/fork compatibili); `continueLast` risolve la
  conversazione più recente dello stesso cwd (errore esplicito se assente, no più `--continue`
  alla cieca della CLI); nuovo tool `agy_history`.
- **Fase 4 — Config di progetto**: `.pi/antigravity.json` validato con typebox (`defaults`,
  `security`, `streaming`, `parallelism`); precedenza parametri > config > builtin; cache con
  invalidazione mtime e warning una tantum su config invalida.
- **Fase 5 — Parallelismo**: lock per-cwd (`CwdLock`, coda FIFO) che serializza i run sullo
  stesso workspace; `parallelism.sameCwd: "fail" | "wait"`; abort-safe anche in coda.

### Changed

- `AgyResult.status` tipizzato come union `AgyStatus` con narrowing centralizzato
  (`isSuccessfulStatus`).
- `skipPermissions` richiede il double opt-in con `security.allowSkipPermissions` in config.
- `timeoutMinutes` vincolato da `security.maxTimeoutMinutes` (hard cap, anche per il chiamante).
- `MAX_PROMPT_CHARS` ora configurabile via `security.maxPromptChars`.

### Security

- Double opt-in per `--dangerously-skip-permissions` (parametro tool + flag config).

## [0.1.0] — Stato iniziale

- Tool `agy_run` (delega headless via `--output-format stream-json`), `agy_models`, `agy_agents`.
- Abort/timeout con kill dell'albero processi (`taskkill /T /F` su Windows).
- Mapping usage token verso pi; strip del prefisso `@` nei path; notice permessi soft-denied.
