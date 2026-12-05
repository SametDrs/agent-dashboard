# BACKLOG — where we are

## Now

- Phase 9 Task 7 implemented (uncommitted): `APP_DISPLAY_NAME` (window title, `document.title`, tray tooltip), English `runUnbridge` messages, bridge switch stays on with "Installing…" until core confirms (a second off snapshot = failed install), motion only through `--motion-*` tokens (new `pulse`/`blink`/`bob`/`float`, audit `rawDurations`), `prefers-reduced-motion` zeroes transitions/animations and the office elevator defaults off, sticky Allow/Deny bar in approval cards (reachable without scrolling at 760x500, shots assertion), small tr terminal copy fix. Pending: review. Next is Task 8 (e2e, shots, docs, phase end).
- Phase 9 Task 6 implemented (uncommitted): background OS notifications (approval, subagent done/failed, stuck) with per-kind toggles in Settings > Notifications, tray icon with badge + Show/Quit menu, taskbar overlay dot, `APP_ID`. Pending: review, `settings-notifications` shots (en-dark/tr-dark/en-light), and the manual built-app check (minimize, approval with a fake CLI, notification + tray badge, click opens the chat). Task 5 visual checks and review, the two Task 4 reviews and Task 3 visual and clipboard checks are still pending. Next is Task 7 (polish).

- Phase 1 done: Tasks 1-10, phase-end review and its fixes are committed; `v2` is fast-forwarded to `main`.
- Phase 2 plan written: `docs/superpowers/plans/2026-11-30-v2-phase2-claude-control.md`.
- Phase 2 Tasks 1-4 done (probe + fixtures; zod protocol schemas + NDJSON reader; `ProviderAdapter` + Claude adapter + binary resolver + fake CLI). Task 3 passed a Neon high diff review (all findings fixed). Task 4: controlled-session store in `app.db`. Task 5: `SessionManager` + hub protocol + `claudePath` setting (written by coder-critical; Neon high diff review, all findings fixed). Next: phase 2 Task 6 (renderer: new session dialog, chat view, composer).
- Phase 2 Tasks 6-8 done (renderer, approval cards, e2e control flow).
- Phase 2 done: branch review (reviewer-critical + Neon high) and two fix rounds committed, manual smoke with the real `claude` passed, `v2` fast-forwarded to `main`. Next: write the phase 3 plan (spec `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md`).
- Phase 3 plan written (`docs/superpowers/plans/2026-11-30-v2-phase3-codex-agy-control.md`). Phase 3 Task 1 done (Codex app-server probe, pinned bindings, fixtures, research doc); Codex quota ran out after 1 turn, so the turn fixtures are synthetic. Phase 3 Task 2 done (agy ACP probe, fixtures `core/test/fixtures/agy-acp/`, research doc; 9 of 10 agy turns). Next: phase 3 Task 3 (provider-neutral core).
- Phase 3 Task 3 done (provider-neutral core: `ProviderCapabilities`, `NeedsRestartError`, `cli-not-found`/`unsupported`, `providers` snapshot/message, native_id '' rule, `codexPath`/`agyPath`, Claude `approval.cancelled` + normalized questions).
- Phase 3 Task 4 done (`7dd8cc2`), and its review findings are fixed. The fixes went through two Neon high review rounds and are committed with this update. Next is phase 3 Task 5 (Codex adapter), then Tasks 6-8 and the phase end.
- Phase 3 Tasks 5-7 done and merged into `v2`: Codex app-server adapter (`core/src/providers/codex/`), agy ACP adapter (`core/src/providers/agy/`), and the codex/agy control UI. They were built in parallel git worktrees (`p3-t5`, `p3-t6`, `p3-t7`). Phase 3 Task 8 done (`e2e/control-multi.spec.ts`). Next is the phase end: manual smoke with the real CLIs, branch review, `git push origin v2:main`.
- Phase 3 done (2026-12-02): branch review (Neon high partial + reviewer-critical, two rounds), four Codex Sol fix rounds, real-CLI smoke with Codex and agy passed, `v2` fast-forwarded to `main`. Next: write the phase 4 plan (workspace tabs + hand-off).
- Phase 4 plan written (`docs/superpowers/plans/2026-12-02-v2-phase4-workspaces-handoff.md`, 12 tasks): workspaces, history, hand-off, external session resume/hand-off, automatic self hand-off, git diff summary. Only `/role` is deferred to phase 5. Phase 4 Tasks 1-6 done (workspace storage, schema v4, workspace commands, history + reopen, workspace top bar, history UI, hand-off fallback summary + edited files + git diff summary). Task 7 done (live hand-off and target session creation). Task 8 done (composer hand-off, `/handoff`, `/new`). Task 9 done (external session liveness, resume and hand-off in core). Task 10 done (external session resume/hand-off UI, confirmation dialog, reader deduplication). Task 12 done (e2e for workspaces, history, hand-off, external sessions and self hand-off).
- Phase 4 done (2026-12-03): phase-end review (two rounds, Codex Sol fixes), real-CLI smoke with Codex and agy passed (start, file write, deny, stop, model switch, relaunch + resume), `v2` fast-forwarded to `main`. Phase 5 plan written (2026-12-03): `docs/superpowers/plans/2026-12-03-v2-phase5-mcp-roles.md`, 10 tasks. Task 1 done (2026-12-04): per-session MCP verified on all three CLIs. Task 2 done (2026-12-04): authenticated loopback MCP transport. Task 3 done (2026-12-04): roles, v5 migration, provider/spawn settings, `ctlRole*`. Task 4 done (2026-12-04): provider MCP injection, exact-tool auto-approval, instructions. Task 5 done (2026-12-04): child sessions, v6 `agent_runs` (review in parallel). Task 6 done (2026-12-04): spawn reservations + approval (two blind reviews in parallel). Task 5 and Task 6 review fixes done. Task 7 done (2026-12-04): Dashboard MCP tools (two blind reviews in parallel). Task 8 done (2026-12-04): roles UI (single review in parallel). Task 7 and Task 8 review fixes done (838e2b4, 28f281f). Task 9 done (2026-12-04): separate worktrees and explicit change review; two blind reviews done. Task 10 done (2026-12-04): fake-CLI e2e for MCP delegation (36 e2e passed). Task 9 review fixes done; full vitest 1432 passed, e2e 36 passed. Phase 5 done (2026-12-04): real-CLI smoke passed (Claude→Codex worktree coder + merge, Codex→agy researcher, agy→Claude scout), `v2` fast-forwarded to `main`. Phase 6 plan written (2026-12-04): `docs/superpowers/plans/2026-12-04-v2-phase6-layout.md`, 6 tasks (dockview layouts). Task 1 done (2026-12-04): phase 5 smoke follow-ups (worktree reader sessions carry `agentRunId` and sit under the child tree, core sends `Workspace.worktreeAvailable`, worktree review splits attributed and shell/unassigned changes with a note). Task 2 done (2026-12-04): layout storage in core (schema v8 `layouts`, `layout.current`, `ctlLayout*`). Task 3 done (2026-12-04): dockview 8.11.1, panel registry, Mixed/Office/Simple templates, `sanitizeLayout`. Task 4 done (2026-12-04): main area in dockview panels (portals), PendingBadge reveals Chat, child chip in WorkspaceBar (review in parallel: 1 high, 5 medium, 6 low). Task 5 done (2026-12-04): layout menu, saved layouts, debounced current-layout persistence, restore with Mixed fallback. Task 4 review fixes done (2026-12-05). Task 6 done (2026-12-05): `e2e/layout.spec.ts` written, not run. Phase-end review done (2026-12-05, two fix rounds); full vitest 1509 passed (4 skipped), `tsc -b` and build clean. E2E passed (2026-12-05, 42 passed, 5 skipped). Next: manual Windows smoke in a disposable profile (templates, drag/split/tab/close, save/load/rename/delete, relaunch restore, approval with Chat closed, both languages), then fast-forward `v2` to `main`. Open: verify on the real Codex CLI that `AD_CODEX_DASHBOARD_MCP_TOKEN` is not inherited by shell commands and the literal `_meta.codex_approval_kind` value; probe the agy permission request shape for a server identity. Full vitest + e2e run at phase end (Samet: tests at the end; e2e only with his approval).
- Routing (user, 2026-12-02): Codex is back in rotation, but Astra runs at medium effort at most. Codex (Sol) does the main coding, agy (Neon/Hydrogen) does reviews and simple work, and Claude subagents handle critical work.
- Phase 6.5 (UI fixes) plan approved (2026-12-05): `docs/superpowers/plans/2026-12-05-v2-phase6_5-ui-fixes.md`, 7 tasks. Task 1 done (2026-12-05): screenshot harness (`npm run shots`, 7 scenes x 2 sizes x 2 languages, `shots/index.json`). Task 2 done (2026-12-05): model list probe; live list for Codex and Claude, cache only for agy (its `session/new` creates a conversation file). Task 3 done (2026-12-05): `ModelCatalog` + `ctlModelList` (two reviews in parallel with Task 4); review fixes done (87ba6c8). Task 4 done (2026-12-05): model combobox in New session for every provider (source hint, refresh, effort narrowing). Task 5 done (2026-12-05): compact limits in the sidebar, top bar one row (header 315 → 86 px at 1000x700). Task 4 and Task 5 review fixes done (b2b038b, 2021cee). Task 6 done (2026-12-05): `sidebarFolders` filter with workspace fallback. Task 7 done (2026-12-05): `e2e/ui-fixes.spec.ts` written, not run. Task 6 review fixes done. Phase-end checks (2026-12-05): full vitest 1572 passed (4 skipped), `tsc -b`, build and shots clean; e2e 45 passed, 5 skipped (after spec updates). Final shots compared with the Task 1 baseline. Next: Samet's manual Windows smoke (model picker per provider, sidebar limits, folder filter + relaunch, both languages), then fast-forward `v2` to `main`; then the visual design phase. UI tasks (4-6) are done only after the shots are reviewed.
- Phase 7 (office scene, live state) plan written (2026-12-05): `docs/superpowers/plans/2026-12-05-v2-phase7-office-scene.md`, 6 tasks, started without waiting for the phase 6.5 smoke (Samet asked). `main` is fast-forwarded to `5e6b6af` (phase 6.5 head) after that smoke, not to the phase 7 head. Tasks 1-5 done (atlas, floor template, actors, seat rules, pathfinding + sim, office panel, floor strip + workspace sync + elevator) + fix round 1 and the Task 4 review fixes. Codex ran out of credits during Task 5 (2026-12-05); Samet allowed Claude models freely, Task 5 finished by a Claude Opus coder. Phase 7 done (Tasks 1-6 + review fixes; phase-end checks green). Next: Samet's manual smoke of phase 6.5 and phase 7; then phase 8 or the visual design phase (Samet picks the order). Known: at 760x500 the stacked layout puts the dock below the fold (pre-existing, not office-specific).
- Phase 8 (office editor + assets) plan written (2026-12-05): `docs/superpowers/plans/2026-12-05-v2-phase8-office-editor.md`, 7 tasks. Samet approved all remaining phase plans in advance and asked to run them back to back (phase 8, visual design, phase 9, phase 10); manual smokes wait for him. Task 1 done (2026-12-05): atlas v2 (furniture catalog, paints, rotated desk/sofa sprites, seated frames, `furniture.ts`). Task 2 done (2026-12-05): office layout storage in core (schema v9 `office_layouts`, `officeLayoutSchema`, `ctlOffice*`, `officeLayout` broadcast; two reviews pending). Task 3 done (2026-12-05): `layout.ts` (`templateLayout`, `buildFloor`, `validateLayout`), saved layouts in the office panel (corrupt notice, per-floor load), seat facing + monitor tile, paints and layered furniture in render, appearance overrides; Task 1 review fixes done in the same round (uncommitted, manager commits; review pending). Task 4 done (2026-12-05): `ui/src/office/editModel.ts` (pure edit reducer, undo/redo, strokes, `canPlace`, `isDirty`); Task 2 review fixes done (workspace lookup inside the try, appearances count before parsing, stronger hub and repo tests, CONST wording). Task 5 done (2026-12-05): editor mode (`OfficeEditor`, `editorState` drafts, canvas tools, palette, keyboard, save/reset/cancel, `office-editor` shot scene) + Task 3 review fixes (review pending). Task 6 done (2026-12-05): `EditorInspector` (desk Used by select, characters per main/role, localized issues list, blocking count next to Save, hidden furniture list) + Task 4 review fixes (uncommitted, manager commits and runs shots; review pending). Task 7 done (2026-12-05): `e2e/office-editor.spec.ts` (6 tests, passed), docs, Task 6 review fixes. Phase 8 done (phase-end full vitest, e2e and shots run by the manager).
- Visual design phase plan written (2026-12-05): `docs/superpowers/plans/2026-12-05-v2-phase-design.md`, 7 tasks (tokens + contrast test, theme setting, colors/fonts through tokens, base components, screens, chrome/dock/responsive, e2e + docs). Task 1 done (2026-12-05): `ui/src/theme/tokens.ts` (one token source, dark + light, `CONTRAST_PAIRS`, `contrastRatio`, `tokensCss`), generated `tokens.css` (`npm run tokens`), `styles.css` `:root` removed (legacy aliases in `tokens.css` until Task 3); review pending. Task 2 done (2026-12-05): `ServerSettings.theme` (`system|dark|light`, default `system`), `applyTheme`/`cachedTheme`/`useAppliedTheme` (`ad.theme` cache before first render), Settings Appearance > Theme select, shots matrix en-dark/tr-dark/en-light (`-light` suffix, `SHOTS_THEMES`), `settings-appearance` scene; review pending. Task 3 done (2026-12-05): `styles.css` and `.tsx` colors through `--color-*` tokens (CSS audit `cssAudit.ts` + `styles.test.ts`), legacy alias block removed, UI font for interface text and mono only for the pinned selectors and `.mono` (ids, paths, model ids), Task 1 review fixes (more contrast pairs, translucent pairs need `over`); review pending. Task 4 done (2026-12-05): base component styles (`.btn` variants, one field rule, shared `.tabs`/`.ttabs`, `.chip` metrics + status variants, global `:focus-visible` ring, radii through `--radius-*`), `EmptyState`/`ErrorNote` (`ui/src/components/ui/State.tsx`) in DockHost and PlaceholderPanel, audits `outlineRemovals`/`rawRadii`; Task 2 review fixes (`ad.theme` caches the preference, `system` resolved via matchMedia at startup; main `set-theme` IPC syncs `nativeTheme.themeSource`, window background and `userData/window-theme.json`; theme select without duplicate aria-label; empty `SHOTS_THEMES` = unset); review pending. Task 5 done (2026-12-05): screens restyled with the shared primitives (`ErrorNote` for chat/composer, approval, new session, layout menu, history, worktree review and office editor errors; `EmptyState` for limits without data and the empty session grid; Allow primary / Deny danger, Send primary / Stop danger; approval warning tint + border; provider picker color only on border and mascot; settings `100dvh` and section headings; unified list-row hover/selected tokens for `.sess`, `.history-entry`, `.role-list>li`) + Task 3 review fixes (full CSS named-color list and color functions in the raw-color audit, raw-color audit on ts/tsx string literals, dark `text-muted` #a3aabb); review pending. Task 6 done (2026-12-05): panel chrome, explicit dockview token theme (`dockview-theme-ad`, light dock fixed), short-height density, rail at <= 900 px with Sessions overlay, Workspace menu (Recent folders / History / Rename / Archive), `.pendbadge` in the top bar, shots `dockTop` + all-scene overflow checks, `sidebar-rail` scene; review-d4 findings 5-7 fixed. Review fixes d5/d6a/d6b done (2026-12-05, uncommitted; one pending badge, `.app` inert behind every modal, rail overlay as modal dialog, workspace menu focus, TS-scanner raw-color audit, stronger shots dock/header checks). Task 7 done (2026-12-05): `e2e/design.spec.ts` (theme survives relaunch, system theme follows `nativeTheme`, pending approval visible with the rail at 760x500, focus ring on top bar controls in both themes, workspace menu by keyboard), chat message list keeps `min-height: 4.5rem` with a pending approval (shots `chatLogHeight` >= 70 px; approval details capped at `min(200px, 22vh)`), docs (spec §6.9 note, CLAUDE.md, CONST). **Design phase done** (phase-end checks green, see BACKLOGLOG).
- Phase 9 plan: `docs/superpowers/plans/2026-12-05-v2-phase-9.md` (b50eb08; terminal, wizard, notifications, polish; it reads the design tokens).
- Phase 9 Task 2 (`6a74423`): both terminal manager reviews completed and findings addressed in `978d848`.
- Phase 9 Task 4 uses a frozen setup table for all three providers. Detection and setup are available before a provider is enabled.
- Phase 9 Task 5 adds the English and Turkish wizard, Settings and New session entry points, and three isolated setup screenshot scenes.
- Phase 9 Task 1 review findings fixed (2026-12-05). Task 3 surfaces `terminal-unavailable` in both terminal views.
- Phase 9 Task 1 done (1996a89): node-pty 1.1.0 + @xterm/xterm 6.0.0 + @xterm/addon-fit 0.11.0 pinned (MIT, N-API prebuilt, no compiler), `core/src/terminal/pty.ts` (`loadPty`), `probe-pty.ts`, `probe-cli-setup.ts`, research doc with probed version/status outputs. Install and sign-in commands verified from official docs; minimum versions not documented by vendors (app minimums = CONST probe versions). Phase 10: `asarUnpack` node-pty native files. Samet's design phase smoke (both themes, System switch, 760x500 rail, workspace menu, both languages) waits for him. Known: at 760x500 a pending approval card shows its title and path but the Allow row needs a scroll inside the approval list (pre-existing; the panel is too short for header + list + card + composer).
- Next: Samet's manual smokes (phase 6.5, phase 7, phase 8: edit, paint, desk ↔ role, save, relaunch, reset, both languages); the visual design phase runs without waiting for them, then phase 9, then phase 10. Open: asset pack search (CC0-like license that allows modification and redistribution); our generator art stays until then.
- Blockers: none.

## Phase 6 manual smoke (2026-12-05)

- Passed: templates, drag/split/tab/close, saved layouts, language switch. Relaunch restore passed.
- Fixed (2026-12-05, see BACKLOGLOG): composer menu portal, New session wrap, session cards, chip mascot, limits "No data yet" + agy startup poll. E2E `control-multi` + `layout` rerun: 29 passed. Phase 6 done; `v2` fast-forwarded to `main`. Next: small phase (screenshot harness first, then model picker for Codex/agy, limits in the sidebar, sidebar filtered by selected folders), then the design phase. Original bug list:
  - Composer `⋯` menu text still overlaps the neighbouring panel (f39b204 moved it right; it must stay inside the Chat panel or render in a portal).
  - New session card: large box buttons squeezed to the right, layout shifts.
  - Active session cards do not resize with their panel.
  - Limits panel: Claude and agy limits are empty right after startup (check whether this is new in phase 6).
- Feature requests (Samet, 2026-12-05), not phase 6 scope:
  - New session: model picker list for Codex and agy (only Claude has one; others need typing).
  - Move the limit cards from the top bar into the left sidebar, small and stacked.
  - Sidebar shows only sessions from the folders selected in Settings.
  - General visual redesign: its own phase (before phase 9 polish), planned separately.
- Process (Samet, 2026-12-05): UI-building agents need eyes. Add a screenshot harness (Playwright + Electron against `out/`, disposable profile, fixture data, a few panel sizes and both languages) that writes PNGs; UI tasks must look at their screenshots before reporting done, and the manager reviews them too (Codex `-i <png>`, Claude reads PNGs). Build it first in the next phase.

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

## Deferred from phase 4

- Review cap reached (2 rounds); open findings from the last verification review:
  - (medium) `core/src/sessions/handoffSummary.ts` isolated git diff blanks repo/global/system config, so `core.autocrlf`, `core.filemode`, `core.symlinks`, `core.ignorecase`, `core.precomposeunicode` reset to defaults. On Windows, stat-dirty CRLF files or mode/symlink entries can show spurious diff stats in the hand-off summary. Fix: carry an allowlist of safe `core.*` values from the repo probe via `-c`. Also check Git < 2.31 (`--path-format=absolute`, `GIT_CONFIG_GLOBAL`).
  - (medium) `core/src/watcher.ts` external snapshot swallows non-`ENOENT` errors on the `-wal` stat and never stats `-journal`; a foreign agy write can then look older than our end time and be classified as a prior own write. Fix: only ignore `ENOENT`, otherwise mark liveness unknown; include `-journal` mtime.
  - (low) `core/src/sessions/manager.ts` own-write exclusion uses `mtime <= endedAt`; coarse mtime (FAT/SMB) or clock steps can hide a post-end foreign write. Use `<` or a granularity margin.
  - (low) `core/src/workspaces/path.ts` `localTranscriptCwd` still lets `\Device\…`, `\DosDevices\…`, `\Global??\…`, bare `\??` and drive-relative `C:foo` through (spawn cwd is still blocked by `normalizeWorkspacePath`).
  - (low) `core/src/workspaces/repo.ts` upsert sets `archived = 0`, so a hand-off/resume finishing after the user archived the workspace silently un-archives it.
- The real-CLI smoke covers Codex and agy only; hand-off/workspace flows are covered by fake-CLI e2e, not by a real-CLI run.

## Deferred from phase 3

- `RpcPeer` (`core/src/providers/jsonrpc.ts`) has no backpressure. Each settled response costs one `setImmediate` turn, so a CLI that sends responses faster than that grows the inbox without limit.
- The post-response pause in `RpcPeer` only covers the caller's microtask continuation. If a caller does more async I/O after `await peer.request()` before it registers its state, later messages can still reach their handlers first. Adapters must register state synchronously after the await.
- Adapter contract (Tasks 5-6): every prompt the adapter accepted gets exactly one `turn.end`. On Stop, exit or startup failure, the running turn ends first, then each dropped queued prompt gets `turn.end {ok:false, interrupted:true}`. Open gaps:
  - The agy test `stdout closing while process lives...` runs on POSIX only. On Windows a live child cannot close its own stdout pipe.
  - POSIX: CLIs run in their own process group, which is killed on close and on unexpected exit. If the core process itself crashes, the descendants are not cleaned up (Windows is covered by the Job Object).
  - agy permission requests that offer only `allow_always`: a one-time Allow answers `cancelled` and shows a notice. agy has no session-scoped option and `allowSession` is off for agy, so the dashboard cannot grant such a tool. Decide in a later phase whether to offer an explicit "Allow always" button.
  - Codex review R1 (Stop before `thread/start` replies) was not reproduced by the fixer; existing tests show unsent prompts end locally. Not checked against the real CLI.
- Real-CLI smoke (2026-12-02): Codex `workspace-write` makes `%TEMP%` writable, so writes to the parent of a temp cwd ask nothing. Use a network command to provoke a Codex approval.
- The circular-junction test in `resolveBinary.test.ts` falls back to a simulated realpath when the OS refuses to create a junction (sandbox). It covers real junctions only where creating them is allowed.

- Re-record Codex turn fixtures with a real account once credits are back: `new-thread`, `command-approval-accept`, `command-approval-decline`, `file-change-approval`, `accept-for-session`, `interrupt`, `resume` (all marked `"synthetic": true`; generator `core/scripts/synth-codex-fixtures.ts`), and add `user-input` if `item/tool/requestUserInput` can be provoked. Unverified until then: which approval requests 0.172 sends (v2 vs legacy), `serverRequest/resolved` timing, `turn/interrupt` result and final status, steer response, `thread/settings/updated`, `acceptForSession` persistence. Run `PROBE_MODEL=gpt-6-luna PROBE_EFFORT=low npx tsx core/scripts/probe-codex-app-server.ts <rawDir> <scenario>`, then `redact-fixture.ts <rawDir> <dir> codex`.

## Deferred from phase 2

- Not probed against the real CLI: one `result` per queued prompt, and whether `interrupt` drops queued prompts (`still_queued` in the interrupt response is unused). A miscount heals via output-while-idle or a second Stop.
- Pre-fix DB rows have no `undelivered` flag (the UI now marks flagged items as "Not delivered").
- Git history of `v2`/`main` before `4186e97` still contains a real session UUID and a random temp-dir suffix in split fixture deltas (not credentials). User decided on 2026-11-30 to keep the history as is (no force push); current fixtures are clean.


## Deferred from the phase 1 review

- Bridge consent is enforced only in the renderer; a native confirmation in main was suggested.
- Untested branches (no unit harness for main/preload): fail-closed on `job.assign` failure, abort during first start, shutdown kill path, recovery ordering. The e2e suite covers only the happy paths and core crash/reconnect.
- More e2e flows: Terminal paging, settings/language switch, bridge toggle, descendant CLI process kill check.
- Bridge recovery after a crash is skipped if the core PID is reused before it runs, or if core dies before writing its lock.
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
- Low (phase 4 Task 5 review): `WorkspaceHistory` loses focus restoration if its `workspace` prop changes while it stays mounted. Not reachable from `App.tsx` today (background is `inert`).
- Decided 2026-12-03 (user: keep for now; phase 4 Task 7): live hand-off capture runs only for Codex (turn ids filter stale events). Claude and agy always use the transcript fallback because their event streams cannot reliably mark where the capture turn starts and ends (stale aborted results, missing `message_start` on error results, trailing ACP chunks). Possible later work: per-prompt correlation for Claude/agy.
- Low (phase 4 Task 7 review): a throw while dispatching the hand-off in `handoff()` calls `cancelHandoff`, which clears `handoffTurn` without interrupting an already sent Codex capture turn; that turn then finishes as a normal turn.
- Flaky e2e (seen once during phase 4 Task 8): `e2e/control-multi.spec.ts` › agy › restart resumes as controlled without duplicating chat items failed once and passed on rerun.
- Medium (phase 4 Task 9 final check): a confirmed external resume that joins a pending unconfirmed Windows process check can take up to ~16 s (two 8 s checks), longer than the renderer's 15 s request timeout; the UI shows a timeout although the session is created. Needs two overlapping requests (two windows or a double click).
- Low (phase 4 Task 9 final check): on abort, the process listing settles before the killed child closes, so `closeAll()` no longer waits for that child to exit.
- Note (phase 4 Task 9): on Windows every external Claude resume may wait for a PowerShell process listing (up to 8 s); `wmic.exe` is not used (removed on current Windows 11).
- Unverified (phase 4 Task 11): self hand-off for Claude assumes a missing conversation is reported before `system/init` or the first successful turn (stderr on exit, or an `is_error` result). The real CLI ordering for `--resume <missing-id>` was not checked; confirm in the phase-end real-CLI smoke.
- Test flake risk (phase 4 Task 12): the stopped-Claude direct resume e2e depends on the host process scan (`hasForeignSessionProcess`); an unrelated inaccessible `node`/`claude`/`codex`/`agy` process or a slow `Get-CimInstance` turns it into `confirm-required` and the test fails. Decide whether e2e should inject a process-scan stub.
