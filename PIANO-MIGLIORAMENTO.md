# Piano di miglioramento — Estensione pi "antigravity"

> **STATO: ✅ COMPLETATO** — tutte le 6 fasi sono state eseguite (v0.2.0, tag `v0.2.0`).
> L'unico elemento opzionale rimandato è la modalità worktree della Fase 5 (su richiesta esplicita).

> Estensione project-local in `.pi/extensions/antigravity/` che registra l'Antigravity CLI
> di Google (`agy`) come sub-agente esterno di pi (tool `agy_run`, `agy_models`, `agy_agents`).

## 1. Stato attuale (analisi)

**Punti di forza:**

- Architettura pulita: `index.ts` (tool + parametri), `lib/process.ts` (spawn/NDJSON), `lib/types.ts` (protocollo stream-json).
- Abort/timeout robusti: kill dell'intero albero processi (Windows via `taskkill /T /F`).
- Mapping dell'usage token verso pi, strip del prefisso `@` nei path, notice di permessi soft-denied.

**Criticità individuate:**

| #   | Problema                                                                                                                 | Impatto                      |
| --- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| A1  | Nessuna infrastruttura di build/test/lint (`package.json` assente, `tsconfig.json` con path assoluti macchina-specifici) | Non testabile, non portabile |
| A2  | `agy` mancante/non autenticato produce errori generici ("exited without producing a result")                             | DX scadente                  |
| A3  | `describeStep` mostra solo step `DONE`: nessun feedback durante step lunghi, nessun output dei tool agy                  | UX opaca su run lunghi       |
| A4  | Nessun rendering custom (`renderCall`/`renderResult`): output agy mostrato come muro di testo                            | UX                           |
| A5  | `conversationId` solo nel testo del risultato: nessuna memoria tra turni (reti solo via prompt del modello)              | Multi-turn fragile           |
| A6  | `jsonSchema` passato come stringa senza validazione preliminare; errori emergono solo a runtime lato agy                 | Debug difficile              |
| A7  | Nessuna configurazione di progetto (model/effort/timeout default; guardia su `skipPermissions`)                          | Ripetitività + rischio       |
| A8  | Run paralleli `agy_run` sullo stesso cwd possono sovrascriversi i file a vicenda (nessun lock/warning)                   | Correttezza                  |
| A9  | `status` in `AgyResult` è stringa libera; gestione errori basata su stringhe                                             | Fragilità a upgrade CLI      |
| A10 | README carente di troubleshooting (auth headless, AGY_BIN, issue upstream)                                               | Onboarding                   |

## 2. Obiettivi

1. Rendere l'estensione **testabile e portabile** (build, lint, test, tsconfig relativo).
2. Migliorare **affidabilità** (diagnostica, validazione input, tipi più stretti).
3. Migliorare **UX in TUI** (streaming ricco, rendering custom, progress).
4. Rendere il **multi-turn** affidabile (memoria conversazioni via `details`).
5. Aggiungere **configurazione di progetto** e guardie di sicurezza.
6. Gestire il **parallelismo** in sicurezza.

## 3. Fasi di lavoro

> Ogni fase è consegnabile in un commit (o PR) separato e lascia il repo in stato verde.
> Stima di sforzo indicativa: 🟢 <½ giornata · 🟡 ~1 giornata · 🔴 ≥2 giorni.

### Fase 0 — Infrastruttura di base 🟢 ✅ _(completata)_

**File coinvolti:** `package.json` (nuovo), `tsconfig.json`, `.gitignore`, `eslint.config.js`, `vitest.config.ts`.

- [x] `package.json` con script: `typecheck` (tsc --noEmit), `test` (vitest), `lint` (eslint + prettier) + script aggregato `check`.
- [x] `tsconfig.json` portabile: risoluzione dei tipi di pi via `node_modules` (`devDependencies`: `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `typebox`, `@types/node`) al posto dei path assoluti `C:/ProgramData/...`; aggiunti `noUncheckedIndexedAccess` ed `exactOptionalPropertyTypes`.
- [x] `.gitignore` (node_modules, dist, .env, log).
- [x] Setup vitest con test di fumo su `resolveCwd`, `describeStep` e `toPiUsage` (estrette in `lib/utils.ts`, funzioni pure).

**Accettazione:** `npm run check` (typecheck + lint + test) verde — 14 test passati.

### Fase 1 — Affidabilità e diagnostica 🟡 ✅ _(completata)_

**File coinvolti:** `index.ts`, `lib/process.ts`, `lib/types.ts`, nuovi `lib/diagnostics.ts`, `lib/doctor.ts`, `test/*.test.ts`.

- [x] Nuovo tool `agy_doctor`: verifica binario (`AGY_BIN`/PATH), versione (`agy --version`), presenza settings (`~/.gemini/antigravity-cli/settings.json`), hint su auth headless. Mai throw: report anche in `details`.
- [x] Errori azionabili: spawn ENOENT → istruzioni installazione/`AGY_BIN` (`formatBinaryNotFound`); exit senza risultato con stderr auth → messaggio "esegui `agy` interattivo una volta" (`diagnoseNoResult`).
- [x] Tipi più stretti: `AgyStatus` union (`"SUCCESS" | "ERROR" | "TIMEOUT" | "CANCELLED" | string`) con narrowing centralizzato `isSuccessfulStatus` in `lib/types.ts`; `spawnError` catturato in `RunAgyOutcome`.
- [x] Validazione `jsonSchema`: `JSON.parse` + controllo minimo (oggetto, `type: "object"`) in `execute` con errore immediato, prima di spawnare agy (`validateJsonSchema`).
- [x] Sanitizzazione prompt: rifiuto per prompt vuoti/solo whitespace; limite `MAX_PROMPT_CHARS = 100.000` (configurabile dalla Fase 4).

**Accettazione:** 35 test verdi (schema/prompt, diagnosi errori, parsing settings, narrowing status); `agy_doctor` verificato con smoke test sull'installazione reale (`agy 1.1.22`).

### Fase 2 — UX: streaming ricco e rendering custom 🔴 ✅ _(completata)_

**File coinvolti:** `index.ts` (+ nuovo `lib/render.ts`), `lib/process.ts`, `lib/utils.ts`, `lib/types.ts`.

- [x] Surfacing degli step `ACTIVE` con **throttle** (`ACTIVE_THROTTLE_MS = 500ms`): `[agy] ▸ step 7 · edit · running… · 3.2k in/1.1k out · 45s` (passi/strumento/token cumulativi/durata).
- [x] Preview dell'output dei tool agy (da `step_update.tool_info.output`, troncato a 200 char, single-line) negli step `DONE`.
- [x] Contatore di progresso: numero step, token cumulativi (delti solo sui DONE per evitare doppi conteggi — verificato con smoke test sul protocollo reale), durata corrente.
- [x] `renderCall`: header compatto — prompt (troncato a 80), cwd, model, effort, mode, agent (colori `toolTitle`/`dim`).
- [x] `renderResult`: per lo stato finale — ✓/✗ + riepilogo (status, turni, durata, token, conversationId), response completa in vista espansa / preview 160 char in compatta; notice di permessi (⚠) e stderr tail (dim) in vista espansa; riga di progresso durante lo streaming; fallback per errori thrown.
- [x] Dettagli tipizzati `AgyRunDetails` (con snapshot `progress`) persistiti nel tool result per branching/session.

**Accettazione:** 48 test verdi (formatTokens, formatDuration, applyStepUpdate, describeActiveStep, header/summary, preview output); smoke test end-to-end reale su protocollo NDJSON (`init/step_update/result`, usage delta sui DONE confermato).

### Fase 3 — Memoria delle conversazioni 🟡 ✅ _(completata)_

**File coinvolti:** `index.ts` (+ nuovo `lib/conversations.ts`), `lib/types.ts`.

- [x] Persistenza dello stato via `details` (pattern ufficiale di pi): ogni `AgyRunDetails` include ora `cwd`; lo store (`ConversationRecord[]`) viene ricostruito da `sessionManager.getBranch()` su `session_start` (branch/fork compatibili) tramite `recordsFromBranch`.
- [x] `continueLast: true` risolve la conversazione più recente **dello stesso cwd** (`latestForCwd` con chiave normalizzata, case-insensitive su Windows); se assente, errore esplicito. Rimossa la chiamata a `--continue` della CLI, che ignorava il working directory.
- [x] Riepilogo in output: `resumed conversation <id> (N prior turn(s) in this session)` + `details.resumedFrom`.
- [x] Nuovo tool `agy_history`: elenca le conversazioni della sessione (più recenti prima) con cwd/model/status/turni, senza chiamare la CLI.

**Accettazione:** 56 test verdi (ricostruzione da branch, ordine cronologico, latest per cwd case-insensitive, dettagli legacy senza cwd ignorati, formattazione history).

**Accettazione:** doppio `agy_run` con `continueLast` in una sessione ripristinata da fork continua la conversazione corretta (test con sessione sintetica).

### Fase 4 — Configurazione di progetto 🟡 ✅ _(completata)_

**File coinvolti:** nuovo `lib/config.ts`, `index.ts`, `lib/diagnostics.ts`, `lib/utils.ts`.

- [x] Lettura opzionale di `.pi/antigravity.json` (validato con typebox `Value`): `defaults` (model/effort/mode/timeoutMinutes/agent), `security` (allowSkipPermissions/maxTimeoutMinutes/maxPromptChars), `streaming` (stepThrottleMs/showToolOutput).
- [x] Precedenza: parametri espliciti > config progetto > default built-in (`resolveRunOptions` puro e testato).
- [x] `skipPermissions: true` fallisce con errore chiaro se `security.allowSkipPermissions` non è `true` in config (`skipPermissionsBlocked`, double opt-in).
- [x] `maxTimeoutMinutes` come hard cap che vincola anche il parametro del chiamante (flag `timeoutCapped`).
- [x] `security.maxPromptChars` collegato a `validatePrompt` (limite di Fase 1 ora configurabile); `streaming.stepThrottleMs` sostituisce la costante del throttle; `streaming.showToolOutput` toggle della preview output.
- [x] Cache della config con invalidazione su mtime; config mancante → default senza warning; config invalida → warning una tantum per path + default.

**Accettazione:** 69 test verdi (schema typebox, normalizzazione, precedence/merge, cap timeout, double opt-in, cache+mtime, warning una tantum).

### Fase 5 — Parallelismo sicuro 🟢 ✅ _(completata)_

**File coinvolti:** nuovo `lib/parallelism.ts`, `index.ts`, `lib/config.ts`.

- [x] Lock per-cwd in-process (`CwdLock`): mutex con coda per cwd normalizzato (case-insensitive su Windows); i waiter in coda non contano come holder.
- [x] Strategia configurabile in `antigravity.json` (`parallelism.sameCwd`): `"fail"` (default) fallisce subito con errore azionabile; `"wait"` accoda e si sblocca al rilascio o all'abort del signal (race con `Promise.race`, release della gate per non bloccare la coda).
- [x] Il lock copre lo spawn fino all'exit del processo agy (`try/finally` attorno a `runAgyStream`); task su cwd diversi restano paralleli. Lock interno al processo pi: sessioni distinte non coordinate (documentato).
- [x] Testo del tool `agy_run` e `promptGuidelines` aggiornati; sezione parallelism nel README.
- [ ] _(opzionale, rimandato)_ modalità `worktree: true` con worktree git temporanei e diff al termine — solo su richiesta esplicita.

**Accettazione:** 75 test verdi (acquire/release, fail-vs-wait, accodamento FIFO, abort in attesa, indipendenza tra cwd, collisione case-insensitive).

### Fase 6 — Docs, QA e release 🟢 ✅ _(completata)_

**File coinvolti:** `README.md`, nuovo `CHANGELOG.md`, nuovo `test/smoke.agy.test.ts`.

- [x] README: troubleshooting (Fase 1), esempi config (Fase 4), matrice versioni CLI testate (`agy 1.1.22`), sezione Sviluppo con smoke test e mappa dei moduli.
- [x] `CHANGELOG.md` semantico: `0.1.0` (stato iniziale) → `0.2.0` (Fasi 0–5, categorie Keep a Changelog).
- [x] Smoke test end-to-end gated (`AGY_SMOKE=1 npx vitest run test/smoke.agy.test.ts`): `agy_doctor`, run banale, resume conversazione (`--conversation`), timeout-kill. Eseguiti sull'installazione reale: **4/4 verdi**.
- [x] Nota emersa dallo smoke: il resume può forkare la conversazione (nuovo `conversation_id`) — l'assert dello smoke verifica il richiamo del contesto, non l'id.
- [x] `typecheck + lint + test` verdi (75 test), smoke 4/4, commit finale con tag `v0.2.0`.

**Accettazione:** ✅ completata — piano interamente eseguito.

## 4. Ordine e dipendenze

```
Fase 0 ──► Fase 1 ──► Fase 2 ──► Fase 6
                └──► Fase 3 ──┘
                 └─► Fase 4 ──► Fase 5 ──┘
```

- Fasi 2 e 3 possono procedere in parallelo dopo la Fase 1 (file quasi disgiunti).
- Fase 4 precede la 5 (la lock-policy vive in `antigravity.json`).

## 5. Rischi e mitigazioni

| Rischio                                            | Mitigazione                                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Protocollo NDJSON di `agy` cambia tra versioni CLI | Tipi tolleranti (`status: string` + narrowing), smoke test in Fase 6, caveat in README (come già fatto per 1.1.22) |
| API di rendering TUI di pi in evoluzione           | Incapsulare il rendering in `lib/render.ts`; fallback al rendering di default se l'API cambia                      |
| Flood di update blocca la TUI su run lunghi        | Throttle hard lato estensione + test con stream sintetico                                                          |
| Path assoluti in tsconfig su altre macchine        | Fase 0 rende la risoluzione tipi relativa/configurabile prima di qualsiasi altro lavoro                            |
