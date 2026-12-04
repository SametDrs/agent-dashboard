# agent-dashboard v2 — Phase 6 (layout system) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the fixed main area with a docking layout. Panels (Chat, Office, Diff, Child agents, Limits, Terminal) can be moved, split, tabbed and closed. The app ships three templates (Mixed, Office, Simple), saves named user layouts in `app.db` and restores the last layout on start. Fix the three phase 5 smoke follow-ups first.

**Architecture:** The top bar (workspace and session tabs, limit bars, layout menu), the reader sidebar, the pending badge, dialogs and the toast stay outside docking. Everything below the top bar is a `dockview` host. `AppBody` keeps all selection and session state and publishes a view model through React context, so panels read the same state and moving a panel never loses drafts or selection. Core stores layouts as opaque, size-capped JSON in a new `layouts` table and the current layout in `settings`. Core does not interpret the layout. The renderer validates and sanitizes it on load.

**Tech Stack:** Electron, TypeScript, React 18, `dockview` + `dockview-core` (MIT), SQLite via `core/src/util/sqlite.ts`, zod, Vitest (jsdom) and Playwright.

**Spec:** `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md` (§2 goal 8, §4 "lost approval" and "office blocks work", §6.2 `layouts/`, §6.8 last line, §6.9, §6.10, §8 phase 6, §9 docking library). Phase 5 follow-ups: `BACKLOG.md` "Now", phase 5 smoke line.

## Global Constraints

- `core` never imports `electron`, `app/` or `ui/`. Keep `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, typed IPC and local renderer content. Layout traffic uses the existing MessagePort; no new listener.
- Pin new dependencies exactly: `dockview` `8.11.1` and `dockview-core` `8.11.1` (both MIT, checked 2026-12-04). Record both in `CONST.md`. If `dockview` 8.11.1 does not render under React 18.3 in Task 3, stop and report; the fallback is `flexlayout-react` `0.11.2` (MIT, peer `react ^18 || ^19`) and needs Samet's approval.
- The top bar is outside docking and visible in every layout (§6.9). Closing a panel never hides a pending approval, a pending spawn or a child agent's status (§4, §6.9).
- Layouts persist only in `app.db` (§6.10), never in `localStorage`. The existing `localStorage` workspace selection stays as it is.
- New UI strings use `useT` and both `ui/src/i18n/en.ts` and `ui/src/i18n/tr.ts`. Core sends codes, not text.
- Office and Terminal panels are placeholders in this phase (phase 7 office, phase 9 PTY). A placeholder shows a localized "not available yet" line; it shows no fake data (§4 "no made-up data").
- TDD. Per task run only that task's vitest files and `npx tsc -b`. Do not run the full vitest suite or `npm run e2e` between tasks; both run once at the phase end, e2e only after Samet approves.
- One commit per finished task on `v2`, then push `v2`. No AI attribution. Every **Files** list includes `BACKLOG.md`, `BACKLOGLOG.md` and `CONST.md` in the same commit; update `CLAUDE.md` when the project map changes.

## Review Focus

1. **A closed or background Chat panel hides an approval.** Clicking the pending badge must bring the Chat panel back (re-add if closed, activate if in a background tab) and show the oldest approval. Task 4 `pending badge reopens a closed chat panel`.
2. **A stored layout no longer fits the code** (unknown panel id, duplicate panel, dockview format change, malformed JSON). The app must start with the Mixed template and a toast, and keep the user's saved layouts. Task 3 `sanitizeLayout drops unknown and duplicate panels` and Task 5 `broken current layout falls back to Mixed`.
3. **Moving or re-tabbing the Chat panel loses the composer draft or the selected session.** Task 4 `moving the chat panel keeps draft and selection`.
4. **Dragging a splitter floods core with writes, or a reload restores an older layout.** Saves are debounced and the last write wins. Task 5 `debounces current-layout saves and flushes on pagehide`.
5. **The user closes every panel and has no way back.** The empty dock shows a reset action and the layout menu lists closed panels. Task 4 `empty dock offers reset and reopen`.

---

### Task 1: Phase 5 smoke follow-ups

**Files:**
- Modify: `core/src/linking.ts`, `shared/types.ts`, `ui/src/App.tsx`, `ui/src/components/WorktreeReview.tsx`, `core/src/workspaces/agentWorktree.ts`, `ui/src/components/RoleSettings.tsx`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`
- Test: `core/test/linking.test.ts`, `core/test/agentWorktree.test.ts`, `ui/src/App.test.tsx`, `ui/src/components/Settings.test.tsx`

**Interfaces:**
- Produces `Session.agentRunId?: string` on reader sessions: set by core when the session's cwd is inside an agent worktree recorded in `agent_runs.worktree_path`.

- [ ] **Step 1: Failing tests.**
  - `reader sessions inside an agent worktree belong to the run` (core): a reader session with cwd `<worktreeRoot>/<run>/sub` gets `agentRunId` of that run; a cwd outside every worktree gets none.
  - `worktree child folders never create a sidebar group` (UI): with such a session the sidebar shows no group for the worktree folder; the entry is listed under the parent's child tree.
  - `confirmed child edits are attributed in the worktree preview` (core): a child whose file write arrived as a successful edit event lists that file under the child, not under `unassigned`. Reproduce the smoke case first (systematic-debugging), then write this test from the observed cause.
  - `worktree hint needs a checkout context` (UI): Role settings opened without a workspace show no `worktree-unavailable` hint; with a non-git workspace the hint shows only on roles with a separate worktree.
- [ ] **Step 2: Run** `npx vitest run core/test/linking.test.ts core/test/agentWorktree.test.ts ui/src/App.test.tsx ui/src/components/Settings.test.tsx`. Expected: FAIL on the four new tests.
- [ ] **Step 3: Implement** the attribution in `linking.ts`, the sidebar filter in `App.tsx` (`sessionEntries` skips sessions with `agentRunId`), the preview attribution fix where the root cause is, and the hint condition in `RoleSettings.tsx`.
- [ ] **Step 4: Run** the same command and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `fix: attribute worktree child sessions and edits, scope worktree hint`.

### Task 2: Layout storage in core

**Files:**
- Create: `core/src/layouts/repo.ts`, `core/src/layouts/schema.ts`, `core/test/layoutRepo.test.ts`
- Modify: `core/src/db.ts`, `core/src/hub.ts`, `core/src/sessions/clientMsg.ts`, `shared/types.ts`
- Test: `core/test/db.test.ts`, `core/test/hub.test.ts`

**Interfaces:**
- Migration `user_version` 8 → 9: `CREATE TABLE layouts (id TEXT PRIMARY KEY, name TEXT NOT NULL, json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL); CREATE UNIQUE INDEX layouts_name ON layouts (name COLLATE NOCASE);`
- Current layout lives in `settings` under key `layout.current`, value `{ "template": TemplateId } | { "layoutId": string, "doc": LayoutDoc } | { "doc": LayoutDoc }` (unsaved edits keep the doc).
- `shared/types.ts`:
  - `type TemplateId = 'mixed' | 'office' | 'simple'`
  - `interface LayoutDoc { v: 1; dock: Record<string, unknown> }` (the `dock` value is dockview's `toJSON()` output, opaque to core)
  - `interface LayoutView { id: string; name: string; updatedAt: number }` (list without docs)
  - `type CurrentLayout = { template: TemplateId } | { layoutId?: string; doc: LayoutDoc }`
  - Snapshot gains `layouts: LayoutView[]` and `currentLayout: CurrentLayout | null`; new server message `{ type: 'layouts'; layouts: LayoutView[] }`.
  - Client messages (all with `requestId`, replies via existing `ctlReply`): `ctlLayoutGet { id }` → `ctlReply.layout?: LayoutDoc`; `ctlLayoutSave { id: string | null; name: string; doc: LayoutDoc }` → `ctlReply.layoutId`; `ctlLayoutRename { id; name }`; `ctlLayoutDelete { id }`; `ctlLayoutSetCurrent { current: CurrentLayout }`.
- `createLayoutRepo(db: AppDb): LayoutRepo` with `list()`, `get(id)`, `save(id | null, name, doc)`, `rename(id, name)`, `delete(id)`, `getCurrent()`, `setCurrent(current)`. Errors are `LayoutError` codes: `layout-name-invalid`, `layout-name-taken`, `layout-too-large`, `layout-limit`, `layout-not-found`.
- Limits: name trimmed, 1–64 characters, no control characters; serialized doc ≤ 256 KiB; at most 50 saved layouts.

- [ ] **Step 1: Failing tests.**
  - `migration 9 creates layouts and keeps existing data` (`db.test.ts`).
  - `saves, renames, deletes and lists layouts` with case-insensitive `layout-name-taken`.
  - `rejects oversized docs, bad names and the 51st layout` with the exact codes.
  - `current layout survives reopen and a corrupt settings value reads as null` (write `{bad` under `layout.current`, `getCurrent()` returns `null`, no throw).
  - `hub broadcasts layouts after save/rename/delete and includes them in the snapshot` (`hub.test.ts`); `ctlLayoutSetCurrent` does not broadcast.
- [ ] **Step 2: Run** `npx vitest run core/test/layoutRepo.test.ts core/test/db.test.ts core/test/hub.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the migration, zod schemas (`dock` as `z.record(z.string(), z.unknown())`, size checked on the serialized string), repo and hub handlers, following the `ctlRole*` pattern in `hub.ts`.
- [ ] **Step 4: Run** the same command and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): store named and current layouts`.

### Task 3: Panel registry, templates and layout sanitizing

**Files:**
- Create: `ui/src/layout/panels.ts`, `ui/src/layout/templates.ts`, `ui/src/layout/sanitize.ts`, `ui/src/layout/layout.test.ts`
- Modify: `package.json`, `package-lock.json`

**Interfaces:**
- `type PanelId = 'chat' | 'office' | 'diff' | 'agents' | 'limits' | 'terminal'`; `PANEL_IDS: readonly PanelId[]`; `panelTitleKey(id: PanelId): string` (i18n keys `panel.chat` …). Each panel appears at most once; the dockview panel id equals the `PanelId`.
- `applyTemplate(api: DockviewApi, id: TemplateId): void` clears the dock and builds:
  - `mixed` (default): `chat` left 55 %; right column split: `office` top, `diff` bottom with `agents`, `limits`, `terminal` as tabs next to `diff`.
  - `office`: `office` fills the dock; right group 30 % width with tabs `chat`, `diff`, `terminal`. (The click-to-open drawer of §2.8 is phase 7.)
  - `simple`: `chat` left 65 %, `agents` right with `diff` and `limits` as tabs. No `office` panel.
- `sanitizeLayout(doc: unknown): LayoutDoc | null` drops panels whose id is not in `PANEL_IDS`, keeps the first of duplicate ids, drops groups left empty, and returns `null` when the input is not `{ v: 1, dock: object }` or nothing remains.

- [ ] **Step 1: Install** `npm install --save-exact dockview@8.11.1 dockview-core@8.11.1`. Check `npm ls react dockview` shows one React 18.3 copy.
- [ ] **Step 2: Failing tests** in `layout.test.ts` (jsdom; give the dock an explicit size with `api.layout(1200, 800)`):
  - `each template contains its panels exactly once` (mixed: all six; office: office, chat, diff, terminal; simple: chat, agents, diff, limits).
  - `template round-trips through toJSON and fromJSON`.
  - `sanitizeLayout drops unknown and duplicate panels` (input with `foo` and two `chat` panels → one `chat`, no `foo`).
  - `sanitizeLayout returns null for malformed input` (`null`, `{v:2}`, `{v:1, dock: 'x'}`, a doc with only unknown panels).
- [ ] **Step 3: Run** `npx vitest run ui/src/layout/layout.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 4: Implement** the three modules. If dockview cannot mount in jsdom at all, test `sanitizeLayout` and the template panel lists as pure data and move the round-trip test to e2e (Task 6); record that in `BACKLOGLOG.md`.
- [ ] **Step 5: Run** the same command and `npx tsc -b`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(ui): add dockview panel registry and layout templates`.

### Task 4: Dock host and panel extraction

**Files:**
- Create: `ui/src/layout/DockHost.tsx`, `ui/src/layout/DockContext.ts`, `ui/src/components/panels/ChatPanel.tsx`, `ui/src/components/panels/DiffPanel.tsx`, `ui/src/components/panels/AgentsPanel.tsx`, `ui/src/components/panels/LimitsPanel.tsx`, `ui/src/components/panels/PlaceholderPanel.tsx`, `ui/src/layout/DockHost.test.tsx`
- Modify: `ui/src/App.tsx`, `ui/src/components/ChatView.tsx`, `ui/src/components/WorkspaceBar.tsx`, `ui/src/styles.css`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`
- Test: `ui/src/App.test.tsx`, `ui/src/components/ChatView.test.tsx`

**Interfaces:**
- `DockContext` value `DockView`: everything `AppBody` now renders inside `<main>` below `.dashboard-top` (chat id, chat root, reader selection and grids, child tree inputs, orphaned reviews, limits inputs, `changeDialog`, `pickSession`, `pickReader`). `AppBody` computes it; panels only read it.
- `DockHost` props: `{ initial: CurrentLayout | null; onChange(doc: LayoutDoc): void; onReady(api: DockHandle): void }`.
- `DockHandle`: `applyTemplate(id: TemplateId)`, `load(doc: LayoutDoc): boolean`, `toDoc(): LayoutDoc`, `reveal(id: PanelId)` (adds the panel to the active group if closed, activates its tab, focuses it), `closedPanels(): PanelId[]`.
- `usePanelVisible(id: PanelId): boolean` — true only when the panel's tab is active, its group is visible and `document.visibilityState === 'visible'`. Phase 7 stops the office draw loop with it.
- `ChatView` loses its `children` slot for the child tree; `ChildAgentTree` and the orphaned worktree reviews render in `AgentsPanel`.
- `ChatPanel`: the current `.workspace-chat` block when a chat is selected, else the current reader view (`SessionHeader` + `AgentGrid` / `SessionGrid`).
- `DiffPanel`: unified diff of the selected session (root or child) through the existing `diff` request for `${provider}:${nativeId}`; with no native id or no session it shows `—` and the localized reason.
- `LimitsPanel`: `LimitCards` (detail) and `UsageChart`. The top bar limit bars stay.
- `WorkspaceBar` session tabs show a child-agent chip: running child count, plus a pending marker when a child or spawn approval waits. Visible in every layout.

- [ ] **Step 1: Failing tests.**
  - `pending badge reopens a closed chat panel`: close `chat`, a pending approval arrives, clicking the badge re-adds `chat`, selects the session and the approval card is visible.
  - `pending badge activates a background chat tab` (chat tabbed behind `diff`).
  - `moving the chat panel keeps draft and selection`: type a draft, move `chat` to another group, the draft and the selected session remain.
  - `empty dock offers reset and reopen`: close all panels; the dock shows a reset button that applies Mixed.
  - `child chip shows running children and pending spawn with the agents panel closed`.
  - `diff panel follows the selected child and shows a reason without native id`.
  - `usePanelVisible is false for a background tab and a hidden document`.
- [ ] **Step 2: Run** `npx vitest run ui/src/layout/DockHost.test.tsx ui/src/App.test.tsx ui/src/components/ChatView.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.** Move the `<main>` body into panels without changing behavior: existing `App.test.tsx` chat, history, hand-off and worktree tests must still pass unchanged except for selectors that relied on `ChatView` children. Keep `ComposerStateContext` above `DockHost` so drafts survive remounts. Theme dockview with the app's CSS variables (`referans/mockup.html` colors); no new fonts. Placeholders for `office` and `terminal` use `PlaceholderPanel` with `panel.notYet`.
- [ ] **Step 4: Run** the same command and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): move the main area into dockable panels`.

### Task 5: Layout menu, saved layouts and restore

**Files:**
- Create: `ui/src/components/LayoutMenu.tsx`, `ui/src/components/LayoutMenu.test.tsx`, `ui/src/layout/persist.ts`
- Modify: `ui/src/App.tsx`, `ui/src/coreStore.ts`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`, `ui/src/styles.css`
- Test: `ui/src/coreStore.test.ts`, `ui/src/App.test.tsx`

**Interfaces:**
- Consumes Task 2 messages and Task 4 `DockHandle`. `coreStore` adds `layouts: LayoutView[]` and `currentLayout` to `DashState` and replaces them on a fresh snapshot.
- `createLayoutPersister(send, delayMs = 500)`: `schedule(current: CurrentLayout)`, `flush()`; `flush` runs on `pagehide` and before applying a template or loading a saved layout.
- `LayoutMenu` in the top bar: three templates; saved layouts (load, rename, delete with confirm); "Save as…" with name field and inline error codes (`layout-name-taken` etc.); "Save" (overwrites the loaded layout, shown only when one is loaded); "Reset to template"; a "Panels" list with a reopen entry per closed panel.

- [ ] **Step 1: Failing tests.**
  - `debounces current-layout saves and flushes on pagehide` (fake timers: ten changes in 200 ms send one `ctlLayoutSetCurrent`; `pagehide` sends the pending one at once).
  - `restores the current layout from the snapshot` (doc, saved id, and template cases).
  - `broken current layout falls back to Mixed`: `sanitizeLayout` → `null` or `load` → `false` applies Mixed, shows toast `layout.restoreFailed`, does not delete saved layouts.
  - `save as, rename and delete round-trip with localized errors` (en and tr).
  - `loading a saved layout that was deleted elsewhere shows layout-not-found and keeps the current dock`.
- [ ] **Step 2: Run** `npx vitest run ui/src/components/LayoutMenu.test.tsx ui/src/coreStore.test.ts ui/src/App.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.** On first snapshot: `currentLayout` null → Mixed. Template switch replaces the dock without a confirm dialog; unsaved edits stay recoverable only through "Save as" (no undo in this phase). Before the first snapshot render the dock with Mixed and do not persist anything.
- [ ] **Step 4: Run** the same command and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): layout menu with templates, saved layouts and restore`.

### Task 6: End-to-end layout coverage

**Files:**
- Create: `e2e/layout.spec.ts`
- Modify: `e2e/fixtureHome.ts` (only if a helper is missing)

**Interfaces:**
- Consumes `makeEmptyHome()`, `makeUserData()`, `AD_E2E_CLAUDE_COMMAND` and the fake Claude approval fixture used by phase 2 e2e.

- [ ] **Step 1: Write the specs.**
  - `template switch and relaunch restore the layout`: switch to Simple, resize a splitter, quit, relaunch with the same profile; the Office panel is absent and the split ratio is within 2 %.
  - `saved layout survives renderer reload`: save as `Focus`, reload the window, load `Focus`.
  - `closed chat panel cannot hide an approval`: close `chat`, start a fake Claude turn that asks for approval, click the pending badge, approve; the turn finishes.
  - `drag a panel into another group`: drag the `diff` tab onto the `chat` group with the mouse; both tabs are in one group after relaunch.
- [ ] **Step 2: Do not run yet.** The phase-end run covers it (needs Samet's approval for e2e).
- [ ] **Step 3: Commit** `test(e2e): cover layouts, restore and approvals with closed panels`.

## Deferred

- Office drawer (click a desk or character → Chat | Terminal | Diff) and the real office scene: phase 7. Phase 6 only gives `usePanelVisible` and the placeholder.
- PTY terminal panel: phase 9. Phase 6 Terminal panel is a placeholder; the existing transcript/diff modal (`Terminal.tsx`) stays a modal.
- Per-workspace layouts, layout undo/redo, popout windows: not in the spec; out of scope.
- Phase 4 deferred review findings in `BACKLOG.md` stay deferred.

## Done when

- [ ] `npx vitest run`, `npx tsc -b` and `npm run build` pass.
- [ ] `npm run e2e` passes (run only after Samet approves).
- [ ] Manual smoke on Windows in a disposable profile (`AGENT_DASHBOARD_USER_DATA`): each template, drag/split/tab/close, save/load/rename/delete, relaunch restore, an approval with the Chat panel closed, both languages. Record the result in `BACKLOGLOG.md`.
- [ ] `CLAUDE.md` project map lists `ui/src/layout/`, `ui/src/components/panels/` and `core/src/layouts/`; its plan pointer names this file.

## Decisions

Plan approved by Samet on 2026-12-04.

1. Decided (Samet, 2026-12-04): the Office template keeps Chat, Diff and Terminal as tabs in a 30 % right group (Task 3). The phase 7 drawer is added on top of this and does not replace it.
2. Decided (Samet, 2026-12-04): templates are fixed in code and read-only. Users cannot overwrite a template. They can only use "Save as" to create a named layout (Task 5).
