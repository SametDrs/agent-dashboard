# BACKLOGLOG — work log

Newest first. One entry per finished task: date, task, commit, writer/reviewer, tests, notes.

## 2026-12-05 — Phase 7 fix round 2 + phase end

- Task 5 review fixes (writer Claude Opus high coder): elevator slide animates `.office-viewport` inside the clipped stage (no scrollbar, no scale flip); outside dismissal no longer calls `preventDefault`, focus returns to the opener after the click only when it fell to `body`; compact strip badge shows only the count as a round badge (full text stays in `aria-label`); shots wait for `data-settled` after every resize; new `ui/src/office/prefs.test.ts`; e2e case for a mounted but background office tab (frames stop, resume when shown).
- Phase-end checks: `npx vitest run` 84 files, 1682 passed, 4 skipped; `npx tsc -b` clean; `npm run shots` 2 passed (office shots checked: round "1" badge in the compact strip, seated characters, lounge); `npm run e2e` 50 passed, 5 skipped.

## 2026-12-05 — Phase 7 Task 6: office e2e + docs

- `e2e/office.spec.ts` (character for a started session, real canvas click on the approval bubble opens the approval card, floor strip switch and back, closed panel stops drawing via `data-frames`); spec §6.8 note (floors from `floorTemplate`, saved layouts + editor in phase 8); `CONST.md` office facts. Writer Claude Sonnet (high) coder.
- Tests: `npm run build && npx playwright test e2e/office.spec.ts` 4 passed. The hidden-but-mounted panel path is not covered yet (fix round).
- Task 5 review (Claude Opus medium): 1 medium (elevator slide adds a scrollbar and flips the scale for 400 ms), 4 low (focus restore after outside click, compact badge text cut, shots settle wait only once, no prefs parse-error tests). All 15 Task 4 findings verified fixed.

## 2026-12-05 — Phase 7 Task 5: floor strip, workspace sync, elevator (+ Task 4 review fixes)

- `ui/src/office/FloorStrip.tsx`, `prefs.ts` (`ad-office`, elevator on by default), `pickWorkspace(id, { revealChat })`, `DockView.officeElevator`, Settings "Appearance" → "Elevator animation", strip initials below 520 px, height-capped drawer that follows its actor; Task 4 review fixes (atlas load error + retry, sim kept when desks are unchanged, wake only on this floor's changes, frame delta cap, native agents of role sessions shown, DPR listener, Escape anywhere in the panel, focus return, monitor hit area, hint hidden while actors leave, 4 fps typing redraw, shots wait on `data-settled`). New `office-floors` shots scene.
- Writers: Codex Sol high started it and ran out of credits mid-way ("Your workspace is out of credits"); Claude Opus (high) coder finished it. Manager removed a shots wait on `document.getAnimations()` (never 0 because of looping CSS animations).
- Tests: focused vitest 474 passed (27 files); `tsc -b` clean; shots `office` + `office-floors` checked (strip, badge, no floor switch on approval). Minor: the compact strip badge text is cut ("1 on…").

## 2026-12-05 — Phase 7 fix round 1 (Task 3 review + office shots)

- `sim.ts`: catch-up capped at 1 s, new actors start fresh, occupants keep their tiles, leaving actors capped at 16, initial facing from the path; `OfficeSim.nextEventIn()` + panel wake-up timer for scheduled idle moves; `parseAtlas` image size required; scale = integer from 2x, quarter steps below (1.75x at 1400x900); seated actors drawn on the chair facing the monitor. Writer Codex Sol high.
- Tests: focused vitest 244 passed; `tsc -b` clean; shots `office` re-checked.
- Task 4 review (Astra medium): 1 high (atlas load failure blanks the canvas for good), 11 medium, 4 low. Fixed together with Task 5.

## 2026-12-05 — Phase 7 Task 4: office panel (+ Task 2 review fixes)

- Writer Codex Sol high; review Codex Astra medium in parallel with the fix round. Manager fixed the `office` shots scene (role name `Reviewer` clashed with the default `reviewer` role → `Summarizer`).
- Codex implemented the office canvas, actor drawer, chat/diff/approval actions and accessibility in English and Turkish. The draw loop pauses when hidden, sleeps when still, and publishes `data-frames` for e2e. Task 2 now uses explicit provider enablement and chooses appearances from the supplied atlas keys. Approval priority and desk turnover have regression tests.
- Focused Vitest run passed all 231 tests. `npx tsc -b` passed. Shots `office` (3 sizes x 2 languages) checked: scene, bubble, lounge idle actor and drawer work; the floor renders at scale 1 (too small) and the 760x500 stacked layout hides the dock below the fold.

- Task 3 review (Astra medium): 2 high (tick replays the whole elapsed interval; no wake-up for scheduled idle moves once the loop sleeps), 4 medium, 1 low. Fixed in the next round.

## 2026-12-05 — Phase 7 Task 3: pathfinding + sim (+ Task 1 review fixes)

- `ui/src/office/sim.ts`: `findPath` (BFS), `OfficeSim` (fixed 50 ms step, seeded RNG, door entry/exit, idle → lounge, standing overflow placed on distinct free tiles). Task 1 fixes: `parseAtlas` checks rects against the image size, more waiting spots, furniture-footprint and duplicate-roleId tests. Writer Codex Sol high; review Codex Astra medium in parallel with Task 4.
- Tests: `npx vitest run ui/src/office` 48 passed; `npx tsc -b` clean.
- Task 2 review (Astra medium): disabled provider only detected via roles; appearance may be missing from the atlas; weak approval-priority, appearance and stale-seat tests. Fixed together with Task 4.

## 2026-12-05 — Phase 7 Task 2: actors + seat rules

- `ui/src/office/actors.ts` (`deriveActors`: mood from approval/status, finished sessions and done native agents dropped) and `seats.ts` (`assignSeats`: main/spare/role desks, beside-parent for native agents, standing overflow indices past the template's waiting spots, keeps valid previous seats). Writer Codex Sol high; review Codex Astra medium in parallel with Task 3.
- Tests: `npx vitest run ui/src/office` 20 passed; `npx tsc -b` clean.
- Task 1 review (Astra medium): parseAtlas lacks PNG bounds check, only 4 waiting spots, test gaps (furniture footprint, duplicate roleIds, malformed atlas cases). Fixed together with Task 3.

## 2026-12-05 — Phase 7 Task 1: atlas + floor template

- `scripts/gen-office-atlas.mjs` (`npm run office:atlas`, Node built-ins, deterministic bytes) writes `ui/src/office/assets/atlas.png` (240x368) + `atlas.json`; `atlas.ts` (`parseAtlas`), `floor.ts` (`floorTemplate`), `CREDITS`. Writer Codex Sol high; review Codex Astra medium runs in parallel with Task 2.
- Tests: `npx vitest run ui/src/office` 7 passed; `npx tsc -b` clean; regeneration byte-identical. Atlas checked visually (4x).

## 2026-12-05 — Phase 7 plan

- Plan `docs/superpowers/plans/2026-12-05-v2-phase7-office-scene.md` written by Claude (6 tasks: atlas + floor template, actors + seat rules, pathfinding + sim, office panel, floor strip + workspace sync, e2e + docs). Renderer only; no core/DB change in this phase (floor layouts derive from the template; saved layouts are phase 8).
- Phase 7 = spec §8 stage 7 (office scene). The general visual redesign stays a separate phase; Samet picks its order against phase 8.

## 2026-12-05 — Phase 6.5 phase-end e2e

- First run: 16 failed, 29 passed, 5 skipped. No product bug found; specs were outdated: `getByLabel(/^Model/)` matched combobox + listbox; limits are compact rows / "No data yet" in the sidebar; model probe launches of the fake CLIs counted as session launches (probe launches now reported separately, liveness/ID lookups use the session report); singular "1 folder" label. Fixed by Codex Sol high (specs + `core/test/helpers/fakeMcpClient.mjs`).
- Second run: 45 passed, 5 skipped. Samet (2026-12-05): e2e no longer needs his approval; he runs the manual smoke himself.

## 2026-12-05 — Phase 6.5 Task 6 review fixes and phase-end checks

- Reviewer Codex Astra medium, 6 findings, all fixed by Codex Sol high: POSIX root `/` no longer matches UNC paths; backslash in POSIX folder names is not a separator for filtering/dedupe (workspace group keys unchanged); repeated UNC separators and redundant leading POSIX slashes accepted; renderer migrates a legacy `projectsRoot` snapshot (explicit empty list wins); folder-picker button stays on one line (EN/TR shots re-read).
- Full vitest found 2 broken tests in `phase3Review.test.tsx` (`/^Model/` matched several elements after the Task 4 combobox); queries now target the combobox by name (Codex Sol medium). `mcpServer.test.ts` "real MCP lease revocation" failed once under full-suite load and passed 3/3 alone (flaky; watch).
- Full vitest 1572 passed (4 skipped); `tsc -b` clean; build clean; full shots passed.

## 2026-12-05 — Phase 6.5 Task 7: e2e specs

- `e2e/ui-fixes.spec.ts`: Codex models from the fake CLI and start with a picked one; limits in the sidebar with a one-row header at 1000x700; sidebar folder filter survives relaunch. Written by Codex Sol medium; `tsc -b` clean; not run (phase end, Samet's approval).

## 2026-12-05 — Phase 6.5 Task 6: sidebar filtered by selected folders

- `ServerSettings.sidebarFolders` replaces `projectsRoot` (migration in `parseSettings`); renderer `sidebarFilter` (settings → workspace folders → none) filters the sidebar and the All grid; sidebar line shows the source and hidden count and opens Settings; Settings lists, picks, types and removes folders. `rg projectsRoot` leaves only the migration and its test. Hub and coreStore test fixtures updated.
- Shots: settings scene with two synthetic folders; manager read `settings-*` and `start-*`: filter line visible ("All folders" / "2 klasör · 3 gizli"). Note: TR "Klasör ekle" button wraps to two lines at 1000x700 (left for the review round).
- Writer Codex Sol high. Tests: `settings`, `App`, `Settings` 192 passed; `tsc -b` clean; full shots passed.

## 2026-12-05 — Phase 6.5 Task 5 review fixes

- Reviewer Codex Astra medium, 7 findings, all fixed by Codex Sol high: stacked sidebar height capped so the dock keeps space; limits block scrolls internally in short windows (Settings stays visible); Recent folders list bounded; limit cards wait for the first settings snapshot; compact tooltip shows `—` for unknown reset; monospace percent column; long-list test checks computed overflow. Shots gained a 760x500 size (dock height check).
- Manager read `start-760x500-*` and `start-1000x700-*`: no clipping or overflow; at 760x500 the stacked sidebar leaves the session list one row tall and the dock ~170 px (design-phase note).
- Tests: `LimitCards`, `App` 127 passed; `tsc -b` clean; full shots passed.

## 2026-12-05 — Phase 6.5 Task 4 review fixes

- Reviewer Codex Astra medium, 8 findings, all fixed by Codex Sol high: efforts offered are the catalog efforts intersected with what `ctlCreate` accepts (UI only); Enter with nothing highlighted submits; focus leaving the combobox closes it; active option tracked by index; out-of-range cache time is not shown instead of throwing; cache hint says "Saved list" / "Kayıtlı liste"; newsession shots wait for the source hint; unchanged-text test covers trailing space and case.
- Tests: `NewSession`, `App` 147 passed; `tsc -b` clean; newsession shots re-read by the manager.

## 2026-12-05 — Phase 6.5 Task 5: compact limits in the sidebar

- `LimitCards` `variant: 'compact'` (one stacked block per enabled provider; reset/source in `title`; agy refresh kept); `Sidebar` hosts it between the scrolling session list and the footer; top bar loses the limit cards and is one row. Spec §2.7 and §6.9 updated (Samet's decision).
- Shots: `start` headerHeight 86 px at both sizes (Task 1 baseline 315 px at 1000x700, 260 px at 1400x900), no overflow; shots spec asserts header ≤ 15% at 1000x700. Manager read `start-*`: limits visible, list scrolls above them. Note for the design phase: at 1000x700 three no-data blocks leave the session list ~270 px tall; the empty left side of the top bar remains.
- Writer Codex Sol high. Tests: `LimitCards`, `App` 126 passed; `tsc -b` clean; full shots passed.

## 2026-12-05 — Phase 6.5 Task 4: model picker in New session

- `NewSession` asks `ctlModelList` per provider and shows a combobox (Samet chose a combobox over the native datalist, whose popup is invisible in screenshots; "if I don't like it we change it"). Free text is sent as typed; list filtered case-insensitively; keyboard navigation; source hint (CLI / cache / static / none) with a refresh button; stale replies ignored; effort list narrowed to the chosen model's efforts.
- Shots: new `newsession-models` scene (fake Codex with `e2e/fixtures/codex-model-list.ndjson`, 3 synthetic models). Manager reviewed the PNGs: list visible and not clipped in EN/TR at 1000x700 and 1400x900; agy shows "No list available — type a model name".
- Writer Codex Sol high. Tests: `NewSession`, `App` 140 passed; `tsc -b` clean; full shots passed.

## 2026-12-05 — Phase 6.5 Task 3 review fixes

- Reviewers: Codex Astra medium (7 findings) and agy Hydrogen high plan mode (6 findings); 10 distinct, all fixed by Codex Sol high.
- Probe slot is held until the child really exits (kill result respected, `closeAll` waits); stdout EOF without a reply settles at once; a complete reply survives a late close or stream error; Codex value is `model` (fallback `id`); Codex `init` models carry efforts and `isDefault`, and `remember` merges with cached metadata; live and in-flight results are keyed by resolved binary path; spawn `ENOENT` gives `cli-not-found` when no cache; cache write failure keeps the live result, read failure means empty cache; pagination capped at 200 models / 20 pages; efforts follow the `ctlCreate` rule (max 16), bad labels fall back to the value.
- Tests: `modelCatalog`, `hub`, `claudeAdapter`, `codexAdapter`, `sessionManager`, `boundary` 545 passed; `tsc -b` clean.

## 2026-12-05 — Phase 6.5 Task 3: model catalog in core

- `core/src/models/catalog.ts`, `probe.ts`, hub `ctlModelList`, `SessionManager` remembers `init` models; Claude and Codex adapters share their launch helpers with the probe. Writer Codex Sol high. Tests: `modelCatalog`, `hub`, `claudeAdapter`, `codexAdapter`, `boundary` 227 passed; `tsc -b` clean. Reviews run in parallel with Task 4.

## 2026-12-05 — Phase 6.5 Task 2: model list probe

- `core/scripts/probe-model-list.ts` (writer Codex Sol medium), run by the manager against the real CLIs; results in `docs/superpowers/research/2026-12-05-model-list-probe.md`.
- Codex `model/list` 146 ms, 8 models, no file. Claude `initialize` 1.2 s, 14 models, no file. agy has no list command; `session/new` lists 20 models in 3.1 s but creates a conversation `.db` (left in place for Samet to decide). Decision: live probe for Codex and Claude, cache only for agy.

## 2026-12-05 — Phase 6.5 Task 1: screenshot harness

- `e2e/shots/` (`launch.ts`, `scenes.ts`, `shots.spec.ts`), `playwright.shots.config.ts`, `npm run shots` / `shots:only`; `shots/` gitignored; `e2e/zz-smoke-shots.spec.ts` removed. Writer Codex Sol medium (its sandbox could not launch Electron); manager ran `npm run shots`: 2 passed, 28 PNGs + `index.json`, regular e2e discovery does not list the shots spec.
- Baseline (manager read `start-*`, `newsession-*`, `chat-approval-*`): header `headerHeight` 315 px at 1000x700 (45% of the window; the limit cards scroll inside it), 260 px at 1400x900; no page overflow. Codex and agy model field is free text with no list. All three providers are available with the fake CLIs. "All sessions" badge shows 0 while the subtitle says 3 active. At 1000x700 the chat panel is cramped: the approval card scrolls inside a short area. These are inputs for Tasks 4-5 and the design phase.

## 2026-12-05 — Phase 6 manual smoke and fixes

- Samet's Windows smoke (disposable profile): templates, drag/split/tab/close, saved layouts, relaunch restore and language switch passed.
- Bugs found and fixed (writer Codex Sol high, then medium; manager verified with Playwright screenshots at 1400x900 and 1000x700): composer `⋯` menu now renders in a portal on `document.body`, flips inside the viewport and follows its trigger on scroll/resize (`ui/src/components/ComposerMenu.tsx`); New session controls wrap; active session cards follow the dock width; WorkspaceBar session chip mascot no longer overlaps the name. Limits: empty at startup predates phase 6; agy usage now polls as soon as settings allow (resolved agy binary), Claude limits come from the newest statusline that carries quota data, and empty cards show "No data yet".
- Manager fixed a Codex test edit in `core/test/hub.test.ts` (statusline mtime set to 1970 fell out of the recent window).
- Tests: `ui/src` 381 passed; full vitest 1513 passed, 4 skipped, 2 load-related timeouts (`mcpServer`, `sessionManager`) that pass alone (318/318); `tsc -b` and build clean. E2E rerun after the fixes (approved): `control-multi` + `layout` 29 passed. Phase 6 done, `v2` fast-forwarded to `main`.

## 2026-12-05 — Phase 6 e2e run (approved by Samet)

- First run: 40 passed, 2 failed. `layout.spec.ts` assumed a two-child horizontal root, but dockview wraps the split in a single-child vertical branch, and it measured panels before the restored dock had mounted; the manager fixed the spec. `control-multi.spec.ts` showed a real regression: the composer `⋯` menu opened leftward out of the Chat panel under the sidebar; `.cmenu-actions` now anchors left.
- Second run: 42 passed, 5 skipped (real-CLI smoke specs), 0 failed.

## 2026-12-05 — Phase 6 phase-end review, round B (renderer, preload, main)

- Writer: Codex Sol high. Manager kept the preload `pagehide` port close (Codex had removed it) and made the renderer's `pagehide` layout flush a capturing listener so it runs first; the preload test checks send-before-close.
- Quit: main asks the renderer to flush (`FLUSH_LAYOUT` → `LAYOUT_FLUSHED`, 750 ms bound) and closes the window before core shutdown; the renderer also flushes on `beforeunload` and on hidden visibility.
- `sanitizeLayout` repairs size constraints, requires a visible group and drops dangling maximized refs; restore attempts are per connection and a badge reveal before restore is re-applied; `currentLayoutCorrupt`/`layout-corrupt` show `layout.restoreFailed`; unacknowledged writes resend on reconnect; title/viewport-only changes keep the template or saved-layout origin; stale saved ids are cleared without losing the doc; owned readers hide Resume/Hand off and stay under their orphaned run; empty-dock reset applies Mixed; menu errors sit next to their action; stuck children count on the chip; two pending-write e2e cases added (not run).
- Tests: ui + app 382 passed, `tsc -b` clean.

## 2026-12-05 — Phase 6 phase-end review, round A (core)

- Reviewer: Codex Sol high (read-only, whole phase: 2 high, 12 medium, 8 low). Skipped: treating a pruned stored layout as a failed restore (the plan prunes and loads). Fixes in two rounds; round A writer: Codex Sol high.
- Save on an existing layout id updates only the document; Unicode-consistent name fold; `layout-corrupt`/`layout-storage-failed`; snapshot `currentLayoutCorrupt`; every outgoing snapshot links worktree sessions; edit paths resolved against the child cwd (ambiguous → unassigned); Git availability probes ≤ 2 concurrent with 100 ms coalesced broadcasts; `session-owned-by-run` blocks resume/hand-off of owned readers.
- Tests: core + coreStore + App 1269 passed, `tsc -b` clean.

## 2026-12-05 — Phase 6 Task 6: e2e layout spec

- Writer: Codex Sol medium. `e2e/layout.spec.ts` with the plan's four tests; typechecks, not run (phase-end e2e needs Samet's approval). The dockview sash selector and mouse drop are unverified at runtime.

## 2026-12-05 — Phase 6 Task 4 review fixes

- Reviewer: Codex Sol high (read-only, 1 high, 5 medium, 6 low). Writer: Codex Sol high. Skipped: the Child-agents reveal finding (the Task 5 layout menu reopens closed panels) and Diff file selection surviving tab switches (low).
- High fix: `sanitizeLayout` prunes panels whose component binding does not equal the panel id; a failed `fromJSON` rollback reconciles portals, so no duplicate Chat and the empty-dock reset still appears.
- Approval answers (draft and in-flight lock) live in `components/approvalState.ts` above the dock, keyed by session + approval id, pruned when no longer pending. Badge focus runs once; `usePanelVisible` follows re-added panels; hidden Chat skips scroll reads; approvals keep a minimum height (real-window check left for the manual smoke).
- Tests: ui/src/layout + ui/src/components + App + coreStore 349 passed, `tsc -b` clean.

## 2026-12-04 — Phase 6 Task 5: layout menu, saved layouts, restore

- Writer: Codex Sol medium. No separate review (phase-end review covers it).
- `createLayoutPersister` debounces `ctlLayoutSetCurrent` (500 ms, last write wins) and flushes on `pagehide` and before template/saved-layout loads. The first snapshot decides the start layout; a broken doc applies Mixed with toast `layout.restoreFailed` and keeps saved layouts.
- Empty-dock reset and "Reset to template" use the last selected template (Mixed by default).
- Tests: LayoutMenu + coreStore + App + DockHost 150 passed, `tsc -b` clean.

## 2026-12-04 — Phase 6 Task 4: dock host and panel extraction

- Writer: Codex Sol high. Approval path review runs in parallel with Task 5.
- dockview 8.11.1 `createDockview` is a DOM API; `DockHost` renders panels with React portals so they stay in App's tree (`ComposerStateContext` above the dock keeps drafts).
- `reveal(id)` re-adds a closed panel, leaves a maximized group, activates and focuses it; PendingBadge reveals Chat, selects the session and shows the oldest approval.
- Deviation: Mixed activates the Child agents tab next to Diff so worktree reviews stay in view. Extra files: `layout/testDock.ts` (size stub), `ChildAgentTree.test.tsx`, `WorkspaceHistory.test.tsx`, `UsageChart.tsx` (`id="chart"` → class).
- Tests: DockHost + layout + App + ChatView + ChildAgentTree + WorkspaceHistory 180 passed, `tsc -b` clean.

## 2026-12-04 — Phase 6 Task 3: panel registry, templates, sanitizing

- Manager installed `dockview`/`dockview-core` 8.11.1 (`npm ls`: one React 18.3.1). Writer: Codex Sol medium. No separate review (not critical).
- dockview mounts headless in jsdom with a test-only `ResizeObserver` stub; no e2e fallback needed.
- `sanitizeLayout` rejects docs with floating, popout or edge groups (only the main grid is supported), prunes unknown/duplicate panels, fixes `activeView`, collapses emptied branches with a depth limit of 64.
- Tests: layout.test.ts 7 passed, `tsc -b` clean.

## 2026-12-04 — Phase 6 Task 2: layout storage in core

- Writer: Codex Sol medium (two runs: the first stopped on `store.ts` scope and the migration number). Manager added `layouts`/`currentLayout` to two UI snapshot fixtures. No separate review (not critical).
- Migration is v7 → v8, not the plan's 8 → 9 (the checkout was at v7). Recorded in `CONST.md`.
- Names are compared case-insensitively in JS under `BEGIN IMMEDIATE`, because SQLite NOCASE covers ASCII only.
- Tests: layoutRepo + db + hub 87 passed, coreStore 30 passed, `tsc -b` clean.

## 2026-12-04 — Phase 6 Task 1: phase 5 smoke follow-ups

- Plan written: `docs/superpowers/plans/2026-12-04-v2-phase6-layout.md` (6 tasks, dockview 8.11.1).
- Writer: Codex Sol high (two runs; the first was blocked by the file list). No separate review (not critical); covered by the phase-end review.
- Reader sessions inside an agent worktree get `agentRunId` (core `createWorktreeSessionLinker`, re-linked on run changes); the sidebar skips them and the child tree lists them.
- Core sends `Workspace.worktreeAvailable` (cached async git check, refreshed on add/select via `refreshWorktreeAvailability`); Role settings show the worktree hint only when it is `false`.
- The "unassigned" smoke finding was spec behavior: the Codex child wrote the file with a PowerShell `Set-Content` shell command, and spec §5 keeps shell changes unassigned. Shell-command parsing was rejected as fragile. The review now shows "Changes by {role}" and "Changes without an edit event" (with diffs and an explanatory note).
- Tests: targeted vitest 229 passed (linking, agentWorktree, hub, App, Settings), `tsc -b` clean.

## 2026-12-04 — Phase 5 end: real-CLI smoke and push to main

- Smoke: untracked `e2e/zz-smoke-p5-real.spec.ts` (written by Codex Sol medium, run by the manager), real CLIs, temp userData and folders.
- Claude (haiku) parent → `coder` role on Codex (gpt-6-luna, low, separate worktree): list_roles, spawn_agent, wait_agent worked; review showed the diff; merge put `smoke.txt` = `ok` in the checkout, no commit, worktree removed.
- Codex (gpt-6-luna, low) parent → `researcher` on agy: child answered `alpha`, parent reported it. agy parent → `scout` on Claude: child answered `beta`.
- Spec issues fixed during the run (not app bugs): `os.devNull` as GIT_CONFIG_GLOBAL fails on Windows; label names include the embedded control's value; Playwright `has:` locators are relative.
- Follow-ups: child worktree folders appear as separate reader workspaces in the sidebar; the merged change was listed as unassigned; Role settings show the worktree-unavailable hint for every worktree role.
- `v2` fast-forwarded to `main`.

## 2026-12-04 — Phase 5 Task 9 review fixes and phase-end test run

- Commits: see git log: fix: harden role worktree merge, cleanup and isolation; test: repair session MCP protocol fixtures.
- Writer: Codex Sol high (Task 9 fixes, both reviews merged into one brief, all findings fixed); Codex Sol medium (protocol fixtures, db v7 expectations); manager kept the synthetic agy load fixture minimal (empty session/load result) because a full result hung the hub lease test.
- Key fixes: resolve serialized per Git common dir; effective autocrlf/eol passed to isolated git; runGit rejects on spawn error and timeout; junctions rejected before staging; GIT_CONFIG_GLOBAL points to a nonexistent file; global excludes honored; apply failure classified as applied/unapplied/partial (`worktree-partial`); cleanup without preview (`worktree-cleanup-failed`); allocation journaled and undone; Discard without preview; v7 migration with ON DELETE CASCADE; async git availability.
- Found at phase end: claude/agy protocol fixture tests had failed since cfc9a39 (Task 4 synthetic session-mcp fixtures missing fields); fixed.
- Tests: full vitest 1432 passed, 4 skipped; `npx tsc -b` clean; e2e 36 passed (untracked real-CLI smoke excluded).

## 2026-12-04 — Phase 5 Task 10: fake CLI e2e for MCP role delegation

- Commit: see git log: test(e2e): cover MCP role delegation and child lifecycle.
- Writer: Codex Sol high (the Codex sandbox could not launch Electron; the manager ran the e2e).
- Tests: `npm run e2e -- e2e/control-multi.spec.ts` 23 passed; full e2e (excluding the untracked real-CLI smoke) 36 passed; `npx tsc -b` clean. e2e approved by Samet (2026-12-04).
- Task 9 reviews done (Neon high: 10 high, 10 medium, 3 low; reviewer-critical: 2 high, 5 medium, 7 low); the merged fix round runs next.

## 2026-12-04 — Phase 5 Task 9: separate worktrees and change review

- Commit: see git log: feat(core): isolate role worktrees and review changes before merge.
- Writer: Codex Sol high. Review: two blind reviews (critical task), in parallel with the next step; fixes land as a separate commit.
- Earlier fix commits: Task 7 review fixes (838e2b4: redaction before clipping, external lease abort, send/wait edge cases, typed agy notice, bind-failure log; targeted suites 474 passed) and Task 8 review fixes (28f281f: explicit bypass confirmation incl. MCP spawn approvals via `bypass` flag on spawn approvals, dialogs close when targets end, visible-only counts, focus/inert, client validation; targeted suites 635 passed). The Task 7 fix run was interrupted by host memory pressure once and finished on the partial diff.
- Deviation: the cleanup path-escape test uses a real worktree outside the app root, because the Windows sandbox refused junction creation.
- Tests: targeted suites 506 passed; `npx tsc -b` clean. Full suite and e2e deferred to phase end.

## 2026-12-04 — Phase 5 Task 8: roles UI

- Commit: see git log: feat: add roles UI, child agent tree and /role.
- Writer: Codex Sol high. Review: Neon high (single, in parallel with the Task 7 fix round).
- Deviation: `NewSession` hides disabled providers.
- Tests: targeted UI suites 186 passed; `npx tsc -b` clean. Full suite and e2e deferred to phase end.

## 2026-12-04 — Phase 5 Task 7: Dashboard MCP tools

- Commit: see git log: feat: add Dashboard MCP tools for child agents.
- Writer: Codex Sol high. Review: Neon high + reviewer-critical, blind, in parallel with the Task 8 write.
- Earlier fix commits: Task 5 (15 findings fixed, 1 skipped as documented in CONST), Task 6 (two blind reviews, 9 findings fixed; Neon round 2 found no new high/medium).
- Tests: targeted suites 505 passed; `npx tsc -b` clean. Full suite deferred to phase end.

## 2026-12-04 — Phase 5 Task 6: spawn reservations and approval

- Commit: see git log: feat: add spawn reservations and approval policy.
- Writer: Codex Sol high (first run killed by host memory pressure, second run finished on the partial diff). Review: Neon high + reviewer-critical, blind, in parallel with the Task 5 fix round.
- Tests: targeted suites 448 passed (spawnPolicy, sessionManager, hub, store, App, coreStore, boundary); `npx tsc -b` clean. Full suite deferred to phase end.

## 2026-12-04 — Phase 5 Task 5: child sessions and v6 agent_runs

- Commit: see git log: feat: add child sessions and agent_runs.
- Writer: Codex Sol high. Review: Neon high (single, in parallel with the next write); fixes land as a separate commit.
- Tests: targeted suites 316 passed; `npx tsc -b` clean. Full suite deferred to phase end.
- Notes: ownership fields optional in shared types only for older fixtures; agy children use ACP resume/load.

## 2026-12-04 — Phase 5 Task 4: provider MCP injection and role policy

- Commit: see git log: feat: inject session MCP into providers with role policy.
- Writer: Codex Sol high; fix round by Codex Sol high.
- Review: Neon high + reviewer-critical, blind. Round 1 findings: agy auto-approval relied on an invented server identity (critical), regex allowlist matched any tool of a same-named server, Claude ignored server source, Codex auto-accepted any form elicitation and idle-turn requests, token env var could leak to shell children, prefix consumed before success, silent MCP loss on agy `session/load`, unredacted notices, synchronous PowerShell per Claude launch, bypass roles not flagged. All fixed (random per-lease server name, exact 5-tool allowlist, agy manual approval). Round-2 verification runs in parallel with Task 5 (Samet: speed-up rules).
- Tests: targeted suites 279 passed, 1 skipped (POSIX-only); `npx tsc -b` clean. Full suite deferred to phase end.
- Process change (Samet, 2026-12-04): one reviewer per task, two blind reviewers only for security/concurrency-critical tasks; reviews run in parallel with the next task and their fixes land as separate `fix:` commits.

## 2026-12-04 — Phase 5 Task 3: roles and v5 migration

- Commit: see git log: feat: add roles, v5 migration and provider settings.
- Writer: Codex Sol high (roles repo/defaults/schema, v5 migration, settings, `ctlRoleList/Save/Delete`, UI store); fix round by Codex Sol high; manager updated the schema version expectation in `sessionRepo.test.ts`.
- Review: Hydrogen xhigh (migration confirmed transactional, forward-only, seeds once). Fixed: `appearanceId` bounds, role ctl errors merged into `CtlError` (en/tr texts), legacy settings TypeError in the UI store, corrupt `allowedTools` rows, duplicate-name mapping, partial `enabledProviders`.
- Tests: targeted core/ui suites 319 passed; `npx tsc -b` clean. Full suite deferred to phase end.
- Deviation: `researcher` role uses agy default model (Flash id rejected over ACP, Task 1).

## 2026-12-04 — Phase 5 Task 2: authenticated loopback MCP transport

- Commit: see git log: feat: add authenticated loopback MCP transport.
- Writer: Codex Sol high (`core/src/mcp/server.ts`, `core/test/mcpServer.test.ts`); fix round by Codex Sol high; manager fixed two round-2 findings (synchronous revoke in `close()`, socket-closing check after body read).
- Review: Neon high + reviewer-critical, blind (round 1: 1 high — deferred revoke let a finished body read reach a revoked lease; mediums — unbounded sessions per lease, sockets not destroyed after reject, SSE body not cancelled on write error, `close()` not awaiting in-flight revokes, test gaps). Round 2 (Neon high): all 8 items fixed, 2 new mediums fixed by the manager.
- Tests: `npx vitest run core/test/mcpServer.test.ts core/test/boundary.test.ts` 14 passed (includes one real TCP loopback test, which skips only when the environment denies loopback connect); `npx tsc -b` clean. Full suite deferred to phase end (Samet).
- Decisions: Host only `127.0.0.1:<port>`; `register` per MCP session; 4 sessions per lease.

## 2026-12-04 — Phase 5 Task 1: per-session MCP probe

- Commit: see git log: docs: probe per-session MCP on Claude, Codex and agy.
- Writer: Codex Sol high (`core/scripts/probe-session-mcp.ts`, `core/test/sessionMcpProbe.test.ts`); manager pinned cheap models (Claude haiku, Codex `gpt-6-luna`), fixed the agy launch (`agy acp` has no `--model`) and agy `systemPrompt` capability detection (`_meta.antigravity`), ran the real probe and wrote the research note.
- Tests: `npx vitest run core/test/sessionMcpProbe.test.ts core/test/boundary.test.ts` 4 passed; `npx tsc -b` clean.
- Real CLI: Claude, Codex and agy all verified (new + resume, authenticated tools/call). Charged turns: Claude 4, Codex 2, agy 4.
- Decisions: no `--strict-mcp-config`; instruction prefix on resumed processes and all agy processes; own MCP tool calls currently raise CLI approvals (Task 4/6 decide pre-approval). `/role` = start a child of the current session (Samet).
- Deviation: no synthetic startup/resume fixtures recorded; Task 4 builds them from the research shapes.

## 2026-12-03 — Phase 5 plan

- Commit: see git log: docs: phase 5 plan.
- Writer: Codex Sol high (draft); manager review against spec §2.10-12, §6.5, §9a.1-3, §9a.6-7, §9a.13.
- Tasks: probe per-session MCP, loopback Streamable HTTP + bearer, roles in app.db, provider injection + role policy + orchestration text, child sessions + restart, spawn reservations + approval modes, MCP tools, UI (roles, `/role`, spawn card, child tree), worktree review, fake-CLI e2e.
- Open: `/role` behaviour (assumed: pick role + task, start a child of the current session); real injection paths settle in Task 1.

## 2026-12-03 — Phase 4 end: review fixes, real-CLI smoke, merge to main

- Commits: 7cc968e (round 1 fixes: git binary resolution + hardened git options, UNC transcript cwd rejection, deferred liveness check on history reopen, post-commit reopen errors no longer map to busy), 698b57c (round 2: repo-configured git filters isolated, own just-ended session excluded from liveness, NT device prefixes rejected, delayed resume confirmation surfaces on the source chat, git resolution retried after 60 s, fresh Codex e2e fixture mtime, "Resume external session?" title restored).
- Writer: Codex Sol high (both rounds). Reviewers: round 1 reviewer-critical (Neon high timed out at 9 min, no output); verification Hydrogen xhigh. Remaining findings logged in BACKLOG ("Deferred from phase 4").
- The 4 `app.spec.ts` e2e failures were not a product regression: Windows kept the Codex fixture's old mtime, so the watcher skipped it as stale.
- Tests: `tsc -b` clean; vitest 1140 passed, 4 skipped; `npm run e2e` 30 passed, 2 skipped.
- Real-CLI smoke (local `e2e/zz-smoke-real.spec.ts`, `SMOKE_REAL=1`, not committed): Codex and agy both passed start, file write, deny, stop, model switch, relaunch + resume. Relaunch now restores the workspace and the selected session tab, so the old `#controlled .sess` click was dropped.

## 2026-12-03 — Phase 4 Task 12: e2e for workspaces, history, hand-off and external sessions

- Commit: see git log: test(e2e): cover workspaces, history, external sessions and hand-off.
- Writer: Codex Sol high; manager fixed two fixtures missing `model/list` (deadlock); 1 Neon review round (6 fixed, 1 logged in BACKLOG as host-dependent flake).
- Each new spec was checked to fail with one broken assertion (6/6 failed), then restored.
- Tests: `npm run e2e` 30 passed; `tsc -b` clean.

## 2026-12-03 — Phase 4 Task 11: automatic self hand-off on native resume failure

- Commit: see git log: feat(core): auto self hand-off when native resume fails.
- Writer: Codex Sol high in worktree `p4-t11` (in parallel with Task 10), 3 rounds; squashed into `v2` (one `ui/src/App.tsx` conflict with Task 10 resolved by hand: `external.leave()` and the `endedChat` reset both kept). Reviewers: Neon high + Claude reviewer-critical, 2 rounds each plus a final narrow check. Round 1: 8 + 6 findings (agy failure dropped when the process exits during stdout drain, transient RPC errors treated as resume failures, loop guard persisted before commit, self hand-off on prompt-less restart, reversed summary order, Claude child not closed, broad Claude regex, stale tab jump). Round 2: 3 left (Claude initialize success cleared resume detection, git diff timeout aborted recovery, prompt queued in controls dropped); fixed in the final round and verified.
- Tests: vitest 1118 passed, 4 skipped (merged with Task 10); `tsc -b` clean; `npm run e2e` 24 passed.

## 2026-12-03 — Phase 4 Task 10: external session UI actions, confirmation and deduplication

- Commit: see git log: feat(ui): resume, hand off and deduplicate external sessions.
- Writer: Codex Sol high in the main checkout (in parallel with Task 11 in worktree `p4-t11`), 2 rounds. Reviewer: Neon high, 2 rounds. Round 1: 9 findings (concurrent resumes across history rows dropping a confirm-required reply, focus loss in history, missed navigation when the source goes inactive mid-request, stale external errors, missing guardrail tests, whitespace cwd / unprefixed Claude id, disabled-reason accessibility, missing Open Settings, Turkish terminology); round 2: all 9 fixed, no new findings.
- Tests: vitest 1058 passed, 4 skipped; `tsc -b` clean; `npm run e2e` 24 passed (before the fix round).

## 2026-12-03 — Phase 4 Task 9: external session liveness, resume and hand-off in core

- Commit: see git log: feat(core): resume and hand off external read-only sessions.
- Writer: Codex Sol high in worktree `p4-t9` (in parallel with Task 8 in the main checkout), 3 rounds; squashed into `v2` (i18n auto-merged with Task 8). Reviewers: Neon high + Claude reviewer-critical, 2 rounds each plus a final fix check. Round 1: 11 + 7 findings (silent resume of a session still running elsewhere via transient PID-file reads, process-check timeouts and mid-check writes; legacy rows deleted after `runtime.external`; own child process matched; shutdown not aborting checks; `ps` truncation; stale cwd on reopen; concurrent resumes; store tick; history cost; bare `powershell.exe`; test gaps); all fixed. Round 2: 3 + 1 new (WMIC missing on Windows 11 hanging the check, mixed confirm flags in the shared promise, unreadable system processes forcing confirmation); fixed in a final round. Final check: no high regressions; 1 medium + 1 low logged in BACKLOG.
- Tests: vitest 1022 passed, 4 skipped (merged with Task 8); `tsc -b` clean; `npm run e2e` 24 passed.

## 2026-12-03 — Phase 4 Task 8: composer hand-off action, /handoff and /new

- Commit: see git log: feat(ui): add composer hand-off and app commands.
- Writer: Codex Sol high (main checkout, in parallel with Task 9 in worktree `p4-t9`), 3 rounds. Reviewer: Neon high, 2 rounds. Round 1: 12 findings (stale navigation during dialog opens, completion errors lost after tab switch, remount before reply, bypass dialog reopening, disconnected vs cli-not-found, duplicate submit, multi-line commands, missing pending feedback, same-provider message, menu dismissal, Turkish register, test gaps); all fixed by moving hand-off state into `composerState.ts`. Round 2: all confirmed; 5 new medium registry/error issues fixed in a final round.
- Tests: vitest 975 passed, 4 skipped; `tsc -b` clean; `npm run e2e` 24 passed (one agy restart test flaked once, passed on rerun; logged in BACKLOG).

## 2026-12-03 — Phase 4 Task 7: live hand-off and target session creation

- Commit: see git log: feat(core): hand off controlled sessions between providers.
- Writer: Codex Sol high (main checkout), 3 rounds. Reviewers: Neon high + Claude reviewer-critical, 2 rounds each plus a final fix check. Round 1: 9 + 5 findings (target committed before native id, capture approvals stalling hand-off, stale prior-turn events, uncorrelated `handoffDone`, dispose race, startup failure after write, reentrant closeAll, unbounded git diff, reply ordering, capture pollution of fallbacks, capture with tools allowed, `handoffDone` to every window); all fixed. Round 2: 8 + 3 new findings in the capture state machine and git close wait; fixed by simplifying: live capture only for Codex, Claude/agy use the fallback (decision logged in BACKLOG). Final check: all fixed, no high regressions, 1 low logged in BACKLOG.
- Tests: vitest 927 passed, 4 skipped; `tsc -b` clean; `npm run e2e` 24 passed.

## 2026-12-03 — Phase 4 Task 5: workspace history UI

- Commit: see git log: feat(ui): workspace history search and resume.
- Writer: Codex Sol high in worktree `p4-t5` (in parallel with Task 6/7 in the main checkout); squashed into `v2`. Reviewer: Neon high, 2 rounds. Round 1: 20 findings (concurrent resumes, stale resume after query change, query lost on reconnect, misleading error texts, no focus trap, unlabeled Resume buttons, Escape/IME, invalid dates, missing tests, etc.); 19 fixed, the docs item done in this commit. Round 2: all confirmed fixed; 1 new low, unreachable today, logged in BACKLOG.
- Tests: vitest 846 passed, 4 skipped (worktree); `tsc -b` clean; `npm run e2e` 24 passed.

## 2026-12-03 — Phase 4 Task 6: hand-off fallback summary, edited files and git diff summary

- Commit: see git log: feat(core): hand-off fallback summary, edited files and git diff summary.
- Writer: Codex Sol high (in the main checkout, in parallel with Task 5 in a worktree). Reviewer: Neon high, 2 rounds. Round 1 found 11 issues; all fixed: Edited files list could be cut by the diff; git quoting, colour and NUL parsing; maxBuffer losing the stat; timeout not aborting git; English-only unborn-HEAD detection; empty/duplicate toolUseId pairing; Codex edited paths lost on big diffs and renames; lone surrogate dropping older messages; agy diff paths from progress updates; a test that could not fail; no real git coverage. Round 2: all 11 confirmed fixed, no new findings.
- Tests: vitest 831 passed, 4 skipped; `tsc -b` clean.

## 2026-12-03 — Phase 4 Task 4: workspace top bar, session tabs and saved selection

- Commit: see git log: feat(ui): workspace top bar, session tabs and saved selection.
- Writer: Codex Sol high in a separate worktree (`p4-t4`), in parallel with Task 3; squashed into `v2`. Reviewer: Neon high, 7 findings, all fixed (approval navigation when the workspace is missing; stale tab request after reconnect; `aria-selected` in the reader view; per-workspace draft/error reset and late replies ignored; rename toggle; e2e badge test leaves the chat first; bounded chat height).
- Tests: vitest 807 passed, 4 skipped; `tsc -b` clean; `npm run e2e` 24 passed.

## 2026-12-03 — Phase 4 Task 3: history search and lazy reopen

- Commit: see git log: feat(core): search ended sessions and reopen them lazily.
- Writer: Codex Sol high (fixes: Sol high). Reviewer: Neon high, 4 findings, all fixed (stale controls after end/reopen race; unknown-provider rows; archived workspace consistency; strict touch assertion).
- Tests: vitest 795 passed, 4 skipped (53 files); `tsc -b` clean.

## 2026-12-03 — Phase 4 Task 2: workspace commands and controlled-session attachment

- Commit: see git log: feat(core): add workspace commands and link controlled sessions.
- Writer: Codex Sol high (fixes: Sol high). Reviewer: Neon high, 6 findings: 5 fixed (failed create no longer creates/unarchives a workspace; publish failure no longer turns a committed mutation into an error; create uses `existingWorkspacePath`; non-negative `requestId`; raw name length bound), 1 moved to Task 4 (archive `busy` message text).
- Tests: vitest 789 passed, 4 skipped (53 files); `tsc -b` clean.

## 2026-12-03 — Phase 4 Task 1: workspace storage and v4 migration

- Commit: see git log: feat(core): add workspace storage and backfill controlled sessions.
- Writer: Codex Sol high (fixes: Sol medium). Reviewer: Neon high (4 low findings, all fixed: `path` no longer UNIQUE, only `path_key`; backfill `last_used_at` test; mid-backfill rollback test; current-drive-rooted and share-less UNC rejection tests).
- Tests: vitest 775 passed, 4 skipped (53 files); `tsc -b` clean.

## 2026-12-03 — Phase 4 plan

- Commit: see git log: docs: phase 4 plan.
- Writer: Codex Sol (Tasks 1-9 draft), Neon high (external resume/hand-off, self hand-off, git diff summary after Codex ran out of credits); manager review and edits (async hand-off with `handoffDone`, 120 s capture deadline).
- Decisions: external hand-off may target the same provider; external resume seeds the last 200 chat lines; self hand-off keeps model, effort and permission mode; the git diff summary goes into every hand-off kind.

## 2026-12-02 — Phase 3 end: branch review fixes and real-CLI smoke

- Commit: see git log: fix: phase 3 review fixes and real-CLI smoke.
- Review: Neon high timed out twice (one partial finding, E4); reviewer-critical reviewed rounds 1 and 2. The review cap of two rounds was reached.
- Writer for all fixes: Codex Sol high (`workspace-write`), four rounds:
  - F1-F10: Codex mode change busy while a turn runs; secret question inputs (password, no trim); agy permission replies always answer the RPC; trailing output after Stop no longer leaves the session running; exit contract (status `error` regardless of queue); approval summaries/diffs for agy and Codex; `providers` broadcast after Codex effort discovery; stale effort cleared on init; busy agy bypass applies no field; NewSession resets model and bypass on provider switch.
  - D1-D7: Codex Stop barrier (wait for `turn/completed`, then end the process if wedged); process-tree kill (`processTree.ts`); runtime fields persisted (schema v3, `runtime_json`); undelivered notice + "Not delivered" label; localized warning notices; `resolvedModel` restored on a failed model change; binary resolve cache.
  - E1-E4 (former deferred gaps): output caps (`outputLimits.ts`); agy publishes the effective model/effort after a fallback; dead Codex mode emit removed; Codex clears an effort the server does not list.
  - R1-R5: R1 not reproduced (unsent prompts already end locally); late Codex turn ids get `turn/interrupt`, a rejected start releases the queue; graceful close before tree kill on all platforms (Windows Claude test assertions restored); POSIX group kill on unexpected exit; agy Allow never selects `allow_always`.
- Tests: vitest 763 passed, 4 skipped (52 files), run twice; `tsc -b` clean; `npm run build` clean; `npm run e2e` 24 passed.
- Real-CLI smoke (Playwright automation, temporary spec not committed; Codex `gpt-6-luna` low -> `gpt-6.1-terra`, agy `gemini-3.8-flash-low` -> `gemini-4-hydrogen-low`): start, file write, deny card (Codex: network command; agy: `echo hi`), Stop mid-reply, model change + reply, app restart + "Session resumed" + reply all passed for both. Neither CLI asked before writing inside the cwd.
- Note: Codex `workspace-write` makes `%TEMP%` writable, so a write to the parent of a temp cwd raises no approval.

## 2026-12-02 — Phase 3 Task 8: e2e Codex and agy control with fake CLIs

- Commit: see git log: test: e2e codex and agy control with fake CLIs. Writer: Codex Sol high. Reviewer: the manager's checks only (test-only diff).
- `e2e/control-multi.spec.ts` has 11 cases. For each of Codex and agy: stream, allow + badge, Stop with a pending approval, restart resume (the first session request is `thread/resume` or `session/load` with the same id, and no chat items are duplicated), and no orphan process. It also checks that Codex is disabled when its CLI is missing.
- New synthetic fixtures in `e2e/fixtures/`: `codex-resume`, `codex-stop`, `agy-load`, `agy-stop`.
- `npm run e2e`: 24 passed on 3 runs in a row.
  - Before Task 8, `app.spec.ts` "window opens..." timed out once at 60 s on the first run, then passed alone and on all 3 runs. It may be cold-start flakiness.
- Electron does not start inside the Codex `workspace-write` sandbox (startup error `0x80000003`). The manager runs Playwright.

## 2026-12-02 — Phase 3 Tasks 5-7 (Codex adapter, agy adapter, control UI)

- Built in parallel worktrees from `390128b` and merged into `v2` as `p3-t5`, `p3-t6` and `p3-t7`. The `core/src/hub.ts` `adapterFor` conflict was resolved by hand.
- Task 5, Codex app-server adapter (`e3a23d5` + two fix commits):
  - Writer: Codex Sol high.
  - Round 1 review by Neon high (partial; it hit the print timeout).
  - Round 2 review by reviewer-critical; Neon timed out again.
  - Fixes in core: `jsonrpc.ts` `close()` returns a drain promise, and `NO_RPC_REPLY` was added.
  - Fixes in the manager: shell/edit approval summaries; Codex answers are validated before the card is popped; the `warning` notice is shown as an assistant text item; the Codex mode is confirmed from the `setPermissionMode` promise.
  - Fix in shared: `Question.secret?`.
- Task 6, agy ACP adapter (`7ca05e6` + two fix commits):
  - Writer: Neon high.
  - Reviewer: Codex Sol high (ro), two rounds.
  - Approval ids are `agy-<gen>-<seq>`. Startup fails on a `set_mode` error.
  - A transport failure on stdout end, stdout error or stdin close closes the session.
  - After Stop, only `stopReason: cancelled` or ACP error -32800 counts as interrupted.
- Task 7, control UI (`7707000`):
  - Writer: Neon high.
  - Reviewer: the manager's checks only (UI-only diff, no review trigger).
- Merged result: 714 tests passed, 4 skipped (51 files), run twice. `tsc --noEmit` and `npm run build` are clean.
- Orchestration notes:
  - Headless agy runs cannot run shell commands, because the `--settings` allow-list did not match. Tell agy not to run any, and the manager runs the tests.
  - A `codex exec resume` session comes back read-only, so write fixes need a fresh `-s workspace-write` call.
  - Neon high review runs time out at 9 minutes on adapter-sized diffs.

## 2026-12-02 — Phase 3 Task 4 review fixes

- Commit: see git log: fix(core): phase 3 Task 4 review findings. Writers: coder-critical (Opus) for `jsonrpc.ts`; agy Hydrogen high, then Codex Sol high, for `resolveBinary.ts` and the test/fake items. The manager fixed the last med and low items after the second round. Reviewer: Neon high, two rounds.
- Tests: 597 passed, 3 skipped (46 files); `tsc --noEmit` clean.
- `RpcPeer` changes:
  - Inbound messages are dispatched from a queue in stream order. After a response settles a request, dispatch pauses for one real `setImmediate` turn, so the awaiting caller resumes before later messages from the same chunk.
  - Responses are bound to their pending request on arrival. Their timer stops at that point.
  - `close()` clears all timers at once. It rejects with the close reason after the queue drains.
  - `timeoutMs: 0` or `Infinity` means no timeout. Values above 2^31-1 are clamped, and negative or NaN values throw `RangeError`.
  - Only a synchronous `'unsupported'` return maps to -32601. A handler that throws gets -32603 and is logged unless the peer is closed.
- `resolveCodexBinary` changes:
  - It follows symlinks and junctions. A visited map (case-folded real path -> shallowest depth) stops cycles but still allows a shallower revisit.
  - It searches every PATH dir for a native-arch `vendor/<triple>-pc-windows-*` exe first. On arm64 it can fall back to x86_64; on x64 it never picks aarch64.
- The fake JSON-RPC CLI no longer imports TypeScript. It has its own line reader, and a non-numeric `--exit-after` fails fast.
- The work was interrupted by a reboot, which deleted `node_modules`; `npm ci` restored it. npm skipped the install scripts of `esbuild` and `koffi` (no `allowScripts` entry), and the tests still pass.

## 2026-11-30 — Phase 3 Task 3 review fixes

Reviewer Neon high. Fixer Codex gpt-6.2-astra xhigh. Changes are in the working tree.

| Finding | Outcome |
|---|---|
| Busy restart with an older RPC pending | Fixed. The manager restores the confirmed field in SQLite and memory before replying busy. A failed rollback reports the storage error. |
| Abandoned native ID | Fixed. A fresh provider-selected start clears the stored ID before the process can accept a prompt. |
| Effort during a deferred start | Fixed. The pending process receives the selected live effort in its start options and keeps its queued prompt. |
| Restart ordering and mixed-field failure | Fixed. Synchronous throws take effect in the caller's stack. An idle asynchronous decision orders later independent settings and prompts. A replacement waits for sibling field results and failed fields revert. |
| Failed-create usage timer | Fixed. A failed create cancels usage and delta timers. Usage callbacks check the process generation and shutdown state. |
| Reused approval IDs | Fixed. Cancellation history belongs to the process and a new request takes ownership of its ID. |
| Premature native ID adoption | Fixed. The empty stored ID marks pending adoption. Empty init events and failed writes permit a retry. |
| Codex effort fallback | Fixed. Loaded sessions offer low, medium, high and xhigh until init supplies the model's list. |
| Effort unavailable | Fixed. Create and set return unsupported for an empty list and invalid-input for an unlisted value on a non-empty list. |
| Unsupported session approval | Fixed. The request stays pending and the adapter receives no response. Claude retains its per-request downgrade. |
| Duplicate spawn failure | Fixed. Recovery preserves the detailed failure across reload, including when an interrupted retry left undelivered prompts. |
| Set failure diagnostics | Fixed. Fire-and-forget set logs the returned error code. |

The first regression run failed 17 new cases covering all 12 findings and passed all 73 existing manager tests. Hostile review also exercised sibling rejection during shutdown, exit during setter dispatch and approval, interrupted prompts, and failed queued writes. Final results were 101 manager tests passed, 570 tests passed and 3 skipped across 45 files, and TypeScript passed with zero diagnostics.

## 2026-11-30 — Phase 3 Task 4 — JSON-RPC peer, binary resolvers and fake CLI

- Writer: Codex gpt-6.2-astra xhigh. Hostile self-review completed. Changes are in the working tree.
- TDD began with the missing peer module and resolver exports. Final targeted run passed 40 tests and skipped the POSIX-only resolver test on Windows. Full Vitest run passed 542 tests with 3 skipped across 45 files. TypeScript passed with zero diagnostics.
- Codex omits `jsonrpc` and reports unknown methods as `-32600`. The peer preserves that CLI error and answers unsupported inbound requests with `-32601`. Replay keeps the agy approval ID `"1"` and the synthetic Codex approval ID `0` distinct from remapped client IDs.
- Review reproduced a stack overflow on deeply nested request parameters and a gap in the ACP import guard. Both have regression tests. Child-exit coverage drains the last response and rejects the remaining requests.

## 2026-11-30 — Phase 3 Task 3: provider-neutral core

- Commit: not committed yet (manager commits). Writer: coder-critical. Reviewer: manager DONE WHEN.
- `core/src/providers/capabilities.ts` (capability table + known efforts); `ProviderCapabilities`, `Question`, `ProviderInfo` in `shared/types.ts`; `NeedsRestartError`, `setEffort?`, events `approval.cancelled`/`usage`/`notice`, `init.efforts?`, `StartOptions.sessionId: string | null`. Manager: adapters per provider (wrong `provider` rejected), `unsupported`, native_id '' rule + silent adoption, `load()` ends id-less records, live effort via `setEffort` (confirm/reconcile gained `effort`), restart-type changes for non-live capabilities, NeedsRestartError handling, `providerOf()`. Hub: `providers` in snapshot and after settings, `cli-not-found` detail = provider. Claude adapter: `control_cancel_request` -> `approval.cancelled` (closes the phase 2 deferred item), AskUserQuestion -> `questions` (id = question text). UI: `ctl.error.cli-not-found`/`unsupported`, notice keys `resumeFailed`/`versionMismatch` (en/tr).
- Probe overrides of the plan: agy effort is live (`thought_level`), agy `allowSession: false`, agy modes map to ask/acceptEdits/plan with bypass via `NeedsRestartError`; Codex plan mode unsupported.
- Tests: full `npx vitest run` 514 passed, 2 skipped; `tsc --noEmit` clean; `npm run e2e` 13 passed.

## 2026-11-30 — Phase 3 Task 2: agy ACP control probe and fixtures

- Commit: not committed yet (manager commits). Writer: coder. Reviewer: manager DONE WHEN.
- `core/scripts/probe-agy-acp.ts` (raw JSON-RPC, scenarios, `~/.gemini` stat-only snapshot helper); `redact-fixture.ts` gained the `agy` kind (drops auth lines, maps UUIDs and `call_*` ids), `redactStream.ts` joins `session/update` `*_chunk` text; fixed a control-character bug (`` written as backspace) in the `call_*` id regex of the provider mapping (Codex fixtures re-redacted: byte-identical); `core/test/agyFixturesPrivacy.test.ts` + a chunk test. 12 fixtures in `core/test/fixtures/agy-acp/`.
- Real agy turns: 9 of 10 (model `gemini-3.8-flash-low`).
- Plan contradictions (fixture wins): effort is supported (`thought_level` config option and model id suffix), not `unsupported`; model change works through both `session/set_model` and `session/set_config_option`; no `allow_always` option exists (only `allow_once`/`reject_once`), so `canAllowSession: false`; default mode does not prompt for writes inside the cwd, so the approval fixtures use a shell command; `session/resume` exists and skips the replay (use it for lazy resume, `session/load` as fallback); `--dangerously-skip-permissions` on `agy acp` equals bypass (0 requests); a pending permission is auto-resolved by `session/cancel` (prompt `cancelled`, tool `failed`), but the adapter should still answer it `cancelled`; set_mode `current_mode_update` notifications lag one step.
- Tests: full `npx vitest run` 495 passed, 2 skipped; `tsc --noEmit` clean.

## 2026-11-30 — Phase 3 Task 1: Codex app-server probe, pinned bindings, fixtures

- Commit: not committed yet (manager commits). Writer: coder. Reviewer: manager DONE WHEN.
- `npm run gen:codex` added; bindings for `codex-cli 0.172.0` generated untouched (800 files, `tsc` clean without tsconfig changes). Probe `core/scripts/probe-codex-app-server.ts` (binary resolver, env rule, scenarios); `redact-fixture.ts` takes a provider argument (`claude|codex`), `redactStream.ts` also joins Codex `params.delta` runs; synthetic generator `core/scripts/synth-codex-fixtures.ts`; guard test `core/test/codexFixturesPrivacy.test.ts`.
- Real Codex turns used: 1 of 10. It failed with `usageLimitExceeded` ("workspace is out of credits"), so per the plan the turn fixtures are synthetic (`"synthetic": true`): new-thread, command-approval-accept/decline, file-change-approval, accept-for-session, interrupt, resume. Real: `protocol-edge`, `new-thread-error`, `resume-handshake`, `resume-unknown`. BACKLOG has a re-record item.
- Findings: no `jsonrpc` field, `initialized` not enforced, errors are `-32600` (also unknown method), thread id = rollout `session_meta` id, `thread/resume excludeTurns` returns `turns: []`, unknown thread = `no rollout found for thread id`, plan mode exists as experimental `collaborationMode` (needs `experimentalApi`, absent from the generated types), failed turn leaves thread status `systemError`.
- Tests: full `npx vitest run` 480+ passed, 2 skipped; `tsc --noEmit` clean.

## 2026-11-30 — Phase 2 end: fix round 2 and manual smoke

- Commit: see `git log` ("fix: phase 2 review round 2"). Writer: coder-critical (effort high). Reviewer: Neon high verification of `4186e97` (6 findings: 2 high, 3 medium, 1 low; all fixed). Review-loop cap reached (2 rounds).
- Fixes: undelivered outbox prompts stored with `undelivered: true` and ignored by `conversationStarted()`; failed send records no user item; dead-process retry failure = `spawn-failed`; interrupt settles the turn count only after the CLI answered (monotonic sent/ended/aborted counters); per-field `setSeq`/`confirmedSeq` + `reconcile()` for set/confirm/revert; adapter emits `mode` synchronously on `set_permission_mode` success (wire order); kill fallback timer cleared on `exit`, armed on `ESRCH`.
- Manual smoke with the real `claude` (haiku, low effort, built app, separate userData), run after round 1 and again after round 2, both passed: Write approved (`a.txt` created); Write denied (`b.txt` not created); Stop during a long reply shows "Turn stopped" and the session goes idle; app restart + send shows "Session resumed" and the reply `pong`. Approval card and the fixed pending badge (brand row) checked on a screenshot.
- Tests: full `npx vitest run` 465 passed, 2 skipped (twice); `tsc --noEmit` clean; `npm run e2e` 13 passed.

## 2026-11-30 — Phase 2 branch review fixes

- Reviews: reviewer-critical (6 findings) + Neon high (20 findings), blind and in parallel over `7673aef..7fd2608`. Writers: coder-critical (batch A, core state machine), coder (batch B, UI/repo/ndjson/fixtures). Reviewer: manager DONE WHEN.
- Batch A: first send before any user message uses `--session-id` instead of `--resume`; CLI-initiated `system/status.permissionMode` changes sync to record/repo (`mode` adapter event); `ProviderSession.send` returns boolean and a dropped write lazily resumes; `turns` counter keeps queued prompts `running`; `close()` kill fallback timer; invalid ctl payloads and manager throws get a `ctlReply`; state before DB writes (`safe()`/finally); effective approval decision recorded; `set`/`interrupt` replies wait for the CLI and revert to the last confirmed value; tagged `parseClaudeLine`; interrupt count + epoch; forked non-UUID ids ignored; PowerShell approval summary.
- Batch B: fixture redactor joins split `input_json_delta`/`text_delta` runs before redacting (`core/scripts/redactStream.ts`); four fixtures re-redacted (a real session UUID and temp-dir suffix had leaked through split deltas); `snapshotEpoch` re-subscribes ChatView; Composer restores text only on `ok:false`; client-side input limits; ndjson 32M-char line cap; repo `remove()` transactional, corrupt rows skipped, `Object.hasOwn`; pick-folder in-flight guard; question form fixes; NewSession unmount guard; sidebar active state; tool "running" only while live.
- Deferred: grandchild processes survive End/Restart until app quit (BACKLOG).
- Residual (not probed against the real CLI): one `result` per queued prompt; interrupt drops queued prompts.
- Tests: full `npx vitest run` 451 passed, 2 skipped; `tsc --noEmit` clean; `npm run e2e` 13 passed.

## 2026-11-30 — Phase 2 Task 8: E2E control flow with a fake Claude

- Commit: not committed yet (manager commits). Writer: coder. Reviewer: manager DONE WHEN.
- Added `e2e/control.spec.ts` (6 tests). Each launch passes `AD_E2E_CLAUDE_COMMAND` = `[process.execPath, core/test/helpers/fakeClaude.mjs, --fixture <fixture>, --report <file>]`; the empty fixture home and a temp cwd keep it hermetic. No product code or testids were needed (roles and labels).
- Flows: new session + message + streamed reply (`new-session`); approval card Allow clears the card, badge and `(1)` title (`approval-allow`); reload keeps the pending approval, the badge reopens the chat and Allow still works; Stop shows "Turn stopped" (`interrupt`); restart with the same userData lists the session under Controlled, shows stored history without spawning anything, then a send spawns the fake with `--resume <the --session-id of the first run>` (read from the `--report` file) and shows "Session resumed" (`resume`); no `node` process whose command line has the report file name remains after the app closes while the fake was live (PowerShell `Get-CimInstance`, polled up to 10 s, Windows only).
- Gotcha: the resume test first passed by accident because the stored history already had an `ok` reply; it now asserts two assistant messages and polls the report file.
- Tests: `npm run e2e` 13 passed, three runs in a row; full `npx vitest run` 400 passed, 2 skipped; `tsc --noEmit` clean.

## 2026-11-30 — Phase 2 Task 7: Approval cards and the pending badge

- Commit: not committed yet (manager commits). Writer: coder. Reviewer: manager DONE WHEN.
- Added `ui/src/components/ApprovalCard.tsx` (+ test). `ChatView` renders one card per `session.pending` in the `chat-approvals` slot, a sibling of the scroll area. `PendingBadge` (in `Sidebar.tsx`) is rendered by `App` as a `position: fixed` button with z-index above the modal backdrop, because the sidebar sits under the backdrop and would be hidden in Settings. It shows the total over all controlled sessions; click opens the oldest pending session's chat and closes any dialog. `document.title` gets `(N) ` in front of the title the page had on mount. `playApprovalSound` + `APPROVAL_TONE` in `sound.ts` (`beep` now goes through `playTone`); it honors the master switch and volume, not the per-event toggles.
- Sound rule: ids pending in the first snapshot after page load are only remembered (a reload does not replay the sound); later unseen ids play the tone once per batch.
- Cards: tool = summary, collapsible detail (unified diff colored with the DiffView classes, plain text), Allow / Allow for this session (only if `canAllowSession`) / Deny with optional reason. Plan = plan text, Approve plan / Keep planning. Question = radios (checkboxes if `multiSelect`) + "Other" text per question; answers keyed by the question text, multi-select joined with ", " (the adapter echoes `answers` into `updatedInput`). Unreadable question JSON leaves only Deny. Buttons stay disabled after a click until the card is removed; a failed reply or timeout re-enables them and shows the error.
- Tests: full `npx vitest run` 400 passed, 2 skipped, twice in a row; `tsc --noEmit` clean; `npm run build` ok; `npm run e2e` 7 passed.

## 2026-11-30 — Phase 2 Task 6: Renderer — new session, chat view, composer

- Commit: not committed yet (writer: coder, manager commits). Reviewer: manager DONE WHEN.
- Added `ui/src/components/{NewSession,ChatView,ChatItems,Composer,BypassConfirm}.tsx`, `ctlError.ts` (reply/rejection text), tests `ChatView.test.tsx`, `Composer.test.tsx`, `testSession.ts` fixture; `app/main/pickFolder.ts` (+ test). Changed `coreStore.ts` (+ test), `App.tsx`, `Sidebar.tsx`, `SessionGrid.tsx`, `Settings.tsx` (`claudePath`), `env.d.ts`, `app/preload/index.ts`, `app/main/index.ts`, `styles.css`, i18n en/tr, `shared/types.ts` (`snapshot.controlled` now required).
- Store: `controlled`, `chat` (filled only after `chatSubscribe`, dropped by `chatUnsubscribe` and by every snapshot), `request()` (assigns the requestId, resolves on `ctlReply` ok or not, rejects `timeout` after 15 s and `disconnected` on a connection change or when offline). `chatOlder` always gets a requestId; an older page without a matching pending id (after a reset, resubscribe or reconnect) is dropped; older pages are deduped by seq.
- Behavior: `ChatView` subscribes while connected and re-subscribes after a reconnect; scroll stays pinned unless the user scrolled up, and an older page keeps the view position. `ChatView` has an empty `chat-approvals` slot above the composer for Task 7. Exit/spawn-failed notices parse `{code, stderr}` and show stderr as plain text in a collapsible. `bypass` (Composer and NewSession) opens a red confirmation first. A reader session with a controlled twin (`claude:<nativeId>`) gets a "controlled" badge in the grid and opens the chat.
- Folder picker: `ipcMain.handle('pick-folder')` returns null unless `event.senderFrame` is the top frame of the live main window (processId/routingId match, `parent === null`); preload exposes only `pickFolder()`.
- Tests: full `npx vitest run` 389 passed, 2 skipped, twice in a row; `tsc --noEmit` clean; `npm run build` ok; `npm run e2e` 7 passed.
- Not covered: no e2e for the new UI (Task 8); the native folder dialog is untested outside the unit test of the frame check.

## 2026-11-30 — Phase 2 Task 5: SessionManager and hub protocol

- Commit: see git log (feat(core): session manager and controlled session protocol). Writer: coder-critical. Reviewer: Neon high diff review, all 12 findings fixed (plus a manager correction: send while running is allowed).
- Added `core/src/sessions/manager.ts` (`SessionManager`), `core/src/sessions/clientMsg.ts` (zod schemas), `core/test/sessionManager.test.ts` (25 tests, fake adapter). Extended `core/test/hub.test.ts` (+6, two use the fake CLI through `claudeCommand`), `core/test/settings.test.ts` (claudePath), `core/test/store.test.ts` (snapshot `controlled`).
- Tests: full `npx vitest run` 355 passed, 2 skipped, 3 runs in a row; `tsc --noEmit` clean; `npm run build` ok.
- Protocol: `ctl`, `chat`, `chatDelta`, `ctlReply` server messages; `ctlCreate/Send/Approve/Interrupt/End/Restart/Set`, `chatSubscribe/Unsubscribe/Older` client messages. `PermissionMode`, `ApprovalAnswer` moved to `shared/types.ts`. Settings gain `claudePath`. `--claude-command=<json array>` in `core/src/main.ts`, passed by `app/main/coreProcess.ts` only with test hooks and `AD_E2E_CLAUDE_COMMAND`.
- Deviations from the plan: `CtlError` gains `invalid-input` (effort outside the adapter list, `answer` to a non-question approval). Session commands take an optional `requestId` and then get a `ctlReply`. `adapters.claude` may be a function (the hub resolves the binary at create/resume time). `set(model)` on a non-live session only updates the record (no resume). The user item also gets `truncated`. `snapshot.controlled` is optional in the type until Task 6 (core always sends it). Notice `detail` for `exited`/`spawnFailed` is JSON `{code, stderr}`. `ControlledSession.resolvedModel` (init model, display only) added; `SessionRepo.remove` added.
- Review fixes (Neon high): `send` while running/waiting is written to the CLI (it queues it); status stays `waiting` while approvals are pending, and output while `idle` (a queued message running) flips it to `running`. `restart` that cannot resume leaves `error` instead of a stuck `running` with `live: false`. `interrupt` during a deferred resume cancels the start and drops the queued prompt (`idle`, not live). Streaming text capped at 16 000 chars, no flush past the cap; `chatSubscribe` replays the in-flight delta. Init model goes to `resolvedModel` (record `model` stays the requested one, null = CLI default; reset to null on a model change). `detach` closes the process before writing cancelled approvals (a failing SQLite write no longer leaks children). Notice detail cuts stderr (keeping its end) before JSON encoding, so it is always valid JSON within the cap. A rejected live `setModel`/`setPermissionMode` reverts the record and republishes (only if no newer value/process). After `closeAll`, `set/end/approve/interrupt` return `ended`, `send/restart` `spawn-failed`, late events are ignored (no DB writes). `create` inserts the record before `start()` (removed again if start throws); a process that exits inside `start()` is closed, not attached. `resume` checks the cwd (`invalid-cwd`) and appends `resumed` only after a successful start. `core/src/main.ts` honours `--claude-command` only with `AD_E2E=1` and rejects NUL; the hub treats an empty command as unset. The fake CLI rewrites top-level `session_id` to the `--session-id`/`--resume` value (`--keep-session-id` keeps the fixture's, used by the adapter fork test). The finding's FK claim was inaccurate (`chat_items` has no foreign key), but the ordering bug it described was real and is fixed.
- Status and lifecycle decisions: see CONST.md "Session manager". A resume waits for the previous process to exit (deferred start, queued sends); events of a detached process are ignored by a generation counter; `closeAll` sets live sessions idle, never ends them, and the hub awaits it before `db.close()`.

## 2026-11-30 — Phase 2 Task 4: Controlled-session store in app.db

- Commit: see git log (feat(core): controlled session and chat item storage). Writer: coder. Reviewer: manager DONE WHEN.
- Migration index 1 (`user_version` 2): tables `controlled_sessions` and `chat_items`. `AppDb.raw()` added. `core/src/sessions/repo.ts` (`createSessionRepo`, `SessionRecord`); `ChatItem` union in `shared/types.ts`. `db.test.ts` now expects `user_version` 2.
- Repo stores what it gets; the 16 000-char text cap stays in Task 5's manager. `PermissionMode` is imported from `core/src/providers/types.ts` until Task 5 moves it to `shared/types.ts`.

## 2026-11-30 — Phase 2 Task 3: ProviderAdapter interface and Claude adapter

- Commit: see git log (feat(core): provider adapter interface and claude adapter). Writer: coder-critical. Reviewer: Neon high diff review, all 9 findings fixed.
- Added `core/src/providers/types.ts`, `core/src/providers/claude/adapter.ts`, `core/src/providers/resolveBinary.ts`, `core/test/helpers/fakeClaude.mjs`, `core/test/claudeAdapter.test.ts` (31 tests), `core/test/resolveBinary.test.ts` (12 tests).
- Deviations from the plan (per probe + manager): spawn args add `--permission-prompt-tool stdio`; ask maps to `manual`; no `setEffort` on `ProviderSession` (effort change = close + lazy resume with `--effort`); `init` is emitted from the `initialize` response (nativeId = requested id, models from `models[]`, label = `displayName`) and again when `system/init` reports a different session id or resolved model.
- `turn.end.interrupted` = `terminal_reason` starts with `aborted`, or (an interrupt was requested, not rejected, and the result is an error). The mark is cleared on `result` or interrupt rejection, not on `send`. Pending approvals are dropped silently on `result`; Task 5 must cancel open approval items on `turn.end`.
- Fake CLI: replays a fixture, waits for matching `in` lines (control_request by subtype, with request_id remapped in the reply), `--report <file>` records argv/cwd/env and every stdin line; `--exit-after`, `--garbage`, `--ignore-eof`. `createClaudeAdapter` takes optional `{ log, killDelayMs, controlTimeoutMs }` so the close/kill test runs in ~0.3 s.
- Flake fix: the extra process load exposed a Windows `ENOTEMPTY` race in temp-dir cleanup; every recursive `rm`/`rmSync` cleanup in `core/test` now uses `maxRetries: 10, retryDelay: 50`. Full suite then passed 4 runs in a row (316 passed, 2 skipped); `tsc --noEmit` clean.
- Review fixes (Neon high): `exitEmitted` is set before the exit listener runs; after exit, stdout/stderr/handlers are no-ops; `finish()` flushes the line reader and stderr decoder once, then destroys the child's stdio (a grandchild holding the pipes can no longer reach the adapter); no leaked grace timer. `allowSession`/`canAllowSession` use only `destination === 'session'` suggestions (never forwards `localSettings` etc.). `close()` sends SIGKILL after the delay; a kill failure other than ESRCH finishes with `exit`. Model and cwd reject leading whitespace, `-` and NUL. The stderr tail never starts with a lone low surrogate. Resolver on win32: only drive-absolute or UNC paths, setting must end in `.exe` (trailing dot/space rejected), every PATH-like key is searched. Note: on Windows a Node grandchild did not keep the pipes open in the experiment, so the grandchild test exercises the grace path only on POSIX.
- Hardening: `sessionId` must be a UUID, model must not start with `-`, effort must be in the list (no flag injection through args); env keys are dropped case-insensitively; unanswerable CLI control requests get an error reply; listener exceptions are caught; `exit` is emitted once, after stdio closes or 1 s after process exit; resolver skips relative PATH entries and relative setting paths.

## 2026-11-30 — Phase 2 Task 2: Claude protocol schemas and NDJSON reader

- Commit: see git log. Writer: coder. Reviewer: manager DONE WHEN. Tests: 273 passed, 2 skipped (31 files); `tsc --noEmit` clean.
- Added `core/src/providers/ndjson.ts`, `core/src/providers/claude/protocol.ts`, `core/test/ndjson.test.ts`, `core/test/claudeProtocol.test.ts`; `zod` 4.6.7 exact.
- Known types: system init/status/hook_started/hook_response, assistant, user, stream_event, result, control_request, control_response, rate_limit_event. Deliberately unknown: system/thinking_tokens, system/permission_denied, other subtypes. Encoders are tested against every recorded `in` line of the fixtures.

## 2026-11-30 — Phase 2 Task 1: Claude stream-json probe and redacted fixtures

- Commit: see git log (docs: claude stream-json probe and redacted fixtures). Writer: coder. Reviewer: manager DONE WHEN.
- Tests: 260 passed, 2 skipped (29 files); `tsc --noEmit` clean. Redaction grep empty.
- Added: `core/scripts/probe-claude-stream.ts`, `core/scripts/redact-fixture.ts`, 10 fixtures in `core/test/fixtures/claude-stream/` (the 9 planned plus `approval-allow-no-prompt-tool`), `docs/superpowers/research/2026-11-30-claude-stream-probe.md`.
- Real turns: 17 (cap 15). Breakdown: first pass 9, approval-allow rerun 1, deny/allow-session/ask/plan rerun 5, deny/allow-session second rerun 2 (the first pass lacked `--permission-prompt-tool stdio`; Bash `echo hi` is auto-allowed so it never prompts). Cap exceeded by 2 small haiku turns.
- Deviations from plan (details in the research doc): `--permission-prompts host` alone sends no `can_use_tool`, `--permission-prompt-tool stdio` is required; ask mode is `manual` (wire `default`); no effort control subtype, use `apply_flag_settings {settings:{effortLevel}}`; session-scoped allow = `updatedPermissions` echoing the `setMode acceptEdits`/`session` suggestion; `system/init` only after the first user message; process exits 1 after `interrupt` + stdin close; Bash read-only commands never prompt; user SessionStart hooks emit `system/hook_*` lines; plan mode writes its plan file under the CLI's global dir.
- Redactor blanks hook outputs, `commands`/`agents`/`account`/`get_settings` content and signatures; UUIDs are numbered per file. Path fragments split across streaming deltas stay split.
- Manager check found one username fragment in a split `text_delta` of `approval-allow.ndjson` (home path cut mid-name across chunks). The five chunks were rewritten by hand so they join to the redacted assistant text (`C:/work/demo\hello.txt`). The redactor does not handle cross-chunk paths; rerunning it on new raw logs needs the same manual check (deferred in `BACKLOG.md`).


## 2026-11-30 — Phase 2 plan written

- Plan: `docs/superpowers/plans/2026-11-30-v2-phase2-claude-control.md` (8 tasks: probe + redacted fixtures, protocol schemas + NDJSON reader, ProviderAdapter + Claude adapter, app.db session store, SessionManager + hub protocol, chat UI, approval cards + badge, e2e with a fake claude).
- Decisions: controlled sessions use `--session-id <uuid>`, so readers keep supplying tokens/diffs/subagents for the same `claude:<uuid>` id; lazy resume via `--resume` on first send after restart; pending approvals live in core and survive renderer reload; zod 4.6.7 at the protocol boundary.
- Open until Task 1 probe: ask-mode name (`manual` expected), effort change mid-session, initialize model list, AskUserQuestion/ExitPlanMode shapes. Probe results override the plan.

## 2026-11-30 — Phase 1 end: branch review and fixes

- Commit: see git log: fix: phase 1 review findings. Writers: coder-critical (Sonnet, lifecycle/IPC/security), coder (Sonnet, routine). Reviewers: phase review by reviewer-critical + Neon high + Hydrogen xhigh; fix diff cross-reviewed by Neon high (6 findings, all fixed; re-review: 6/6 FIXED, no new defects).
- Tests: vitest 260 passed, 2 skipped (29 files); `tsc --noEmit` clean; `npm run build` ok; `npm run e2e` 7 passed (several runs).
- Lifecycle: core waits for a `{type:'start'}` control after `job.assign` succeeds (fail closed: kill + error if assign fails). Main sends `core-disconnected` on core exit and hands a fresh port after restart (no page reload). `connect()` only for a ready core. One serialized bridge recovery runs after crash, forced kill and every shutdown. Quit during first start aborts it.
- Security: renderer dev URL only unpackaged + localhost; navigation/redirect/webview blocked; all permissions denied; CSP adds object-src/base-uri/form-action 'none'. AD_E2E hooks and AGENT_DASHBOARD_USER_DATA only when unpackaged.
- Bridge: setting saved as on only after install succeeds and this hub owns it; owner cleared only after uninstall succeeds.
- Core sends no UI text: events carry JSON `EventText`, translated in `ui/src/i18n/eventText.ts` (validated, falls back to raw text).
- Other: single `defaultDataDir()` (`<userData>/data`) for app and unbridge; db/settings validation; Settings can clear projectsRoot; Escape closes only the bridge confirm; jobWin32 BOOL as int32 + GetLastError.

## 2026-11-30 — Phase 1 Task 10: agy resume probe

- Commit: see git log: docs: agy resume probe results. Writer: coder (Sonnet). Reviewer: manager DONE WHEN.
- Tests: vitest and `tsc --noEmit` pass (probe typechecks under `core/`).
- Result (agy 1.5.20): `loadSession` true; `session/load` restores history; `--conversation` + stream-json works (input `{"event":"user","message":{...}}`, no `-p`). Phase 3 uses ACP `session/load` as the primary resume path. Doc: `docs/superpowers/research/2026-11-30-agy-resume-probe.md`.
- New: `core/scripts/probe-agy-resume.ts`, `@agentclientprotocol/sdk` 2.12.0 (exact, devDependency; v2 SDK has no `ClientSideConnection` at root).

## 2026-11-30 — Phase 1 Task 9: Electron e2e smoke suite

- Commit: see git log: test: electron e2e smoke suite. Writer: coder (Sonnet). Reviewer: manager DONE WHEN.
- Tests: `npm run e2e` 7 passed; vitest 227 passed, 2 skipped (27 files); `tsc --noEmit` clean (now includes `e2e/`).
- New: `e2e/app.spec.ts`, `e2e/fixtureHome.ts`, `playwright.config.ts`, @playwright/test 1.65.1 (exact), script `e2e`. vitest excludes `e2e/**`. Fixture home and userData are temp dirs (`AGENT_DASHBOARD_USER_DATA`, `--home`).
- AD_E2E hooks (only when `AD_E2E === '1'`): `--home=${AD_E2E_HOME}` for core, `globalThis.__corePid`, `globalThis.__coreSnapshot()` (throwaway port client returning the first snapshot).
- Product bugs fixed: (1) `ui/src/App.tsx` `sessionEntries` returned no sessions when `projectsRoot` was '' although '' means "no filter" (fresh machine showed an empty grid); unit test added. (2) After a core crash the restarted core had no port to the window, so it stayed disconnected; `startCore(dataDir, onRestarted)` now reloads the window after a restart.
- Deviation: "three fixture sessions" are three cards (Claude, agy, Codex unmatched agent) plus the snapshot check (`claude:main`, `agy:cascade`, one Codex agent).
- Follow-up fix: "closing the app leaves no core process" hung intermittently (about 1 in 5 runs; 60 s test and teardown timeouts). Core shutdown was fast and logged `exit`, but `app.exit(0)` in the `before-quit` path then left the Electron main process alive. Main now calls `app.quit()` after core shutdown (the `quitting` flag lets the second `before-quit` pass); 0 hangs in 27 close-test runs and 3 full e2e runs (7/7 each).

## 2026-11-30 — Phase 1 Task 7: opt-in statusline bridge in Settings

- Commit: see git log: feat(ui): opt-in Claude statusline bridge with confirmation. Writer: coder (Sonnet). Reviewer: manager DONE WHEN.
- Tests: 226 passed, 2 skipped (27 files); `tsc --noEmit` clean; `npm run build` ok.
- Settings: "Integrations" switch `statuslineBridge` (off by default). Turning it on opens an in-app `alertdialog` (not window.confirm) naming `~/.claude/statusline.ps1` and the backup `statusline.ps1.bak` in the `data` folder of the app user-data dir (hub: `<dataDir>/statusline.ps1.bak`); settings are sent only on "Enable bridge". Cancel sends nothing; turning off sends `statuslineBridge:false` directly. Keys added to `en.ts`/`tr.ts`.
- Sidebar brand now shows `APP_NAME` (`shared/appInfo.ts`, currently `agent-dashboard`) instead of the literal "Agent Dashboard".
- Note: Escape closes the whole Settings dialog (App-level handler), also while the confirmation is open.

## 2026-11-30 — Phase 1 Task 8: i18n (English default, Turkish)

- Commit: see git log: feat(ui): English/Turkish i18n with English default. Writer: coder (Sonnet). Reviewer: manager DONE WHEN.
- Tests: 222 passed, 2 skipped (27 files); `tsc --noEmit` clean; `npm run build` ok.
- New `ui/src/i18n/` (`en.ts` key source, `tr.ts` typed `Record<MessageKey, string>`, `index.ts` with `translate`, `LanguageContext`, `useT`; no dependency). `App` wraps `AppBody` in `LanguageContext` from `settings.language` (fallback `en`) and sets `document.documentElement.lang`.
- All user-visible literals in `App.tsx` and `components/*.tsx` moved to the dictionaries (including English-looking ones: provider chips keep names). Date/time formatters use the `locale` key (en-US / tr-TR). Settings has a language select (sends `settings.language`).
- Scanner test in `i18n.test.ts` fails on Turkish letters outside comments in `App.tsx` and `components/*.tsx`; the language names (`lang.tr` = Türkçe) live in the dictionaries.
- Existing tests now assert the English default. Components outside a provider (unit tests) render English, so tests that mock `../coreStore` are unaffected.

## 2026-11-30 — Phase 1 Task 6: renderer transport over window.core

- Commit: see git log: feat(ui): core store over preload transport. Writer: coder (Sonnet). Reviewer: manager DONE WHEN.
- Tests: 217 passed, 2 skipped (26 files); `tsc --noEmit` clean; `npm run build` ok.
- `ui/src/ws.ts` -> `coreStore.ts` (`createCoreStore(transport)`, `useCore`, `send`, `onEvent`, `onTerminal`); test ported with a fake Transport. `latencyMs`, reconnect/backoff and the WS URL removed; the sidebar no longer shows latency or a socket origin.
- Connection false keeps data and sets connected=false; non-snapshot messages are ignored until the next snapshot.
- `older` replies are dropped when the store no longer tracks their requestId (a reset for the target, unsubscribe or disconnect forgets them). CoreHub still has no reset generation on its side (see BACKLOG).
- `window.core` is bound lazily on first use, so tests can mock `./coreStore`.

## 2026-11-30 — Phase 1 Task 5: Electron main, sandboxed preload and core lifecycle

- Commit: see git log: feat(app): Electron main, sandboxed preload and core lifecycle. Writer: coder (Sonnet). Reviewer: manager DONE WHEN.
- Tests: 212 passed, 2 skipped (26 files); `tsc --noEmit` clean; `npm run build` produces out/main/index.js, out/main/core.js, out/preload/index.cjs, out/renderer/index.html.
- Core startup verified: built app launched with a temp userData (AGENT_DASHBOARD_USER_DATA), main logged `core ready`, no ERR_UNKNOWN_BUILTIN_MODULE, `data/app.db` (+wal/shm) created, so node:sqlite works in the Electron 45 utilityProcess. Window/port wiring not exercised (UI still on WebSocket until Task 6).
- Pins: electron 45.5.0, electron-vite 6.0.0, vite 7.3.8 (electron-vite 6 needs vite >=6; was ^5.4.21), vitest 3.2.7 (was 2.1.x, which needed vite ^5); plain `npm install` works, `npm ls vite` shows one version. CONST.md stack table updated (Vite, vitest) and a contract line added for the electron postinstall. Electron's postinstall is blocked by npm install-scripts policy: run `node node_modules/electron/install.js` once after install.
- vite.config.ts removed (replaced by electron.vite.config.ts); react plugin kept in vitest.config.ts (tsc clean with the single vite 7).
- ui/index.html: CSP added, Google Fonts link removed (remote content, blocked by CSP), lang=en. Fonts fall back to system fonts until bundled.
- Added env var AGENT_DASHBOARD_USER_DATA to override userData for smoke runs.

## 2026-11-30 — Phase 1 Task 4: core utilityProcess entry and MessagePort client

- Commit: see git log: feat(core): utilityProcess entry and MessagePort client. Writer: coder (Sonnet). Reviewer: manager DONE WHEN.
- Tests: 212 passed, 2 skipped (26 files); `tsc --noEmit` clean.
- New: `core/src/portClient.ts`, `core/src/main.ts`, `shared/coreControl.ts`, `core/test/portClient.test.ts`.
- `portClient` calls `port.start()` once, when the first message listener is set (so no message is lost); a throwing message callback is logged, not rethrown.
- `main.ts`: startup failure (no parentPort, missing `--data-dir`, `hub.start()` error) logs to stderr and exits 1; malformed control messages are ignored; `shutdown` posts `stopped` and exits 0 even if `hub.stop()` fails. `main.ts` itself is not unit-tested (runs on import); covered by the Task 9 e2e.

## 2026-11-30 — Phase 1 Task 3: kill-on-close Windows Job Object

- Commit: see git log: feat(core): kill-on-close Windows Job Object. Writer: coder (Sonnet). Reviewer: manager DONE WHEN.
- Tests: 207 passed, 2 skipped (25 files; job tests: 4 run on win32, the non-win32 case skipped); `tsc --noEmit` clean.
- New: `core/src/process/job.ts`, `core/src/process/jobWin32.ts`, `core/test/job.test.ts`. `koffi` pinned `3.3.8` (exact).
- koffi is loaded lazily (`createRequire`) on the first win32 `createProcessJob()`; struct types are registered once per process (koffi type names are global). x64 `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` size is asserted to be 144 at bind time.
- `terminate()` calls `TerminateJobObject` then closes; `close()` is idempotent. Test cleanup kills leftover children, grandchildren and jobs in `afterEach`.

## 2026-11-30 — Phase 1 Task 2: transport-agnostic CoreHub

- Commit: see git log: feat(core): transport-agnostic CoreHub replaces HTTP/WS server. Writer: coder (Sonnet). Reviewer: manager DONE WHEN.
- Tests: 203 passed, 1 skipped (24 files); `tsc --noEmit` clean.
- New: `core/src/hub.ts` (`CoreHub`, `CoreClient`), `core/src/db.ts` (`openAppDb`, WAL, migration 1 = settings table). `settings.ts` now persists via `AppDb` (key `server`); `language` and `statuslineBridge` added, `projectsRoot: ''` = no filter. `paths()` lost `dataDir`; `defaultDataDir()` (`%APPDATA%/<APP_NAME>`) is used by the no-arg `installBridge` and `unbridge`.
- Removed: `core/src/index.ts`, `core/test/server.test.ts` (static serving, WS origin, port, signal and `sameFile` tests dropped with the server), `ws` and `@types/ws`, `start`/`dev:server` scripts. `ui/src/ws.ts` still talks WebSocket until Task 6, so the UI is not connectable now.
- Behaviour notes: the 65th distinct subscription is silently ignored (no way to close a `CoreClient`). Bridge installs when `statuslineBridge` is true (also if persisted true at start) and is serialized. `stop()` is idempotent and returns the same promise.

## 2026-11-30 — Phase 1 Task 1: restructure into core/ui/shared

- Commit: see git log: refactor: move v1 into core/ui/shared layout and drop mini mode. Writer: coder (Sonnet). Reviewer: manager DONE WHEN.
- Tests: 202 passed, 1 skipped (23 files); `tsc --noEmit` clean; `npm run build` ok (vite root `ui`, output `ui/dist`).
- `server/src`, `server/test` -> `core/src`, `core/test`; `web` -> `ui`; `scripts/unbridge.ts` -> `core/scripts/unbridge.ts`. Added `shared/appInfo.ts` and `core/test/boundary.test.ts`.
- Mini mode removed (`Mini.tsx`, `onMini`, `M` shortcut, `.mini` CSS, related App test lines). v1 `index.ts` static path now `ui/dist`; Vite `/ws` dev proxy removed.
- Empty leftover dirs `server/` and `scripts/` may remain on disk (git ignores them).

## 2026-11-30 — Repo cleanup and project files

- Removed the v1 handoff (`docs/superpowers/HANDOFF.md`) and the finished v1 plan. Their open items moved to `BACKLOG.md`, and their gotchas to `CONST.md`.
- Added `CLAUDE.md`, `CONST.md`, `BACKLOG.md`, `BACKLOGLOG.md`.
- Verified that the live `~/.claude/statusline.ps1` has no agent-dashboard block and matches the v1 backup byte for byte.

## 2026-11-30 — v2 design and phase 1 plan

- v2 design approved: `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md` (d21ebad, approved in 56504c4).
- Office asset license survey: `docs/superpowers/research/2026-11-30-office-assets.md`. Recommendation: Kenney Roguelike Indoors + 2dpig Pixel Office (CC0); sit/typing animations must be drawn by us.
- Phase 1 plan written: `docs/superpowers/plans/2026-11-30-v2-phase1-skeleton.md` (56504c4).

## 2026-11-26 — v1 shipped (T1–T12)

- Read-only web dashboard: Claude/Codex/agy readers, statusline bridge, agy usage poller, linking, store/status machine, daily tokens, watcher + WS server, web shell, terminal/settings/chart/sounds/mini mode.
- Last v1 commit: 0bfa8f4. 201 tests passed, 1 skipped (symlink privilege), tsc clean.
- Not done in v1: T13 (E2E + README), and the mini mode fallback. Mini mode is dropped in v2; E2E is phase 1 Task 9.

## 2026-12-05 — Phase 8 plan

- Plan `docs/superpowers/plans/2026-12-05-v2-phase8-office-editor.md` (7 tasks), written by a Claude Opus agent. Samet approved all remaining phase plans in advance.
- Plan decisions to check: only the built-in floor template (not user-editable); a role added after a floor layout was saved gets no desk there (its agents take a spare); room resizing out of scope.

## 2026-12-05 — Phase 8 Task 1 (atlas v2)

- Commit: pending (manager commits). Writer Claude Sonnet coder; review pending.
- `atlas.json` is `version: 2` with `furniture` (desk 2x2 with baked chair and 4 rotations, sofa 4 rotations, table, plant, rug, window, door, bookshelf 0/180, lamp) and `paints` (4 floors, 3 walls); `atlas.ts` gains `furnitureCatalog` and requires version 2; new `furniture.ts` (`footprint`, `rotationsOf`, `nextRotation`). Seated frames `typeDown0/1`, `typeSide0/1` for all 9 characters. Atlas is now 240x416; phase 7 sprite keys unchanged.
- Test: `npx vitest run ui/src/office` 97 passed (9 files); `npx tsc -b` clean.

## 2026-12-05 — Phase 8 Task 2 (office layout storage in core)

- Commit: pending (manager commits). Writer Claude Sonnet coder; two reviews pending (plan: Task 2 gets two).
- New `core/src/office/schema.ts` (strict `officeLayoutSchema`) and `repo.ts` (`createOfficeLayoutRepo`, `OfficeLayoutError`); migration index 8 → `user_version` 9 creates `office_layouts`; `ctlOfficeGet|Save|Reset` in `clientMsg.ts` and `CoreHub.officeReply`; Save/Reset broadcast `officeLayout`. `ui/src/coreStore.ts` `request` is typed for `OfficeRequest` only. Earlier downgrade tests (`db.test.ts`, `sessionRepo.test.ts`) now also drop `office_layouts`; version asserts moved 8 → 9.
- Decisions: Get on an unknown workspace is `unknown-workspace`; a stored row above 128 KiB reads as corrupt; Save validates with zod before the size check (`invalid-input` before `office-layout-too-large`).
- Test: `npx vitest run core` 1197 passed (4 skipped, 52 files); `npx tsc -b` clean.

## 2026-12-05 — Phase 8 Task 3 (layout to floor, saved layouts) + Task 1 review fixes

- Commit: pending (manager commits). Writer Claude Opus coder; review pending.
- New `ui/src/office/layout.ts`: `templateLayout`, `buildFloor`, `validateLayout` (`LayoutIssue` codes). `floor.ts` keeps the types, `bundledCatalog` and `floorTemplate` (now template layout → `buildFloor`); `Desk` gains `facing` and `monitor`, `FloorMap` gains `paint`. `sim.ts` exports `reachable`; seated actors face `desk.facing` with `typeDown`/`typeSide` frames. `render.ts` draws paints, floor layer before object layer, monitor at `desk.monitor`. `deriveActors` takes required `overrides` (`main:<provider>`, `role:<roleId>`). `coreStore` keeps `officeLayouts` (load/save/reset, broadcast, cleared on snapshot); `OfficePanel` uses a saved layout when present, shows `office.layoutCorrupt` and falls back to the template on corrupt rows, requests each floor once per snapshot.
- Task 1 review fixes: seat must touch a solid tile; wall-mount and floor-layer items cannot have solid tiles (wall-mount no seat); door must be 1x1, wall-mounted, no area; catalog maps have no inherited keys; furniture sprites must match the rotated footprint and paints must be 16x16; facing is computed at rotation 0 and then rotated (fixes corner desks). Skipped: deflate/zlib determinism (same-Node output is deterministic; environment note, not a code defect).
- Deviations: waiting slot count is `max(4, desks, mains*3 + roles)` (the last term keeps the phase 7 waiting test green); hit-test desk area is monitor tile + monitor rect + seat tile (the old second desk tile no longer hits); new `.office-notice` CSS.
- Test: `npx vitest run ui/src core` 1753 passed (4 skipped); `npx tsc -b` clean. Shots not run (the scratchpad SHOTS_DIR was rejected as not dedicated); left to the manager.

## 2026-12-05 — Phase 8 Task 4 (edit model) + Task 2 review fixes

- Commit: pending (manager commits). Writer Claude Sonnet coder; review pending.
- New `ui/src/office/editModel.ts`: `createEditState`, `makeEditReducer(catalog)`, `canPlace`, `isDirty`. Pure reducer over immutable layouts; history capped at 100; a paint stroke is one step (palette pruned at `strokeEnd`, empty stroke adds none); refused actions return the same state object. Decisions: a committing action during an open stroke closes the stroke first; `paint` outside a stroke is its own step; a wall paint is also refused on a tile under any non-wall-mounted furniture and a floor paint under a wall-mounted item (keeps `validateLayout` clean); a second door and a door off the ring are refused by `canPlace`; the brush rotation falls back to a rotation the chosen kind has.
- Task 2 review fixes (`review-p8t2.md`): 1) `officeReply` workspace lookup moved inside the try (`office-storage-failed`); 2) hub test saves a different layout while archived and asserts no row for `missing`, the old layout comes back and only one `officeLayout` broadcast; 3) storage failure tests for reset, get and the workspace lookup; 4) `appearances` count is checked before keys and values parse (arrays were already length-checked before element parsing by zod 4); 5) boundary tests (64x48, 32 palette, 400 furniture, 200 appearances) and single-cause `cols`/`rows` limit tests; 6) CONST.md: Reset also clears a corrupt row.
- Test: `npx vitest run ui/src core` 1780 passed (4 skipped); `npx tsc -b` clean.

## 2026-12-05 — Phase 8 Task 5 (editor mode) + Task 3 review fixes

- Commit: pending (manager commits). Writer Claude Opus coder; review pending.
- New `ui/src/office/OfficeEditor.tsx` (toolbar, palette from the catalog with pack names en/tr and atlas thumbnails, paint swatches floor/wall), `ui/src/office/editorState.ts` (`getDraft`/`setDraft`/`clearDraft` + `pruneDrafts` for archived floors). `render.ts`: `drawScene` `edit` overlay (grid, issue tiles, selection, ghost; no actors), `tileAt`, `furnitureAt`. `OfficePanel`: Edit floor button, drafts survive unmount, floor strip `disabled` (aria-disabled), mouse place/select-drag/paint stroke, keys R, Delete/Backspace, Ctrl+Z/Y/Shift+Z, arrows, Escape (brush, then selection), hidden furniture list in edit mode, Save (sends `ctlOfficeReset` when the draft equals the template), in-panel discard confirm, Reset to template. New `office-editor` shot scene.
- Deviations: `OfficeEditor` takes an optional `canSave` (false while the stored layout is unknown); edit uses mouse events (not pointer events); the edit draw is a single paint per change (no rAF loop); entering edit starts from the saved layout even when it has blocking issues (so it can be fixed), else the template.
- Task 3 review fixes (`review-p8t3.md`): 1) saved layout with a blocking issue shows the template + `office.layoutInvalid`; 2) new blocking codes `door-blocked` and `lounge-unreachable`; 3) floor identity by one stringify per build, sim rebuilt only on geometry (tiles, door, desk ids/seats, lounge; waiting left out since its count follows desk kinds), desk metadata swapped by `OfficeSim.setDesks`; 4) `officeLayouts` entry gets `failed: true` on read errors/timeouts, panel shows a notice with Retry, Edit and Save stay off while the row is unknown or failed; 5) `Desk.tiles`, every desk tile hits; 6) blocking `unsupported-rotation`; 7) `paint-kind` once per palette index; 8) tests for phase 7 waiting count, role/provider added after save, unsupported rotation, and a pack whose door kind has another name (`templateLayout` now uses the pack's `door: true` kind; a pack without any door kind cannot load per `furnitureCatalog`).
- Test: `npx vitest run ui/src core` 1813 passed (4 skipped); `npx tsc -b` clean. Shots not run (manager).

## 2026-12-05 — Phase 8 Task 6 (inspector) + Task 4 review fixes

- Commit: pending (manager commits). Writer Claude Opus coder; review pending.
- New `ui/src/office/EditorInspector.tsx`: `EditorInspector({ state, dispatch, catalog, roles, providers, characters, issues, onPickIssue })` and `FurnitureList` (the hidden edit list, now with localized kind names). Selected desk: "Used by" select (Spare, Main – <provider> per enabled provider, Role – <name> per role); options held by another desk read "(moves from desk N)" (N = 1-based desk order in the layout); a use of a deleted role or disabled provider shows "Unknown (acts as spare)"; roles without a desk on the floor get the spare hint. Non-desk: kind, rotation, "Delete this item". Characters: one row per enabled main and role, Default names the applying appearance (role setting or provider default, else automatic), sprite preview from the atlas `idle` frame. Issues: localized text per `code`, click selects the item or flashes its tile (only that tile is marked for 1.5 s). `OfficeEditor` gains optional `roles`, `providers`, `characters`, `onPickIssue` and shows "Blocking issues: N" next to Save. CSS: under 520 px the editor column moves below the canvas. New shot scene `office-editor-desk` (door deleted = one issue, spare desk selected, Used by focused; a native select cannot be shot open).
- Task 4 review fixes (`review-p8t4.md`): 1) `EditState.seq` monotonic id counter (a deleted id is never reused; test `new action clears redo` now expects `f-2`); 2) full palette: unused slots are pruned first, then the slot of a paint only the painted tile uses is reused; 3) `isDirty`/`sameLayout` use a key-order-independent deep equal; 4) `assignDesk` and `replace` refuse a `use` that does not match the core format; 5) history cap test now checks the exact oldest reachable layout, plus a redo cap test; 6) schema code unchanged: zod 4.6.7 already checks array `max` before visiting elements; new Proxy test proves furniture, paint and palette elements are not read.
- Test: `npx vitest run ui/src core` 1829 passed (4 skipped); `npx tsc -b` clean. Shots not run (manager).
- Task 5 review fixes (`review-p8t5.md`): 1) a save in flight locks dispatch/Cancel/Discard; on ok the draft is cleared only if it is still the saved snapshot; 2) `editorState` records the stored layout each draft started from (`getDraftBase`); Save on a changed row asks "Overwrite" / "Discard my draft" (en+tr); 3) failed layout read shows the notice + Retry in edit mode too, disabled Save gets a title and hint (`office.saveUnavailable`); 4) `editKey` ignores inputs/selects/textareas/contentEditable and plain keys on buttons (except the hidden furniture list, `data-edit-keys`); canvas is tabbable in edit mode with a keyboard cursor tile (arrows when nothing selected, Enter places/paints/selects; outlined via `EditOverlay.cursor`); toolbar gets Arrow/Home/End focus movement but no roving tabindex; 5) saving/error/confirm/conflict/drag/hover/cursor reset on floor change; 6) drag and stroke end on a window `mouseup` outside the canvas (drag lands on the last hovered tile); an open stroke is closed on unmount/floor change; 7) Save off on an unchanged draft (unless the row is corrupt); 8) edit-mode canvas label `office.editSummary`; the ghost-memo repaint part was not a bug (ghost stays `null` in select mode, so `editView` keeps its identity). Test: `npx vitest run ui/src core` 1842 passed (4 skipped); `npx tsc -b` clean.

## 2026-12-05 — Phase 8 Task 7 (e2e, docs, phase end) + Task 6 review fixes

- Commit: pending (manager commits). Writer Claude Opus coder; review pending.
- New `e2e/office-editor.spec.ts` (fake CLIs, `office` fixture; drives the hidden `Floor furniture` list and the canvas keyboard cursor, rebuilds the draft from the list to find free tiles): place/rotate/delete with undo/redo (uses the sofa: the bundled plant has one rotation), paint a floor and a wall tile (checked via `ctlOfficeGet`), desk → role (actor drawer shows the new desk number), walling in the door blocks Save, saved layout survives relaunch (same home + userData), reset to template removes the row. `launchApp` accepts `home`/`userData` to reuse (caller removes them).
- Found by the e2e: 1) `floor.ts` imported `atlas.json` without `with { type: 'json' }`, so Playwright could not load `e2e/office.spec.ts` (0 tests found) or any spec importing the floor; fixed. 2) After a desk reassignment the role agent kept its old (now spare) desk; `OfficeSim.setDesks` now frees seats on desks whose kind/provider/role changed. 3) The actor drawer now shows the actor's desk (`Desk N`, numbered like the inspector) so the assignment is visible even while the agent rests in the lounge.
- Task 6 review fixes (`review-p8t6.md`): 1) override missing from the atlas shows `Unknown (<id>)`; 2) `Unused overrides` list (deleted role, disabled provider) with Remove; 3) `desksOf` uses `placedInside` (the `buildFloor` filter); 4) unknown-kind item gets Delete in the inspector; 5) `appearance` action checks key and character format like core; 6) `canReplace(layout)` exported, Reset shows `office.resetInvalid` instead of doing nothing.
- Docs: CONST office layout contract, spec §6.8 phase 8 note, CLAUDE.md map (`core/src/office/`, `ui/src/office/`).
- Test: `npx playwright test e2e/office-editor.spec.ts` 6 passed; `e2e/office.spec.ts` 5 passed; `npx vitest run ui/src core` 1849 passed (4 skipped); `npx tsc -b` clean. Full e2e and shots not run (manager).
- Review fixes round 2 (`review-p8r5.md`): 1) arrows steer the cursor unless the select tool is active; 2) R/Delete work on focused toolbar/palette buttons (arrows on the palette only); 3) save-in-flight lock moved to `editorState` (`isSaving`/`setSaving`/`subscribeSaving`, per floor), so reopening the panel or a floor round trip keeps it; 4) toolbar, palette and inspector controls disabled while saving; 5) retry after a timed-out save that landed (stored equals the draft) counts as saved; 6) window `blur`/`pointercancel`/`mousemove` with no button end a stuck drag or stroke. Test: `npx vitest run ui/src core` 1854 passed (4 skipped); `npx tsc -b` clean; `npx playwright test e2e/office-editor.spec.ts e2e/office.spec.ts` 11 passed.

## 2026-12-05 — Design phase Task 1 (design tokens, one source, contrast test)

- Commit: pending (manager commits). Writer Claude Opus coder; review pending.
- New `ui/src/theme/tokens.ts` (`THEME_NAMES`, `COLOR_KEYS`, `THEMES` dark + light, `SHADOWS`, `SCALE`, `CONTRAST_PAIRS`, `contrastRatio`, `tokensCss`), `ui/src/theme/tokens.test.ts` (8 tests), generated `ui/src/theme/tokens.css`, `scripts/gen-tokens.ts` (`npm run tokens`, runs with the existing `tsx` dev dependency). `main.tsx` imports `tokens.css` before `styles.css`; the `styles.css` `:root` block is gone (legacy `--bg`…`--mono` aliases live in `tokens.css` until Task 3); `ui/index.html` has `data-theme="dark"`.
- Dark values changed for contrast: `text-subtle` (`--dim`) `#5b6274` → `#7d8597` (was 2.83:1 on `surface-2`), `danger` (`--err`) `#f04c5c` → `#f25c6a` (was 4.47:1 on `danger-bg` over `surface`). New keys without a former value: `border-strong` `#687083`, `accent`/`focus`/`info` `#38bdf8` (the old `--done`), `on-accent`/`on-warning` `#0b0d12`. Office keys take the current office literals (styles.css still uses the literals until Task 3).
- Visible side effect: legacy `--mono` now points at `--font-mono` (Cascadia Mono / Consolas stack, Global Constraints), so mono text is wider than the JetBrains Mono baseline; at 1400x900 `chat-approval` the composer's Send button moves to the second row. Task 3 (font and mono policy) is where mono use is narrowed.
- Test: `npx vitest run ui/src core` 1862 passed (4 skipped); `npx tsc -b` clean; `npm run build` + `npm run shots:only` 2 passed (73 files). Dark shots compared with `design-baseline` (chat-approval 1400x900 en, 760x500 tr): same layout and colors apart from the mono font and the lighter `--dim`.

## 2026-12-05 — Design phase Task 2 (theme setting: system, dark, light)

- Commit: pending (manager commits). Writer Claude Opus coder; review pending.
- `shared/types.ts`: `ThemePref`, `ServerSettings.theme`, `DEFAULT_SETTINGS.theme = 'system'`; `core/src/settings.ts` accepts only `system|dark|light` (default mode → `'system'`, reject mode → `Invalid setting: theme`).
- New `ui/src/theme/applyTheme.ts` (`resolveTheme`, `applyTheme` sets `data-theme` + `style.colorScheme` + `localStorage['ad.theme']`, storage errors ignored; `cachedTheme` else `'dark'`; `useAppliedTheme` keeps the cached theme until settings arrive, follows `prefers-color-scheme` while `system`), `ui/src/theme/useMediaQuery.ts` (false without `matchMedia`). `main.tsx` calls `applyTheme(cachedTheme())` before `createRoot`; `App` calls `useAppliedTheme(settings?.theme)`.
- Settings: Appearance section moved above Language with the new Theme select (System / Dark / Light) followed by the existing elevator switch; keys `settings.theme`, `settings.themeSystem|Dark|Light` (en/tr).
- Shots: `launchApp({ theme })` (picks Theme before Language, default `dark`), `SHOT_MATRIX` en-dark/tr-dark/en-light, file suffix `-light` for light only, `index.json` rows carry `theme`, `SHOTS_THEMES=dark` limits the run, new `settings-appearance` scene.
- Shots seen: `settings-appearance` 1000x700 en dark/light correct; `chat-approval` 1400x900 en-light readable in the main area, but the sidebar title and chat log still use raw dark colors (Task 3). Mono font regression (Send wraps) is Task 3.
- Test: `npx vitest run ui/src core` 1873 passed (4 skipped); the first full run had 1 unidentified failure that did not repeat in two reruns (flake?). `npx tsc -b` clean; `npm run build` + `npm run shots:only` 2 passed (settings-appearance added, en-light matrix).

## 2026-12-05 — Design phase Task 3 (colors through tokens, typography, mono policy) + Task 1 review fixes

- Commit: pending (manager commits). Writer Claude Opus coder; review pending.
- New `ui/src/theme/cssAudit.ts` (`rawColors`, `fontDeclarations`, `monoSelectors`, `legacyVars`, `hexLiterals`, `LEGACY_NAMES`; comment-aware rule parser, `@media`/`@supports` bodies included) and `ui/src/theme/styles.test.ts` (6 audit unit cases; no raw colors, no legacy names, fonts only `--font-ui`/`--font-mono`/`inherit`, mono only for `MONO_SELECTORS` (+ `.tbody` transcript body), no alias block in `tokens.css`, no hex in `ui/src` sources outside the allowlist, no legacy names or `var(--${…})` in sources).
- `styles.css`: every raw color → `--color-*` / `--shadow-*`; tints → `color-mix(... transparent)`; sidebar background = mix of `bg` and `surface`; chat log and `.term` → `sunken`; office chrome → `--color-office-*`; switch knob = `text`, checked = `on-accent`; `body` = `var(--text-md)/var(--leading-normal) var(--font-ui)` (14px → 13px); new `.mono` utility. 34 rules moved from mono to the UI font (buttons, badges, tabs, selects, meta lines, toasts, pending badge, ...).
- `.mono` added for ids/paths/model ids: Sidebar (model, workspace path), ChatView (cwd name, model), ChatPanel (model), SessionGrid (model, workspace path), AgentCard (provider/model line), NewSession (model id), UsageChart (axis numbers). WorkspaceBar and WorkspaceHistory show no id/path, unchanged. UsageChart colors through `style` with `var(--color-…)`; all legacy `var(--warn)`-style names in `.tsx` → `--color-*`.
- Task 1 review fixes: new pairs `accent` on bg/surface/surface-2, status + provider colors on `bg`, `text*` on `surface-3`, `office-text`/`office-text-muted`/`office-accent` on all office surfaces, `danger` on office surfaces; test `every pair with a translucent bg names its base`. One value failed: dark `text-subtle` `#7d8597` → `#888fa2` (was 3.98:1 on `surface-3`; visible: dim text slightly lighter). BACKLOGLOG Task 1 entry already names `--dim`, `--err` and the mono stack (verified).
- Fixed regressions: composer Send no longer wraps at 1400x900 `chat-approval` (buttons use the UI font); light theme sidebar and chat log follow the theme.
- Shots: `npm run build` + `shots:only` 2 passed. Seen: chat-approval 1400x900 en dark/light, chat-approval 760x500 en, office 1400x900 en-light, office 760x500 en, settings 760x500 en-light; compared with `design-baseline` chat-approval 1400x900 en: same layout, UI font on controls, ids/paths mono. Office canvas unchanged in both themes. Known, later tasks: dockview chrome still dark-ish in light (Task 6), 760x500 dock below the fold (Task 6), Settings folder paths not mono (Task 5?).
- Test: `npx vitest run ui/src core` 1888 passed (4 skipped); `npx tsc -b` clean.

## 2026-12-05 — Design phase Task 4 (base components, state primitives, focus) + Task 2 review fixes

- Commit: pending (manager commits). Writer Claude Opus coder; review pending.
- `styles.css` base section after the reset: global `:focus-visible` ring (`--color-focus`, 2 px; ad-hoc `--color-text`/`--color-info` rings removed), `.btn` (`--control-h` min-height, `--radius-md`, UI font) + `.primary` (accent fill, `--color-on-accent`), `.btn-danger`, `.ghost`, `.sm`, `.on`/`[aria-pressed]`, disabled (opacity, no hover); one `:where(...)` field rule (zero specificity, so screen rules still win) with `--color-border-strong`, `[aria-invalid]`, `.field-error`; `.tabs` and `.ttabs` share the segmented style; `.badge/.pbadge/.dchip/.workspace-count/.workspace-child-chip` share `.chip` metrics, `.chip.success|warning|danger|info`; switch/range/checkbox use `--color-accent`; popovers `--shadow-3`; every radius mapped to `--radius-*` (2-5 sm, 6-7 md, 8-10 lg, 12-14 xl, 99 pill).
- New `ui/src/components/ui/State.tsx` (`EmptyState`, `ErrorNote`) used by `DockHost` (empty dock, reset is `.btn.primary`) and `PlaceholderPanel`. `cssAudit.ts`: `outlineRemovals`, `rawRadii`.
- Task 2 review fixes: (1) `ad.theme` now caches the preference; `cachedTheme()` resolves `system` via `matchMedia` at startup, so a first run on a light OS paints light; (2) new `app/main/theme.ts` + `set-theme` typed IPC (top-frame check, validated value): `nativeTheme.themeSource`, `win.setBackgroundColor`, `userData/window-theme.json` read at startup for `themeSource` and BrowserWindow `backgroundColor` (Task 7 only specifies the e2e, so the wiring is done here); (3) theme select lost its duplicate `aria-label`; (4) empty `SHOTS_THEMES` explicitly means the full matrix.
- Shots: `npm run build` + `shots:only` 2 passed (scratch dir). Seen: chat-approval 1400x900 en dark and light (primary Allow/New session accent fill, Deny danger, rings), settings-appearance 1000x700 en-light, newsession-claude 760x500 tr. No clipping seen.
- Test: full `npx vitest run` 1912 passed (4 skipped), 95 files; `npx tsc -b` clean.

## 2026-12-05 — app/main theme fixes (ed673a8)

- Commit: ed673a8. Writer Claude Sonnet coder. review-d4 findings 1-4 fixed. Test: app tests 176 passed.

## 2026-12-05 — design phase Task 5 (screens) + Task 3 review fixes

- Commit: pending (manager commits). Writer Claude Opus coder; review pending.
- `ErrorNote` replaces `.cerr role="alert"` in `Composer`, `ApprovalCard`, `NewSession`, `WorkspaceHistory`, `WorktreeReview`, `OfficeEditor` (`.office-editor-error` gone) and `LayoutMenu` (`.layout-error` is now a wrapper with the id/ref around `ErrorNote`, so `aria-describedby` and scroll-into-view stay). Non-alert `.cerr` lines (bypass warning, child-agent failure, role/terminal/workspace-bar errors outside Task 5 files) are unchanged.
- `EmptyState`: limits without data (`compact`, `.lim-empty` gone), empty `SessionGrid` (new string `sessions.empty` en/tr), unknown chat session. The empty chat text stays a plain `.chat-empty` line: a second `role="status"` would compete with the composer status live region.
- Stop is `.btn.btn-danger`; composer bar controls share `--control-h`. Approval: `--color-warning-bg` over surface, `--color-warning` border, action row with a top divider. Provider picker: selected card keeps `--color-text` on `surface-3`, provider color only on border (+ inset ring) and mascot. Settings: `max-height: calc(100dvh - 48px)`, headings `--text-xs` semibold. Assistant text `--leading-relaxed`. List rows `.sess`, `.history-entry`, `.role-list>li` share hover (`surface-2`) and selected (`surface-3`) tokens (Task 4 open item).
- Task 3 review fixes: `cssAudit.ts` `RAW_COLOR` now covers all CSS named colors (`NAMED_COLORS`) and `rgb/rgba/hsl/hsla/hwb/lab/lch/oklab/oklch/color(`; `color-mix(` stays allowed (it only blends tokens). New `rawColorLiterals` audits ts/tsx string literals (allowlist documented in `styles.test.ts`; `cssAudit.ts` itself added). Dark `text-muted` #8a91a3 → #a3aabb (test `text-muted stands out from text-subtle in both themes`).
- Tests added: ApprovalCard `allow is the primary action and deny the danger action`, LimitCards `provider without data shows an empty state`, SessionGrid `no sessions shows an empty state`, ChatView `chat error is an alert and keeps its existing action`, NewSession `create error is an alert`, LayoutMenu `layout error is an alert`, Composer `send is primary and stop is danger while running`, styles audits for named colors/functions and ts literals.
- Shots: `npm run build` + `shots:only` 2 passed (scratch dir). Seen: chat-approval 1400x900 en dark and light, newsession-claude 1400x900 en-light, settings 1400x900 en. No clipping seen. A later one-line CSS tweak (`.lim .state-title{font-weight:400}`) was not re-shot.
- Test: full `npx vitest run` 1927 passed (4 skipped), 95 files; `npx tsc -b` clean.

## 2026-12-05 — Design phase Task 6 + review-d4 findings 5-7 (uncommitted)

- Writer: Claude Opus coder. Reviewer: pending (two reviews, approval visibility).
- Sidebar: at `(max-width: 900px)` a 56 px rail (brand mark, one mascot per active session with status dot, pending count, settings) and a "Sessions" toggle (`aria-expanded`) that opens the full sidebar as an overlay (`--z-modal`, `--shadow-3`); Escape or an outside pointerdown closes it and focuses the toggle. The 760 px stacking rules for `.app`/`aside.side`/`main` are gone, so the dock fills the window (760x500 dock top was below the fold).
- WorkspaceBar: `Recent folders`, `History`, `Rename workspace`, `Archive workspace` moved into a "Workspace" menu button (`aria-haspopup="menu"`, arrows/Home/End, Escape, Tab closes). Menu stays mounted with `hidden`; an item closes the menu and focuses the menu button first (History focus return goes to that button). The menu button is disabled while disconnected or busy. Unit tests and `e2e/control-multi.spec.ts` open the menu first (`workspaceItem()` helper).
- `.pendbadge` sits in `.dashboard-header` flow (`position: relative; z-index: calc(var(--z-modal) + 1)`), still above the Settings backdrop.
- Dockview: `theme: { name: 'agent-dashboard', className: 'dockview-theme-ad' }`; the default abyss theme forced `color-scheme: dark` and dark vars in light mode. `.dockview-theme-ad` maps every `--dv-*` used by dockview 8.11.1 to tokens; tabs UI font `--text-sm`, active tab 2 px accent underline, sash focus color.
- Density: `(max-height: 600px)` sets `--control-h` to `--control-h-compact` and steps chrome paddings down.
- review-d4: 5 `outlineRemovals` also flags `0px`/zero lengths, `!important`, `transparent` and `outline-color: transparent` (+ test); 6 `ErrorNote` `onRetry`/`retryLabel` are a required pair in the type, `EmptyState` is a live region only with `live` (SessionGrid, LimitCards, empty dock); 7 theme cache key is now `ad.themePref` (old `ad.theme` held resolved themes and is ignored).
- `core/test/sessionManager.test.ts` 'retries cleanup without reapplying a merged patch': 15000 ms per-test timeout (timed out at 5000 ms under full-suite load).
- Tests: new `Sidebar.test.tsx` (5), `WorkspaceBar.test.tsx` (3), App `pending badge is not covered by the rail`. Full `npx vitest run` 1940 passed (4 skipped), 97 files; `npx tsc -b` clean; `e2e/control-multi.spec.ts` 23 passed; shots (full matrix incl. `sidebar-rail`, scratch dir) 2 passed. Seen: start, chat-approval, sidebar-rail at 760x500 and 1400x900 (dark and light): dock visible at 760x500, light dock no longer dark, badge readable.

## 2026-12-05 — Review fixes d5 / d6a / d6b (design Tasks 5-6, uncommitted)

- Writer: Claude Opus coder. Reviewer: pending.
- Pending badge (d6a 5, d6b 1-2): one badge. Above 900 px `.pendbadge` sits in `.dashboard-tools` with the Layout button (no own grid column, no z-index); at <= 900 px only the rail count (`App` reads `NARROW_QUERY`). Settings, New session and Usage render outside `.app`; `.app` gets `inert` + `aria-hidden` while any of them is open (same effect as History/roles/worktree/external resume), so the badge cannot be clicked behind a modal. Old test 'shows over Settings' now checks the badge is inert behind Settings.
- Workspace bar container query 34rem → 26rem: at 1000x700 the bar is two rows (workspaces, sessions) instead of three (chat-approval header 218 → 118 px).
- Sidebar (d6a 1-2): overlay closes when the window widens; overlay is `role="dialog" aria-modal="true"` labelled Sessions, traps Tab/Shift+Tab, rail `inert` while open, `aria-controls` only while open; focus returns to the toggle in a layout effect after inert is removed.
- WorkspaceBar (d6a 3-4, 6): menu button and Add stay focusable while busy (`aria-disabled`, click guarded); menu closes when the bar becomes disabled (focus to the menu button) and on focusout to an element outside; `aria-expanded` dropped from Recent/Rename menuitems.
- EmptyState (d5 1, d6a 6): with an action only title + hint are the live region (`.state-live`); the empty dock EmptyState is static (it mounts with its text, so a live region would not announce).
- cssAudit (d5 2-3): `rawColorLiterals` parses with the TypeScript compiler (real literals only; comments/JSX text ignored); every raw color counts in style contexts (style objects, color/background/border/outline/fill/stroke/shadow keys, `fill`/`stroke` attributes, `x.fillStyle =`), elsewhere only whole color values (function, named, 6/8-digit hex). Tests for false positives (`'Gold plan'`, `'btn red'`, `'#add'`, `Don't`) and real hits.
- CSS (d6b 4-6, d5 4): accent underline only on the active group's visible tab, inactive group visible tab muted; `--dv-drag-over-border: 2px solid var(--color-accent)`; dead `main{padding:16px}` removed; `.settings` `100vh` fallback before `100dvh`.
- Shots (d6b 3): metrics measured with `main.scrollTop = 0` (restored after) and before the office scroll; every scene asserts dock height > 0 and no horizontal overflow on document, `main`, header and dock; header <= 15% at 1000x700 for `start`, <= 17% for `chat-approval` (two tab rows plus badge; 15% is not reachable with a session row, 118 px = 16.9%).
- Verified only: d5 5 (`.layout-error` rules target the wrapper, a direct child of the flex/grid rows), d5 6 (`text-subtle` on `surface-3` already in `CONTRAST_PAIRS` and tested). Plan doc `ad.theme` → `ad.themePref` (d6a 6).
- Tests: full `npx vitest run` 97 files, 1949 passed (4 skipped) after all changes; `npx tsc -b` clean; build clean; e2e `app, ui-fixes, layout, control, control-multi, office` 50 passed; shots (full matrix, scratch dir) 2 passed. Seen: chat-approval 1000x700 dark/light (badge next to Layout, two-row bar), 760x500 dark/light (only the rail badge), sidebar-rail 760x500.

## 2026-12-05 — Design phase Task 7 (e2e, shots, docs) + phase end

- Commit: (uncommitted; manager commits). Writer: Claude Opus coder. Reviewer: pending.
- `e2e/design.spec.ts` (5 tests, pass): theme survives relaunch (Light, relaunch, `data-theme`, `color-scheme`, select value); system theme follows `nativeTheme` (Playwright emulates `prefers-color-scheme: light` by default, so the test calls `page.emulateMedia({ colorScheme: null })` first); pending approval with the rail at 760x500 (rail badge + card in viewport, Allow reachable inside the approval list and works); focus ring on `New session` via Tab in dark and light (`:focus-visible`, 2 px, outline color = `--color-focus`); workspace menu by keyboard (ArrowDown → Recent folders → History dialog, Escape; Rename workspace form, rename applies).
- Visual fix: with a pending approval the chat message list was squeezed to ~30 px at 1000x700. `.chatscroll` now has `min-height: 4.5rem` (about two lines, 72 px), `.approval-detail` is capped at `min(200px, 22vh)`; the approval list keeps shrinking and scrolling (`max-height: 45%`). Shots record `chatLogHeight` and assert >= 70 px in every `chat-approval` shot (72 at 1000x700 and 760x500, 339 at 1400x900).
- Phase end: full `npx vitest run` 97 files, 1949 passed (4 skipped); `npx tsc -b` clean; `npm run build` clean; shots full matrix (scratch dir) 2 passed; `npm run e2e` 61 passed, 5 skipped.
- Metrics: header at 1000x700 = 90 px for `start` (12.9%), 118 px for `chat-approval` (16.9%); dock top at 760x500 = 90 px (`start`), 126 px (`chat-approval`).
- Shots compared with the pre-design baseline (chat-approval 1000x700: one-row workspace bar with the Workspace menu instead of three wrapped rows, UI font for labels, chat list visible). Read: chat-approval 1000x700 dark/light, 760x500 light, settings-appearance 1000x700 light, office 760x500 tr. Still off: at 760x500 the approval card shows title and path but its Allow row needs a scroll inside the approval list (pre-existing; header + list + card + composer do not fit the short panel).

## 2026-12-05 — Phase 9 Task 1 (probes and dependencies)

- Commit: (uncommitted; manager commits). Writer: Claude Opus coder. Reviewer: pending.
- Dependencies: `node-pty` 1.1.0, `@xterm/xterm` 6.0.0, `@xterm/addon-fit` 0.11.0 (exact, all MIT). node-pty has N-API prebuilds for win32-x64, no build step ran.
- `core/src/terminal/pty.ts`: `PtyProcess`, `PtySpawnOptions`, `PtySpawn`, `loadPty(load?)` (lazy `createRequire`, cached also on failure, one `console.error`, `useConpty: true` on win32), `resetPtyForTest()`. Boundary test: only `terminal/pty.ts` imports `node-pty`.
- ConPTY keeps the event loop alive: `real pty echoes a line` runs `core/test/helpers/ptyEcho.ts` in a child Node (`--import tsx`, 10 s internal deadline, 20 s `execFile` timeout with SIGKILL).
- `core/scripts/probe-pty.ts`: Windows PowerShell `-NoLogo` echoed `ad-pty-probe-ok`; `kill()` then printed `AttachConsole failed` from node-pty's console-list agent (harmless).
- Build: `out/main/core.js` keeps `require("node-pty")` external. Built app with `AD_E2E=1` and a temporary debug hook in `core/src/main.ts` logged `[core] AD_PTY_DEBUG loadPty=ok`; hook removed.
- `core/scripts/probe-cli-setup.ts` (execFile, no shell, 5 s; redacts home, user, e-mail and account JSON fields): Claude 2.1.337, Codex 0.172.0, agy 1.5.24; `claude auth status` JSON exit 0, `codex login status` exit 0 (stderr `Logged in using ChatGPT`), agy has no status command. Research doc: `docs/superpowers/research/2026-12-05-cli-setup-probe.md` (install and sign-in from official docs with URLs; vendor minimum versions not documented).

## 2026-12-05 — Phase 9 Task 2 (core terminal manager and protocol)

- Commit: (uncommitted; manager commits). Writer: Claude Opus coder. Reviewers: pending (Astra medium + Claude reviewer-critical).
- New: `core/src/terminal/shell.ts` (`resolveShell`, `isValidShellSetting`, `scrubTerminalEnv`), `ring.ts` (`OutputRing`), `manager.ts` (`createTerminalManager`, `TERMINAL_LIMITS`); `processTree.ts` exports `killPidTree`. Hub: lazy manager (node-pty loads on the first open), per-client attachments, `closeAll` in `stop()`. Shared types: `TerminalView`, `TermOpen`, `TerminalCtlError` (+ `spawn-failed` beyond the plan, for a throwing pty spawn), `TerminalReplyMsg`, `CtlReplyMsg.terminalId`, snapshot `terminals?` (optional in the type so older fixtures stay valid; the hub always sends it), `ServerSettings.terminalShell`.
- Closed terminals leave the list at once but count toward the limit of 8 until their process is gone, so open/close loops cannot pile up shells.
- Hub tests mock `../src/terminal/pty` with fakes that exit on `kill()`, so no real tree kill can target a fake pid. `terminalPty.test.ts` gains `the build keeps node-pty external` (dependency pin; if `out/main/core.js` exists: runtime `("node-pty")` require, no bundled `WindowsPtyAgent`).
- Tests: Task 2 files + `terminalPty.test.ts` 6 files passed; full `npx vitest run` passed; `npx tsc -b` and `npm run build` clean (`out/main/core.js` keeps `req("node-pty")`).

## 2026-12-05 — Phase 9 Task 1 review fixes

- Uncommitted. Writer: Codex. Review: `review-p9t1.md`, findings 1–6. Allowed only three Claude status fields, documented text redaction and unknown sign-in states, fixed PTY echo drain and cleanup, and extended the node-pty boundary to `app/`.
- Targeted Vitest: 14 passed across 2 files, including the real Windows PTY echo. `npx tsc -b .` passed.

## 2026-12-05 — Phase 9 Task 2 review fixes

- Codex addressed the Astra and Claude reviews of `6a74423` in the working tree. Terminal shutdown tracks descendants and kill failures, preserves late output and applies PTY backpressure. Shell probes reject Windows network and device paths. Snapshots require the terminal list and the Task 2 plan includes `spawn-failed`.
- Verification on Windows: 172 targeted tests passed. Full Vitest passed 2,001 with six skipped. TypeScript and the production build passed. Vite reported inconsistent JSON import attributes for the office atlas.

## 2026-12-05 — Phase 9 Task 3 · Terminal panel and office drawer

- Writer: Codex. Based on `v2` at `978d848`. Working tree only. Independent review pending.
- Added the themed xterm panel, workspace shells, office drawer reuse, shell setting and two screenshot scenes. Concurrent views share bounded replay and a core attachment.
- TDD: targeted tests failed first, then all 179 passed, including cssAudit. Full Vitest timed out in two session-manager worktree tests on the first run. The isolated rerun passed 2,021 with six skipped and one five-second timeout in “rejects stale previews and preserves both folders on conflict.”
- TypeScript and production build passed. Vite repeated the office atlas JSON import-attributes warning. Electron clipboard smoke, e2e and screenshot review remain with Samet.

### 2026-12-05 — Phase 9 Task 2 verification of `978d848`

- Codex addressed findings 1–7 from `review-p9t2b.md` in the working tree and corrected the manager signature in the plan. Finding 8 was accepted.
- Windows terminal cleanup uses the assigned job when available. Failed opens receive one cleanup attempt. POSIX group cleanup is recorded at exit. Failed live closes preserve client attachments, and shutdown disposes listeners and timers even on failure.
- Regression tests failed before implementation. All 138 targeted tests passed afterward. Full Vitest passed 2,030 with six skipped, and `npx tsc -b .` passed.

### 2026-12-05 — Phase 9 Task 4

- Codex implemented CLI detection, fixed PTY setup launches and the onboarding settings migration on `v2` at base `43f65cc`. Changes are uncommitted by request. The Astra and Claude critical reviews are pending.
- The four targeted test files failed first and then passed all 146 tests. Core and app Vitest passed 1,462 tests with six skipped. TypeScript passed. Tests used synthetic status output and a fake setup PTY. Screenshots do not apply to this core task.

### 2026-12-05 — Phase 9 Task 5

- Codex implemented the first-run wizard on `v2`, including Settings and New session entry points, inline install and login terminals, and three isolated screenshot scenes. Uncommitted by request. Independent review and visual review are pending.
- The four targeted Vitest files failed before implementation. Screenshots and E2E were not run, as requested.
- 2026-12-05 — phase 9 Task 4 review fixes (9 findings): fresh-db detection for `onboardingDone`, registry PATH refresh before detection, hard probe timeout + overall deadline, maxBuffer = failed, Codex signed-out needs explicit text, `compareVersions` padding, publish providers after detection, `stop()` aborts probes, restored test names. `npx vitest run core` green.
- 2026-12-05 — phase 9 Task 5 review fixes (findings 0-8, review of 8efad96): E2E (`AD_E2E=1`) skips the registry PATH refresh (fixes the `setup-providers` shot finding host CLIs); wizard Escape inside inline terminals goes to the CLI; re-run starts from saved `enabledProviders`; failed/cancelled detection shows a mapped error (unavailable/timeout/cancelled) with Retry on any step and Skip keeps the saved providers; background re-checks keep rows and do not lock Next/Skip, initial check has Cancel; install confirm docs URL is copyable (`CopyUrl`); New session no-provider action falls back to Open Settings and takes focus; added named wizard tests. Uncommitted.

### 2026-12-05 — Phase 9 Task 6

- Claude Opus coder implemented background notifications and the tray badge (uncommitted by request): `shared/notifyIpc.ts` parsers + channels, `APP_ID`, `ServerSettings.notifications`, `ui/src/notify.ts` (`planNotifications`, `trayState`), preload `notify` / `setTray` / `onNotificationClick`, main `notify.ts` (foreground check, 10 min repeat drop, 6 per 10 s) and `tray.ts` (badge icon, overlay, Show/Quit), App wiring (click opens the approval chat, run session or agent dialog), Settings > Notifications switches, en/tr strings, `npm run tray:icons` PNGs, CREDITS, `settings-notifications` shot scene. Core event `agentId` now reaches `onEvent` listeners. Tray @2x images are added as representations because `?asset` hashes file names.
- Targeted Vitest files failed first, then passed (262). Full `npx vitest run` 2135 passed (4 skipped), `npx tsc -b` clean, `npm run build` ok. Shots, E2E and the manual built-app check not run (manager). Review pending.

### 2026-12-05 — Phase 9 Task 6 review fixes

- Fixed the 8 review findings of 6cf12f3 (uncommitted): App.tsx NUL byte and CRLF removed (new `shared/sourceBytes.test.ts` scans ui/app/core/shared), stale approval / missing agent / agentRun click rules, no double toast for controlled subagents, hashed long agent ids in notification ids, isForeground and tray routingId tests, `settings-notifications` shot scrolls the Notifications heading into view. Full `npx vitest run` 2143 passed (4 skipped), `npx tsc -b` clean. Shots not run.

### 2026-12-05 — Phase 9 Task 7 (polish)

- `APP_DISPLAY_NAME` (window title test in `app/main/window.test.ts`), English unbridge messages, bridge `bridgePending` ("Installing…", `aria-busy`; cleared by an on snapshot, the second off snapshot, or disconnect), motion tokens + `rawDurations` audit + reduced-motion block, elevator off under reduced motion, approval action bar `position: sticky` and `.chat-approvals` min-height fits two control rows so Allow/Deny show without scrolling at 760x500 (shots assert every `.cbar .btn` lies inside the approvals area). Results: `npx vitest run` 2152 passed, 4 skipped; `npx tsc -b` clean; build ok; shots 180 PNGs, all scenes pass line below.

### 2026-12-05 — Phase 9 Task 8 (e2e, shots, docs, phase end)

- Claude Opus coder (uncommitted by request): `e2e/terminal.spec.ts` (echo + workspace folder, reload replay, close and quit end the shell process via a Win32_Process tree diff, office drawer terminal), `e2e/setup.spec.ts` (wizard with fake versions, finish + relaunch, sign-in terminal marker, run setup again, upgrade without `onboardingDone`), `e2e/notifications.spec.ts` (background approval notifies + tray pending 1, click opens the approval chat, disabled kind, focused window, bridge consent installs into the fake home without flicker). Main test hook `__adClickNotification`; `launchApp({ wizard: false })`; fake Claude `auth login` marker.
- Shots fixes: `settings-notifications` scrolls the Notifications heading into the dialog's own scroller per size (`beforeShot`) and asserts the heading and switches are in view; the approval title is sticky above an opaque Allow/Deny bar, and at <= 600 px height the chat header and approval card are compact, so 760x500 shows title, path and both rows (existing `.cbar` assertion kept).
- Results: `npx vitest run` 2152 passed (4 skipped); `npx tsc -b` clean; `npm run build` ok; `npm run shots:only` (full matrix) passed; `npm run e2e` 76 passed, 5 skipped (real-CLI smokes).
