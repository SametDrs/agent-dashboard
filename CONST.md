# CONST — fixed facts

Change a line here only by an explicit decision; log the change in `BACKLOGLOG.md`.

## Identity

- Working name: `agent-dashboard`. The final name is not decided; code reads it from one constant (`shared/appInfo.ts` → `APP_NAME`).
- License: MIT. Open source.
- UI language: English default, Turkish available.
- Repository: GitHub `SametDrs/agent-dashboard` (private for now). Development branch: `v2`. `main` holds released states.

## Platform

- Windows 10/11 x64 first. Distribution: unsigned NSIS installer, per-user install (no admin), auto-update via electron-updater.
- User data: `%APPDATA%/<APP_NAME>`.

## Stack and versions

New dependencies are pinned exactly (no `^`).

| Item | Version |
|---|---|
| Node (dev machine) | 24.21.0 |
| TypeScript | 5.9.x |
| React / React DOM | 18.3.x |
| Vite | 7.3.8 (exact; electron-vite 6 needs >=6) |
| vitest | 3.2.7 (exact; single vite 7 copy) |
| Electron | 45.5.0 (phase 1) |
| electron-vite | 6.0.0 (phase 1) |
| koffi (Job Object) | 3.3.8 (phase 1) |
| @playwright/test | 1.65.1 (phase 1) |
| @agentclientprotocol/sdk | 2.12.0 (exact, devDependency until phase 3; stable v1 import, PROTOCOL_VERSION 1) |
| chokidar | 4.0.x |
| zod | 4.6.7 (exact; phase 2 protocol and client-message validation) |
| Codex CLI | `codex-cli 0.172.0` (probed 2026-11-30); bindings in `core/src/providers/codex/generated/` are output of `npm run gen:codex` (`codex app-server generate-ts`), never edited by hand; regenerate with `npm run gen:codex` when the pin changes |

## Architecture

- Electron main holds no business logic. A utilityProcess runs `core`, a headless TypeScript package tested with vitest without Electron.
- Renderer ↔ core: typed messages over MessagePort. No listening HTTP/WS port in phase 1.
- CLI children live in a kill-on-close Windows Job Object: main assigns core to the job, and children inherit it.
- Storage: SQLite (`app.db` in user data) through `core/src/util/sqlite.ts` only.
- Providers (all optional; 1, 2 or 3 can be enabled):
  - Claude: `claude -p --input-format stream-json --output-format stream-json`, `--resume`
  - Codex: `codex app-server` JSON-RPC, `thread/resume`
  - agy: `agy acp` (Agent Client Protocol), `--conversation` fallback
- MCP server (later phase): Streamable HTTP on `127.0.0.1` with a bearer token; subagent depth 1, at most 5 concurrent.

## Contracts and gotchas

- `node:sqlite` is imported only via `util/sqlite.ts` (`createRequire`), because vitest/Vite strip the `node:` prefix.
- Electron postinstall is blocked by npm's install-scripts policy: after `npm install`, run `node node_modules/electron/install.js` once (downloads the binary).
- Run `agy -p "/usage"` through PowerShell or `execFile`, never Git Bash (path mangling).
- agy resume (verified 2026-11-30, agy 1.5.20): `agy acp` reports `loadSession: true` and `session/load` restores history, so spec 9a.3 step 1 is the primary resume path. Fallback: `agy --conversation <id> --input-format stream-json --output-format stream-json` (no `-p`; input `{"event":"user","message":{"role":"user","content":[{"type":"text","text":"..."}]}}`). ACP sessionId = agy conversation id. See `docs/superpowers/research/2026-11-30-agy-resume-probe.md`.
- agy usage percentages are REMAINING, not used. A 1970 reset means null. A missing Argon line means null.
- Statusline bridge: install only after explicit user confirmation; uninstall only if this instance owns it; restore byte-identically.
- Core start handshake: main forks core, assigns it to the Job Object, then sends `{type:'start'}`; core runs `hub.start()` only after that. Main tells the renderer `core-disconnected` when core exits and gives a new port after a restart.
- App data dir: `<userData>/data`, userData = `%APPDATA%/<APP_NAME>` (or `AGENT_DASHBOARD_USER_DATA`, honoured only unpackaged). `defaultDataDir()` in `core/src/paths.ts` is the single resolver.
- Core never sends display text: event `msg` is JSON `EventText` (`shared/types.ts`), translated by the renderer.
- The app never makes network requests to providers itself; the CLIs do.
- Claude stream-json (probed 2026-11-30, `claude` 2.1.332; see `docs/superpowers/research/2026-11-30-claude-stream-probe.md`): spawn args need both `--permission-prompts host` and `--permission-prompt-tool stdio`, otherwise ungranted tools are rejected without any `can_use_tool` request. Ask mode = `--permission-mode manual` (the wire reports `default`). Read-only Bash is auto-allowed and never prompts; use Write for approval tests.
- Claude control: allow = `{behavior:'allow',updatedInput}`, deny = `{behavior:'deny',message}`, both inside `control_response.response.response` (outer subtype stays `success`). Session scope = echo `permission_suggestions` (`setMode acceptEdits`, destination `session`) in `updatedPermissions`. AskUserQuestion answers go in `updatedInput.answers` (question text -> label); ExitPlanMode is allowed with its own input.
- Claude effort mid-session: no `set_effort` subtype. Use `apply_flag_settings {settings:{effortLevel}}` (accepted, shows in `get_settings`; effect on the next turn unverified). `set_model` and `set_permission_mode` work live. `interrupt` ends the turn with a `result` of subtype `error_during_execution` (`terminal_reason:'aborted_streaming'`); the process stays alive.
- Claude adapter (phase 2 Task 3): spawn = `<claude> -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompts host --permission-prompt-tool stdio --permission-mode <wire> (--session-id|--resume) <uuid> [--model m] [--effort e]`, no shell, `cwd` as spawn option, env minus `CLAUDECODE`/`CLAUDE_CODE_ENTRYPOINT`/`ELECTRON_RUN_AS_NODE`. Permission mode mapping: ask→`manual`, acceptEdits→`acceptEdits`, plan→`plan`, bypass→`bypassPermissions`. The adapter sends `initialize` right after spawn and emits `init` from its response (models from `models[]`); `system/init` re-emits `init` only when the session id or resolved model differs (a different id = fork). Outgoing control ids are `ad-<n>`, 10 s timeout (`initialize` 30 s). `close()` = end stdin, SIGKILL after 3 s. "Allow for session" forwards only `permission_suggestions` with `destination: 'session'`; other destinations are never sent. Pending approvals are dropped on `result` (the manager cancels them on `turn.end`).
- Effort decision: `ProviderSession` has no `setEffort`. Changing effort closes the session and resumes it lazily with a new `--effort` (Task 5).
- Claude resume: `--resume <id>` replays no history on stdout, keeps the same `session_id`, and `system/init` is emitted only after the first user message. `rate_limit_event.rate_limit_info.utilization` is a used fraction (0-1) with `unifiedWindows.five_hour|seven_day`.
- `app.db` schema: `user_version` 2 = settings + `controlled_sessions` + `chat_items` (migration index 1). `AppDb.raw()` is for repos in `core/src` only.
- Session manager (phase 2 Task 5, `core/src/sessions/manager.ts`): status `starting` → `idle` on `init`; `running` after `send`; `waiting` while `pending` is non-empty; on `turn.end` `idle` unless prompts are still queued (one `result` per written prompt, tracked with monotonic `sentCount`/`endedCount`/`abortedCount`; `exit` and detach reset them; an `interrupt` changes the count only after the CLI answered it — the active turn stays counted until its aborted `result`, prompts sent after the request stay counted, a failed interrupt changes nothing; a second Stop with no `result` since a confirmed interrupt ends a miscounted run); on `exit`: `error` if a turn was running/waiting or code ≠ 0, else `idle`; `ended` after `end`. `send` while running/waiting is written to the CLI (it queues it; status stays `waiting` while approvals are pending); output while `idle` flips the status to `running`. `restart` that cannot resume leaves `error`. After `closeAll`, `set/end/approve/interrupt` = `ended`, `send/restart/create` = `spawn-failed`. On `turn.end` and `exit` every pending approval becomes an `approval` item `cancelled`. An `exit` with code null before any `init` = notice `spawnFailed`, else `exited`; detail = JSON `{code, stderr}`, always valid JSON within 16 000 chars (stderr cut first, keeping its end). Streaming text (`chatDelta`) is capped at 16 000 chars. `ControlledSession.model` = the requested model (null = CLI default); `resolvedModel` = the model the CLI reported at init (display only, null after a model change until the next init).
- Lazy resume: `load()` restores open records as `idle`, `live: false`. `send` and `restart` on a non-live session start the adapter after checking the cwd (`invalid-cwd`): `resume: true` (`--resume <nativeId>`) once a user message reached the CLI (forked id, or a `user` item in the history without `undelivered: true`; prompts dropped from the outbox are stored with `undelivered: true`; a failed send records no item), else `resume: false` (`--session-id`, the CLI saves no conversation before the first message); notice `resumed` only for a real resume, appended once the start succeeded and before the queued user items; a `send` the adapter refuses (`false`: the process exited, its `exit` still pending) detaches and resumes the same way; the start waits for a previous process's `close()` to finish. `interrupt` during that wait cancels the start; the queued message is recorded as a `user` item but not delivered. `init.nativeId` ≠ record → `native_id` updated + notice `forked`. `set(model|permissionMode)` is persisted first (a database error throws, nothing changes), then goes to the live process (`setModel`/`setPermissionMode`); per-field monotonic `setSeq`/`confirmedSeq` tokens order changes; only the newest change reports a rejection, and once nothing is in flight `reconcile()` makes the record and DB follow the last confirmed value (start value, a confirmed change or a CLI report). CLI-initiated mode changes (`system/status.permissionMode`, wire `default`/`manual`→ask, `bypassPermissions`→bypass, unknown ignored) arrive as adapter event `mode`; the adapter also emits `mode` synchronously when a `set_permission_mode` succeeds (`PendingControl.onSuccess`), so mode reports apply in wire order. `allowSession` without session suggestions is sent and recorded as `allow`; `allow`/`allowSession` on a question = `invalid-input`. Adapter `send` returns boolean; a forked `system/init` id that is not a UUID is not adopted; `close()` forces `exit` when the kill fails (`ESRCH`) or no exit follows within 2 s; the fallback timer is cleared on `exit` so the stdout grace drain still runs. Effort change: running/waiting → `busy`; otherwise close the process (non-live) and the next send resumes with the new `--effort`. `interrupt` is forwarded only while running/waiting.
- Chat persistence: text fields (`user`, `assistant`, `toolResult`) capped at 16 000 UTF-16 units with `truncated: true` (never ending in a lone high surrogate); approval `detail` ≤ 16 000. Deltas are never persisted: coalesced per session to one `chatDelta` per 50 ms; `chatDelta ''` after the `assistant` item is appended and when a turn ends/process exits with streamed text. Chat page size 200.
- Hub protocol (phase 2): server `ctl {session}`, `chat {sessionId, items, reset, older, hasMore, requestId?}`, `chatDelta {sessionId, text}`, `ctlReply {requestId, ok, sessionId?, error?, detail?}`; snapshot carries `controlled`. Client `ctlCreate` (always replied), `ctlSend/Approve/Interrupt/End/Restart/Set` (replied when `requestId` is given), `chatSubscribe/Unsubscribe/Older`. Every ctl/chat client message is validated by zod (`core/src/sessions/clientMsg.ts`); an invalid `ctl*` message with a safe-integer `requestId` gets `invalid-input`, other invalid ones are ignored. A manager call that throws gets `{ok:false, detail}` (no `error` code). `ctlSet` and `ctlInterrupt` reply after the CLI answered (a rejection = `{ok:false, detail}`). `CtlError` = `claude-not-found | invalid-cwd | invalid-input | unknown-session | ended | spawn-failed | busy`. The Claude binary comes from `--claude-command=<json array>` (e2e only: main passes it from `AD_E2E_CLAUDE_COMMAND` with test hooks, core honours it only with `AD_E2E=1`) or `resolveClaudeBinary(settings.claudePath)` at create/resume time. `dispose()` awaits `manager.closeAll()` before `db.close()`.
- Folder picker IPC (phase 2 Task 6): channel `pick-folder` (`ipcMain.handle`, `app/main/pickFolder.ts`) takes no arguments and returns the first chosen directory or `null`. It answers only when `event.senderFrame` is the top frame of the live main window (else `null`, no dialog); the dialog is `showOpenDialog(win, { properties: ['openDirectory'] })`. Preload exposes only `window.core.pickFolder(): Promise<string | null>`.
- Renderer store (phase 2 Task 6): `request(msg)` takes a session command without `requestId`, resolves with the `ctlReply` (also when `ok: false`) and rejects with `Error('timeout')` after 15 s or `Error('disconnected')`. `chat[sessionId]` exists only between `chatSubscribe` and `chatUnsubscribe`/snapshot.
- Approvals UI (phase 2 Task 7): `AskUserQuestion` answers are `{ decision: 'answer', answers }` with `answers[question text] = chosen option label` (typed "Other" text replaces it; multi-select labels joined with ", "). Approval sound: only for ids not seen in this renderer session and not pending in the first snapshot after page load; it ignores the per-event toggles and honors the master switch and volume.
- Codex app-server (probed 2026-11-30, `codex-cli 0.172.0`; `docs/superpowers/research/2026-11-30-codex-app-server-probe.md`): spawn the native `codex.exe` (PATH, else the npm global `@openai/codex*/vendor/*/bin/codex.exe` next to `codex.cmd`) as `codex app-server`, stdio, no shell, env minus `ELECTRON_RUN_AS_NODE`/`CODEX_THREAD_ID`/`CODEX_SANDBOX*`. One JSON object per line, no `jsonrpc` field needed or sent. Handshake `initialize {clientInfo, capabilities:{experimentalApi:false, requestAttestation:false}}` then notification `initialized` (not enforced, send anyway). Errors are `-32600` (also for unknown methods and "Not initialized"/"Already initialized"). `thread/start {approvalPolicy, sandbox:'workspace-write', cwd, model}` -> `result.thread.id` = rollout `session_meta` id (reader id `codex:<id>`). `turn/start` response gives the turn id; `turn/completed` status `failed` carries `error.codexErrorInfo` (`usageLimitExceeded` when out of credits; thread status then `systemError`). `thread/resume {threadId, excludeTurns:true}` returns `turns: []`; unknown id = error `no rollout found for thread id <id>`. `turn/start.collaborationMode` (plan mode) exists but is experimental (needs `initialize` `experimentalApi: true`, absent from generated types). Approval, interrupt and steer behaviour was NOT observed on the wire (quota); the turn fixtures except `new-thread-error` are synthetic until re-recorded.
