# Piano di miglioramento — Estensione pi "antigravity"

> **STATO:** v0.2.0 ✅ completato (Fasi 0–6, tag `v0.2.0`). Fase 7 (v0.3.0) definita, da eseguire.
> Rimandati a versioni future: worktree isolation (F5), warning model/effort e comando /agy-stop (feedback post-release).

> Estensione project-local in `.pi/extensions/agy-subagent/` che registra l'Antigravity CLI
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

---

## Fase 7 (v0.3.0) — Feedback continuo, output contenuto, evidenza delle modifiche

> Origine: feedback da primo utilizzo reale dell'estensione (3 suggerimenti su 5 accettati;
> due rimandati, vedi sezione 6). Ogni sotto-fase è consegnabile in un commit separato.

### Fase 7a — Heartbeat + streaming `text_delta` 🟢 ✅ _(completata)_

**Problema:** durante run lunghe (125–314s osservate) l'output è una "buca nera": il throttle
della Fase 2 emette solo in corrispondenza di eventi agy, ma su una singola `agent_response`
lunga agy invia _un solo_ `ACTIVE` all'inizio; inoltre il campo `text_delta` di `AgyStepUpdate`
(`lib/types.ts`) è presente nel protocollo ma ignorato.

**File coinvolti:** `lib/render.ts`, `index.ts`, `lib/config.ts`, test.

- [x] **Refactor**: logica di progresso estratta in `RunProgressReporter` (`lib/render.ts`) —
      fold degli step_update, throttle delle righe ACTIVE/delta, DONE sempre emessi (via `describeStep`),
      heartbeat con clock e scheduler iniettabili (testabile a clock simulato); `index.ts` usa il
      reporter, start/stop nel `try/finally` esistente insieme al release del lock (no leak).
- [x] **Heartbeat lato client**: nuovo campo config `streaming.heartbeatMs` (default 10s, bounds
      1–60s); a cadenza `min(heartbeatMs, 1s)` viene verificato il silenzio dall'ultima emissione e,
      superata la soglia, emessa una riga di progresso (`describeActiveStep`).
- [x] **Streaming `text_delta`**: `RunProgress.charsGenerated` accumula i chunk (sono sempre
      delta, mai cumulativi); `describeActiveStep` mostra `· 2.4k chars ·` quando > 0. Nessun testo
      in chiaro (solo il contatore, niente duplicazione della response).
- [x] **Tool output su ACTIVE**: contato al più una volta per step (`lastToolOutputStep` dedup),
      così niente doppi conteggi quando lo stesso output arriva su ACTIVE e DONE.
- [x] Test: 84 verdi — ritmo throttle/heartbeat a clock simulato (primo evento immediato,
      finestra di throttle, heartbeat dopo silenzio ≥ soglia, reset solo su emissione reale,
      stop/double-start, snapshot), accumulo delta, dedup output tool.

**Accettazione:** ✅ — con stream sintetico senza eventi per 30s l'utente vede ≥2 update; nessun
flood (max 1 update/heartbeatMs); smoke sul protocollo reale: somma dei `text_delta` = lunghezza
esatta della response (884 = 884), nessun doppio conteggio.

### Fase 7b — Truncation dell'output con le utility ufficiali di pi 🟢 ✅ _(completata)_

**Problema:** report QA osservato ~centinaia di KB di response: consuma context del modello.
pi **richiede** la truncation per i tool (`docs/extensions.md → Output Truncation`) e fornisce
utility pronte: `truncateTail`, `formatSize`, `DEFAULT_MAX_BYTES/LINES`. Nota: `writeTempFile`
non è esportata dalla versione installata di pi → writer custom iniettabile in `lib/output.ts`
(`createTempWriter`, file markdown in `%TEMP%\antigravity-runs\`).

**File coinvolti:** nuovo `lib/output.ts`, `index.ts`, `lib/config.ts` (nuovo `limits`), `lib/types.ts`, test.

- [x] Parametro tool `outputMode`: `"full" | "tail"` (default `"full"`) — `"tail"` conserva la
      coda della response (dove finiscono conclusioni/esiti QA).
- [x] Soglie configurabili via `antigravity.json` → `limits.maxOutputBytes` (default 51.200 =
      50 KiB, da `DEFAULT_MAX_BYTES` di pi) e `limits.maxOutputLines` (default 2000).
- [x] Comportamento: response oltre soglia → `truncateTail` + salvataggio del testo integrale +
      notice `[agy] output truncated: … Full output saved to: <path>`; in `details` sono presenti
      `responseTruncated: true` e `fullOutputPath` (dettagli.response resta completa per la vista
      espansa della TUI; il rendering mostra il path del file in modalità espansa).
- [x] `structured_output` non troncato (applicato solo alla response).
- [x] Documentato nel `description` del tool e nel README (tabella config + sezione Output policy).
- [x] Test: 90 verdi — full bypass anche su 500KB, short response intatta, tail-bytes con
      conservazione della coda, scrittura del testo integrale su file verificata, soglie custom
      per righe, response vuota; smoke gated con run reale (5/5): response reale troncata a
      soglie minime e file integrale confrontato byte-per-byte.

**Accettazione:** ✅ — response sopra soglia → content ≤ soglia, full output su file, path
comunicato al modello; `outputMode: "full"` bypassa sempre (verificato su 500KB).

### Fase 7c — Diffstat del workspace nel risultato 🟢 ✅ _(completata)_

**Problema:** dopo una run non è evidente _cosa_ abbia modificato agy; oggi l'utente verifica
a mano con comandi bash. Aggiungere un diffstat automatico dà "fiducia ma verifica" senza passi extra.

**File coinvolti:** nuovo `lib/workspace.ts`, `index.ts`, `lib/types.ts`, test.

- [x] Dopo il DONE (dentro il lock, prima del release): `git status --porcelain` e
      `git diff --stat HEAD` con `--no-optional-locks` (solo lettura, mai l'indice dell'utente).
- [x] Output normalizzato in `details.workspaceChanges`: `{ changed, insertions, deletions, files }` + riga testuale `[agy] workspace: 3 file(s) changed, +42 -7 (M src/a.ts, ?? notes.md, …)`
      (lista troncata a 5 file + `+N more`); riga TUI dedicata nel rendering del risultato
      (accent, lista completa in vista espansa).
- [x] **Fallback silenzioso** se `cwd` non è un repo git, git assente, o HEAD non nato:
      nessuna riga, `workspaceChanges` assente; `details.gitRepo` distingue "non-git" da
      "repo pulito".
- [x] Test: 101 verdi — parsing porcelain (stati multipli, rename, path quotati con escape
      C-style), parsing summary `--stat` (plurale/singolare/deletion-only), notice con troncamento
      lista a 5, integrazione con repo git temporaneo reale (init/commit/modifiche → diffstat
      atteso; directory non-git → `{ gitRepo: false }` senza errori).

**Accettazione:** ✅ — repo reale: diffstat atteso verificato; cartella non-git: nessun errore
e nessun campo. (Lo smoke con agy non era necessario: la query è indipendente dalla run e
coperta dall'integrazione git reale.)

**Nota release 7:** aggiornare `CHANGELOG.md` (0.3.0), README (nuovi parametri `outputMode`,
`limits.*`, `streaming.heartbeatMs`, sezione diffstat), tag `v0.3.0`.

## 4. Ordine e dipendenze

```
Fase 0 ──► Fase 1 ──► Fase 2 ──► Fase 6 ──► Fase 7
                └──► Fase 3 ──┘             │
                 └─► Fase 4 ──► Fase 5 ──┘  └─ 7a → 7b → 7c (commit separati)
```

- Fasi 2 e 3 possono procedere in parallelo dopo la Fase 1 (file quasi disgiunti).
- Fase 4 precede la 5 (la lock-policy vive in `antigravity.json`).
- Fase 7 richiede v0.2.0; le sotto-fasi 7a/7b/7c sono indipendenti tra loro ma conviene
  l'ordine indicato (7a e 7b toccano entrambe il circuito di output; 7c è trasversale).

## 5. Rischi e mitigazioni

| Rischio                                                                | Mitigazione                                                                                                                          |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Protocollo NDJSON di `agy` cambia tra versioni CLI                     | Tipi tolleranti (`status: string` + narrowing), smoke test in Fase 6, caveat in README (come già fatto per 1.1.22)                   |
| API di rendering TUI di pi in evoluzione                               | Incapsulare il rendering in `lib/render.ts`; fallback al rendering di default se l'API cambia                                        |
| Flood di update blocca la TUI su run lunghi                            | Throttle hard lato estensione + test con stream sintetico                                                                            |
| Path assoluti in tsconfig su altre macchine                            | Fase 0 rende la risoluzione tipi relativa/configurabile prima di qualsiasi altro lavoro                                              |
| `text_delta` non emesso (o formato diverso) in alcune versioni CLI     | Fase 7a: streaming dei delta additivo e tollerante — assenza di delta = comportamento v0.2.0 (heartbeat resta il fallback garantito) |
| Truncation nasconde informazioni utili al modello (workflow di delega) | Fase 7b: default `outputMode: "full"`; truncation solo sopra soglie (50KB/2000 righe) con path del testo integrale sempre comunicato |
| Diffstat su workspace non-git o con lock git attivi                    | Fase 7c: fallback silenzioso + `git --no-optional-locks`; mai errori al chiamante                                                    |
| Timer heartbeat con leak dopo errori/abort                             | Fase 7a: clear del timer nello stesso `finally` del release del lock (già esistente)                                                 |

## 6. Rimandi a versioni future (feedback post-v0.2.0 non in Fase 7)

- **Warning model slug vs effort** (suggerimento 4): la precedenza effettiva di `--effort` su
  modelli con suffisso `-low/-medium/-high` è nota solo alla CLI; richiederebbe uno smoke empirico
  dedicato (stesso prompt, 4 combinazioni, confronto `usage.thinking_tokens`). Da inserire in una
  futura v0.4.0 insieme alla documentazione della precedenza osservata.
- **Comando utente `/agy-stop`** (suggerimento 1): interruzione di un run attivo senza abortire il
  turno. Richiede un registry dei processi attivi (key per toolCallId/cwd) + `pi.registerCommand`;
  utile soprattutto in combinazione con una futura modalità async (fuori scope v0.3.0).
  **Nel frattempo: Ctrl+C in pi killa immediatamente l'albero processi agy (già implementato).**
- **Modalità async con notifica a completamento** (suggerimento 2, parte B): `agy_run_async` +
  iniezione del risultato via `sendUserMessage(deliverAs: "nextTurn")`. Progetto dedicato,
  dipendente da decisioni di design su pi-subagents.
- **Worktree isolation** (Fase 5, opzionale): worktree git temporanei per run isolati + diff al termine.
