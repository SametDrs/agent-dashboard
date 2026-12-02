# BACKLOG — where we are

## Now

- Phase 1 done: Tasks 1-10, phase-end review and its fixes are committed; `v2` is fast-forwarded to `main`.
- Phase 2 plan written: `docs/superpowers/plans/2026-11-30-v2-phase2-claude-control.md`.
- Phase 2 Tasks 1-4 done (probe + fixtures; zod protocol schemas + NDJSON reader; `ProviderAdapter` + Claude adapter + binary resolver + fake CLI). Task 3 passed a Neon high diff review (all findings fixed). Task 4: controlled-session store in `app.db`. Task 5: `SessionManager` + hub protocol + `claudePath` setting (written by coder-critical; Neon high diff review, all findings fixed). Next: phase 2 Task 6 (renderer: new session dialog, chat view, composer).
- Phase 2 Tasks 6-8 done (renderer, approval cards, e2e control flow).
- Phase 2 done: branch review (reviewer-critical + Neon high) and two fix rounds committed, manual smoke with the real `claude` passed, `v2` fast-forwarded to `main`. Next: write the phase 3 plan (spec `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md`).
- Phase 3 plan written (`docs/superpowers/plans/2026-11-30-v2-phase3-codex-agy-control.md`). Phase 3 Task 1 done (Codex app-server probe, pinned bindings, fixtures, research doc); Codex quota ran out after 1 turn, so the turn fixtures are synthetic. Phase 3 Task 2 done (agy ACP probe, fixtures `core/test/fixtures/agy-acp/`, research doc; 9 of 10 agy turns). Next: phase 3 Task 3 (provider-neutral core).
- Phase 3 Task 3 done (provider-neutral core: `ProviderCapabilities`, `NeedsRestartError`, `cli-not-found`/`unsupported`, `providers` snapshot/message, native_id '' rule, `codexPath`/`agyPath`, Claude `approval.cancelled` + normalized questions).
- Phase 3 Task 4 done (`7dd8cc2`), and its review findings are fixed. The fixes went through two Neon high review rounds and are committed with this update. Next is phase 3 Task 5 (Codex adapter), then Tasks 6-8 and the phase end.
- Phase 3 Tasks 5-7 done and merged into `v2`: Codex app-server adapter (`core/src/providers/codex/`), agy ACP adapter (`core/src/providers/agy/`), and the codex/agy control UI. They were built in parallel git worktrees (`p3-t5`, `p3-t6`, `p3-t7`). Phase 3 Task 8 done (`e2e/control-multi.spec.ts`). Next is the phase end: manual smoke with the real CLIs, branch review, `git push origin v2:main`.
- Routing (user, 2026-12-02): Codex is back in rotation, but Astra runs at medium effort at most. Codex (Sol) does the main coding, agy (Neon/Hydrogen) does reviews and simple work, and Claude subagents handle critical work.
- Blockers: none.

## Phase 1 tasks

- [x] 1 Restructure into `core/`, `ui/`, `shared/`, `app/`; drop mini mode
- [x] 2 `CoreHub` + SQLite `app.db` settings (replaces HTTP/WS server)
- [x] 3 Windows Job Object (kill on close)
- [x] 4 Core utilityProcess entry + MessagePort client
- [x] 5 Electron main, sandboxed preload, core lifecycle
- [x] 6 Renderer transport over `window.core`
- [x] 8 i18n (English default, Turkish)
- [x] 7 Opt-in statusline bridge in Settings
- [x] 9 Electron e2e smoke tests (Playwright)
- [x] 10 agy resume probe (research doc)

## Phase 2 tasks (Claude control)

- [x] 1 Probe Claude stream-json protocol, redacted fixtures, research doc
- [x] 2 Protocol schemas (zod) + NDJSON line reader
- [x] 3 `ProviderAdapter` + Claude adapter + binary resolver + fake CLI
- [x] 4 Controlled-session store in `app.db` (migration 1)
- [x] 5 `SessionManager` + hub protocol + `claudePath` setting
- [x] 6 Renderer: new session dialog, chat view, composer, folder picker
- [x] 7 Approval cards + pending badge + approval sound
- [x] 8 E2E with fake claude (stream, approve, reload, stop, resume, no orphan)

## Phase 3 tasks (Codex + agy control)

- [x] 1 Probe Codex `app-server`, pinned bindings, fixtures
- [x] 2 Probe agy ACP control
- [x] 3 Provider-neutral core
- [x] 4 JSON-RPC peer, binary resolvers and fake JSON-RPC CLI
- [x] 5 Codex app-server adapter
- [x] 6 agy ACP adapter
- [x] 7 Control UI for codex and agy sessions
- [x] 8 E2E with fake codex/agy CLIs

## Deferred from phase 3

- `RpcPeer` (`core/src/providers/jsonrpc.ts`) has no backpressure. Each settled response costs one `setImmediate` turn, so a CLI that sends responses faster than that grows the inbox without limit.
- The post-response pause in `RpcPeer` only covers the caller's microtask continuation. If a caller does more async I/O after `await peer.request()` before it registers its state, later messages can still reach their handlers first. Adapters must register state synchronously after the await.
- Adapter contract (Tasks 5-6): every prompt the adapter accepted gets exactly one `turn.end`. On Stop, exit or startup failure, the running turn ends first, then each dropped queued prompt gets `turn.end {ok:false, interrupted:true}`. Open gaps:
  - `SessionManager` saves a queued prompt as a delivered user message before the CLI receives it. Dropped prompts therefore stay in the history.
  - The agy adapter kills only the agy PID on forced shutdown. A child shell that agy leaves running can outlive it.
  - Neither adapter caps buffered assistant text or in-progress tool output.
  - The agy composer still shows the requested model and effort when agy rejects them and falls back to its defaults. A notice is shown.
  - Codex: the `mode` emit in `markTurnStarted` is dead code. The manager confirms the mode from the `setPermissionMode` promise.
  - The agy test `stdout closing while process lives...` runs on POSIX only. On Windows a live child cannot close its own stdout pipe.
- The circular-junction test in `resolveBinary.test.ts` falls back to a simulated realpath when the OS refuses to create a junction (sandbox). It covers real junctions only where creating them is allowed.

- Re-record Codex turn fixtures with a real account once credits are back: `new-thread`, `command-approval-accept`, `command-approval-decline`, `file-change-approval`, `accept-for-session`, `interrupt`, `resume` (all marked `"synthetic": true`; generator `core/scripts/synth-codex-fixtures.ts`), and add `user-input` if `item/tool/requestUserInput` can be provoked. Unverified until then: which approval requests 0.172 sends (v2 vs legacy), `serverRequest/resolved` timing, `turn/interrupt` result and final status, steer response, `thread/settings/updated`, `acceptForSession` persistence. Run `PROBE_MODEL=gpt-6-luna PROBE_EFFORT=low npx tsx core/scripts/probe-codex-app-server.ts <rawDir> <scenario>`, then `redact-fixture.ts <rawDir> <dir> codex`.

## Deferred from phase 2

- Not probed against the real CLI: one `result` per queued prompt, and whether `interrupt` drops queued prompts (`still_queued` in the interrupt response is unused). A miscount heals via output-while-idle or a second Stop.
- UI does not mark `undelivered` user items; pre-fix DB rows have no `undelivered` flag.
- Git history of `v2`/`main` before `4186e97` still contains a real session UUID and a random temp-dir suffix in split fixture deltas (not credentials). User decided on 2026-11-30 to keep the history as is (no force push); current fixtures are clean.

- Claude adapter: `close()`/kill terminates only the `claude` process; its own children rely on the core Job Object. A grandchild (e.g. a Bash tool process) therefore survives End/Restart of its session until the app quits (review A14; fix = one Job Object per session or a process-tree kill).

## Deferred from the phase 1 review

- Window title is the literal "Agent Dashboard" (`ui/index.html`); `APP_NAME` is `agent-dashboard`. Add a display-name constant.
- Bridge consent is enforced only in the renderer; a native confirmation in main was suggested.
- Untested branches (no unit harness for main/preload): fail-closed on `job.assign` failure, abort during first start, shutdown kill path, recovery ordering. The e2e suite covers only the happy paths and core crash/reconnect.
- More e2e flows: Terminal paging, settings/language switch, bridge toggle, descendant CLI process kill check.
- Bridge recovery after a crash is skipped if the core PID is reused before it runs, or if core dies before writing its lock.
- Turning the bridge on broadcasts `false` first, then `true` after install (switch flickers).
- `runUnbridge` messages in `core/src/bridge/statusline.ts` are still Turkish.
- `npm run dev` with the dev-only CSP plugin (`electron.vite.config.ts`) is untested.
- tsconfig split per target, vitest `environmentMatchGlobs` deprecation, Turkish plural handling.

## Later phases (each needs its own plan first)

2 Claude control · 3 Codex + agy control · 4 workspace tabs + hand-off · 5 MCP + roles + approval modes · 6 docking layout · 7 office scene · 8 office editor + assets · 9 terminal, wizard, notifications, polish · 10 distribution.

## Deferred from v1 (revisit while porting)

Statusline bridge edge cases (`core/src/bridge/statusline.ts`), accepted for v1:
- Two checkouts use separate locks for the same `statusline.ps1`, so both can claim ownership.
- The foreign-owner liveness check uses only the PID; Windows PID reuse can block install or recovery.
- A BOM-less script embeds the outDir as raw UTF-8; non-ASCII paths may break under the PowerShell 5.1 legacy code page.
- Marker detection also matches marker lines inside PowerShell here-strings.
- An editor save between the expected-byte check and the rename can be overwritten on uninstall.
- Lock takeover races (stale-lock skip, concurrent release, claim-generation exhaustion, leftover claim file). Option: replace the file lock with single-instance (Electron lock) + an unbridge-only lock.

Obsolete after phase 1 Task 2 (the WS server is removed): WS Origin parsing, port 4317 `EADDRINUSE` handling, two in-process servers calling `process.exit`.

Still relevant for `CoreHub` and the store:
- `older` page requests carry no reset generation; a reset plus many appends between request and handling can skip lines inside `CoreHub` (the client side is fixed in `coreStore`).
- A same-length agy payload edit is detected only if another signature field changes.
