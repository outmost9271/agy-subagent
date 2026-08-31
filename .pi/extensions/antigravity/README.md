# Antigravity CLI Extension (project-local)

Estensione **project-local** per pi che registra l'Antigravity CLI di Google (`agy`) come sub-agente esterno.

## Caricamento

pi carica automaticamente `.pi/extensions/antigravity/index.ts` **solo dopo che il progetto è stato trusted**
(pi chiede conferma all'avvio: rispondere "trust"). Nessun file di settings globale viene letto o modificato:
l'estensione vive interamente in `.pi/extensions/` di questo repository.

## Requisiti

- `agy` nel PATH (installato: `C:\Users\<user>\AppData\Local\agy\bin`). Override con variabile d'ambiente `AGY_BIN`.
- Autenticazione: eseguire `agy` in modalità interattiva una volta (credenziali nel keyring di Windows),
  oppure configurare headless auth con `modelProvider: "gemini"` + `GEMINI_API_KEY`
  (in `~/.gemini/antigravity-cli/settings.json` — file di Antigravity, non di pi).

## Tool registrati

### `agy_run`

Delega un task di coding self-contained all'agente Antigravity in modalità headless:

```
agy -p <prompt> --output-format stream-json --disable-slash-commands --print-timeout <N>m [opzioni]
```

Parametri principali:

| Parametro                         | Descrizione                                                               |
| --------------------------------- | ------------------------------------------------------------------------- |
| `prompt`                          | Task completo e autonomo (contesto, percorsi, deliverable)                |
| `cwd`                             | Directory di lavoro del run (default: directory di sessione pi)           |
| `model`                           | Slug modello (vedi tool `agy_models`)                                     |
| `effort`                          | `low` / `medium` / `high`                                                 |
| `mode`                            | `accept-edits` / `plan`                                                   |
| `agent`                           | Custom agent Antigravity (vedi tool `agy_agents`)                         |
| `conversationId` / `continueLast` | Riprende una conversazione agy precedente                                 |
| `jsonSchema`                      | Schema JSON per output strutturato (`details.structuredOutput`)           |
| `timeoutMinutes`                  | Limite wall-clock (default 10, max 120); il processo viene killato        |
| `skipPermissions`                 | **Pericoloso**: abilita `--dangerously-skip-permissions`. Default `false` |

Comportamento:

- Streaming degli step (tool call, risposte) verso la UI di pi via `onUpdate`.
- Abort (Ctrl+C in pi) killa l'intero albero processi `agy` (su Windows via `taskkill /T /F`).
- L'`usage` token di agy è riportato a pi (`Usage`), quindi compare nei totali di `/session`.
- Dettagli persistiti: `conversationId`, `status`, durata, numero turni, notice di permessi soft-denied.
- `agy` scrive file nel workspace condiviso: **evitare** task `agy_run` paralleli che mutano gli stessi file.

### `agy_models` / `agy_agents`

Elenchi a basso costo (`agy models`, `agy agents`) per scegliere `model` / `agent` in `agy_run`.

## Sicurezza

- Di default `agy` gira senza `--dangerously-skip-permissions`: le azioni non autorizzate sono
  _soft-denied_ da agy (notice in `details.softDeniedNotices`), salvo regole in
  `~/.gemini/antigravity-cli/settings.json` (`permissions.allow`).
- `mode: "plan"` limita l'agente alla sola pianificazione.
- L'estensione passa il prompt con `--disable-slash-commands` per evitare espansioni impreviste.

## Note sulla versione CLI

Testato con `agy 1.1.22`. Caveat noti (da riverificare a ogni update): issue upstream su
headless/permissions (#45, #548).

## Sviluppo

Il workspace è configurato per typecheck, lint e test dell'estensione:

```bash
npm install        # setup una tantum
npm run check      # typecheck + lint + test
npm run test:watch # test in watch mode
npm run format     # prettier
```

- Typecheck: `tsconfig.json` risolve i tipi di pi/pi-ai/typebox dalle `devDependencies`
  (versioni agganciate a quelle distribuite con `@earendil-works/pi-coding-agent`).
- Test: vitest su funzioni pure in `lib/utils.ts` (`test/utils.test.ts`).
- Le funzioni con side effect (spawn processi) vivono in `lib/process.ts` e non sono testate
  in unit: coperte da smoke test manuali con la CLI reale (vedi piano, Fase 6).
