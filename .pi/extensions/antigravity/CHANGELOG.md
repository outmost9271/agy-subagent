# Changelog

Tutte le modifiche notevoli dell'estensione `antigravity` sono documentate qui.
Formato basato su [Keep a Changelog](https://keepachangelog.com/), versionamento semantico.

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
