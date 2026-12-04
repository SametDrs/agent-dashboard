# agent-dashboard v2 — Phase 6.5 (UI fixes) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give UI-building agents eyes (a screenshot harness), then fix the four usability gaps from the phase 6 smoke: a model list for Codex and agy in New session, limit cards moved from the top bar into a compact sidebar block (which also fixes the tall header in narrow windows), and a sidebar that shows only sessions from selected folders.

**Architecture:** The harness is a separate Playwright config that launches the built app from `out/` with a disposable profile, fixture home and fake CLIs, walks a fixed list of scenes at fixed sizes in English and Turkish, and writes PNGs plus a JSON index with layout metrics. Model lists come from a new core `ModelCatalog`: a short-lived CLI probe where the probe has no side effects, a persisted cache of the last list a real session reported, and a small static fallback; the renderer always allows free text. Limits get a compact `LimitCards` variant rendered in the sidebar. The sidebar filter becomes a folder list in settings, with the open workspaces as the fallback when the list is empty.

**Tech Stack:** Electron, TypeScript, React 18, `@playwright/test` 1.65.1 (`_electron`), Vitest (jsdom), zod, existing fake CLIs (`core/test/helpers/fakeClaude.mjs`, `fakeJsonRpc.mjs`).

**Spec:** `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md` (§2 goals 1 and 7, §4 "unnoticed quota use", §6.7, §6.9, §6.12 "disabled provider is never shown"). Requirements for this phase: `BACKLOG.md` → "Phase 6 manual smoke (2026-12-05)" (feature requests and the process note).

## Global Constraints

- Not in scope: visual redesign (colors, fonts, spacing system, new components beyond what a task names). That is its own phase. Keep the current look; new UI reuses existing classes and CSS variables.
- `core` never imports `electron`, `app/` or `ui/`. Keep `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, typed IPC. Model requests use the existing MessagePort; no new listener.
- Never write CLI global config (`~/.claude`, `~/.codex`, `~/.gemini`). Model probes spawn the resolved binary with no shell, in `os.tmpdir()`, with the adapter's env rules, inside the existing Job Object, and are killed with the process-tree helper on timeout.
- New UI strings use `useT` and both `ui/src/i18n/en.ts` and `ui/src/i18n/tr.ts`. Core sends codes, not text.
- No new runtime dependency. No personal paths in code or fixtures.
- Routing: Codex (Sol) writes the code; Astra at most medium effort. Claude is the manager (dispatch, screenshot review, verification). One review per task (two for Task 3, which spawns processes); a review runs in parallel with the next task.
- TDD. Per task run only that task's vitest files and `npx tsc -b`. The full vitest suite and `npm run e2e` run once at the phase end; e2e only after Samet approves.
- One commit per finished task on `v2`, then push `v2`. No AI attribution. Every task's commit includes `BACKLOG.md`, `BACKLOGLOG.md` and, for new fixed facts, `CONST.md`.
- **UI done definition (Tasks 4, 5, 6, from Task 1 on).** A UI task is done only when:
  1. `npm run shots` passed and produced every PNG of the scenes the task touches (both sizes, `en` and `tr`).
  2. The implementing agent opened those PNGs itself (Codex: `-i <png>` / image view) and lists in its report, per PNG, what it checked and what it saw (clipping, overlap, overflow, untranslated text, empty states).
  3. The manager (Claude) reads the same PNGs and the `index.json` metrics before accepting. A defect visible in a PNG reopens the task, even if all tests pass.
  Screenshots are never committed (`shots/` is gitignored).

## Review Focus

1. **The sidebar hides sessions and the user thinks they are gone** (empty folder list, folder typo, workspace archived). The sidebar must say which filter is active and how many sessions it hides. Task 6 `sidebar shows the filter source and the hidden count`.
2. **A model probe hangs, leaks a process, or runs many times** (slow CLI, dialog opened and closed quickly, provider switched mid-request). One probe per provider in flight, hard timeout, process tree killed, late replies ignored. Task 3 `probe timeout kills the child and falls back to the cache`, `concurrent requests share one probe`; Task 4 `a late model reply for another provider is ignored`.
3. **The probe creates a conversation the user never started** (an agy `session/new` or Claude session file that then appears in the reader sidebar). Task 2 measures it; Task 3 `providers without a side-effect-free probe never spawn for a list`.
4. **Limits disappear from view** (narrow window, sidebar list long, ≤ 760 px stacked layout, provider disabled). The compact limits block never scrolls away and shows only enabled providers. Task 5 `compact limits stay visible with a long session list` and the 1000x700 header metric.
5. **The free-text fallback breaks** (list empty, CLI missing, user types a model not in the list, list contains the typed value with different case). Typing always works and the typed value is sent unchanged. Task 4 `typed model not in the list is sent as typed`.

---

### Task 1: Screenshot harness

**Files:**
- Create: `playwright.shots.config.ts`, `e2e/shots/shots.spec.ts`, `e2e/shots/scenes.ts`, `e2e/shots/launch.ts`
- Modify: `playwright.config.ts` (`testIgnore: ['shots/**']`), `package.json` (scripts), `.gitignore` (`shots/`), `e2e/fixtureHome.ts` (only if a helper is missing), `CLAUDE.md` (project map + commands)
- Delete after porting: `e2e/zz-smoke-shots.spec.ts` (untracked; its launch env is the starting point)

**Interfaces:**
- Scripts: `"shots": "electron-vite build && playwright test -c playwright.shots.config.ts"`, `"shots:only": "playwright test -c playwright.shots.config.ts"` (no build).
- Output dir: `SHOTS_DIR` env, default `<repo>/shots/`; the run empties it first. File name: `<scene>-<width>x<height>-<lang>.png`.
- `SHOT_SIZES = [[1400, 900], [1000, 700]] as const`, `SHOT_LANGS = ['en', 'tr'] as const`. Optional `SHOTS_SCENES=a,b` env runs a subset (agents iterate on one scene).
- `launchApp(opts?: { lang?: 'en' | 'tr' }): Promise<{ app: ElectronApplication; page: Page; home: string; close(): Promise<void> }>` in `launch.ts`: `makeFixtureHome()` (reader sessions for all three providers), `makeUserData()`, the env scrubbing of `zz-smoke-shots.spec.ts` (`GIT_*`, `PATH`, `HOME`, CLI homes), `AD_E2E=1`, and fake CLIs for all three providers (`AD_E2E_CLAUDE_COMMAND` with `approval-allow.ndjson`, `AD_E2E_CODEX_COMMAND` / `AD_E2E_AGY_COMMAND` with an existing `e2e/fixtures` replay) so New session shows every provider as available (if `providerInfos()` ignores the command overrides, report it instead of faking availability).
- `interface Scene { name: string; run(page: Page): Promise<void> }` and `SCENES: Scene[]` in `scenes.ts`: `start` (sidebar + empty dock), `newsession-claude`, `newsession-codex`, `newsession-agy` (dialog open, provider picked), `chat-approval` (fake Claude session with a pending approval card), `settings`, `layout-menu` (menu open). Each scene starts from a fresh window state (Escape, close dialogs).
- Language is switched the way a user does it (Settings → Language), once per language, not per scene.
- `shots/index.json`: `{ scene, file, width, height, lang, headerHeight, overflowX, overflowY }[]` where `headerHeight` = `.dashboard-header` bounding height, `overflowX` = `document.documentElement.scrollWidth > clientWidth`, `overflowY` likewise for the window (the app must not scroll as a page).

- [ ] **Step 1: Write the failing spec.** `e2e/shots/shots.spec.ts` test `writes every scene at every size and language`: after the run, for every `SCENES × SHOT_SIZES × SHOT_LANGS` entry the PNG exists and is > 10 KB, and `index.json` has one row per PNG. A second test `fails loudly on a broken scene`: a scene whose locator is missing fails the run with the scene name in the error (no silent blank PNG).
- [ ] **Step 2: Run** `npm run shots`. Expected: FAIL (`scenes.ts` / `launch.ts` missing).
- [ ] **Step 3: Implement** `launch.ts`, `scenes.ts` and the config (`workers: 1`, `timeout: 180_000`, `reporter: 'list'`). Wait for a stable frame before each shot (`document.fonts.ready`, two `requestAnimationFrame`s, no fixed sleeps above 300 ms). Remove `e2e/zz-smoke-shots.spec.ts`.
- [ ] **Step 4: Run** `npm run shots` and `npx tsc -b`. Expected: PASS, 28 PNGs (7 scenes × 2 sizes × 2 languages). Check `npm run e2e -- --list` does not list the shots spec.
- [ ] **Step 5: Look.** Implementer and manager open all `start-*` and `newsession-*` PNGs and record the current defects (expected: tall header at 1000x700, Codex/agy model field without list) in `BACKLOGLOG.md` as the baseline.
- [ ] **Step 6: Commit** `test(e2e): add screenshot harness for UI review`.

### Task 2: Model list probe (research)

Runs in parallel with Task 1 (no shared files).

**Files:**
- Create: `core/scripts/probe-model-list.ts`, `docs/superpowers/research/2026-12-05-model-list-probe.md`
- Modify: `CONST.md` (one line per provider with the decided source)

**Interfaces:**
- Produces the decision table Task 3 consumes: per provider, `probe: 'codex-model-list' | 'claude-initialize' | 'agy-session-new' | null`, duration, and whether the probe leaves a file behind.

What is known (2026-11-30 probes): Codex `model/list` works after `initialize` without `thread/start` (`docs/superpowers/research/2026-11-30-codex-app-server-probe.md` §3). Claude's `initialize` control response carries `models[]` before any user message (claude-stream probe). agy lists models only in the `session/new` result (`availableModels`, 27 ids with the effort suffix); unknown whether that creates a conversation file.

- [ ] **Step 1: Snapshot first.** List (names + mtimes only, never contents) `~/.gemini/antigravity-cli/conversations/`, `~/.claude/projects/<tmp-cwd-slug>/` and `~/.codex/sessions/<today>/` before each probe.
- [ ] **Step 2: Probe each CLI** with `probe-model-list.ts <claude|codex|agy>` in a fresh `os.tmpdir()` cwd, 15 s timeout, closing right after the list arrives: Codex `initialize` → `initialized` → `model/list` (all pages); Claude `-p --input-format stream-json --output-format stream-json` + `initialize` control request, then stdin EOF; agy `agy acp` → `initialize` → `session/new { cwd, mcpServers: [] }`. Also check `agy --help` / `agy acp --help` for a list command that needs no session. Record time-to-list, model count, and the snapshot diff.
- [ ] **Step 3: Do not delete anything a probe created in the user's home.** Report the file names to Samet; he decides.
- [ ] **Step 4: Write the research doc** (method, results table, decision per provider). Rule: a provider gets a live probe only if Step 2 showed no new file and the list arrived within 10 s; otherwise its source is cache + fallback only.
- [ ] **Step 5: Commit** `docs: probe model list sources for claude, codex and agy`.

### Task 3: Model catalog in core

**Files:**
- Create: `core/src/models/catalog.ts`, `core/src/models/probe.ts`, `core/test/modelCatalog.test.ts`, `core/test/fixtures/codex-app-server/model-list-only.ndjson`, `core/test/fixtures/claude-stream/initialize-only.ndjson`
- Modify: `core/src/hub.ts`, `core/src/sessions/clientMsg.ts`, `core/src/sessions/manager.ts` (feed `init.models` into the catalog), `shared/types.ts`
- Test: `core/test/hub.test.ts`

**Interfaces:**
- `shared/types.ts`: `interface ModelOption { value: string; label: string; efforts?: string[]; isDefault?: boolean }`; `type ModelSource = 'live' | 'cache' | 'static' | 'none'`.
- Client `ctlModelList { requestId; provider: Provider; refresh?: boolean }` → `ctlReply { ok: true, models: ModelOption[], modelSource: ModelSource, modelsAt: number | null }`. Disabled provider → `unsupported`; binary not resolved → `cli-not-found` with `detail` = provider, but only when there is also no cache (a cache answer stays `ok`).
- `createModelCatalog(deps: { db: AppDb; probe: (p: Provider, signal: AbortSignal) => Promise<ModelOption[] | null>; now(): number }): ModelCatalog` with `list(provider, refresh: boolean): Promise<{ models; source; at }>` and `remember(provider, models: ModelOption[]): void`.
- Order: in-memory live result younger than 10 min (unless `refresh`) → live probe (only for providers Task 2 allowed) → persisted cache → static (`claude`: `opus`, `sonnet`, `haiku`; others none) → `none` with `[]`.
- Cache: `settings` key `models.cache`, JSON `{ [provider]: { models: ModelOption[]; at: number } }`, at most 200 models per provider, `value` ≤ 256 chars without leading `-` or NUL (same rule as `ctlCreate.model`); a corrupt value reads as empty. `remember` is called from `SessionManager` on every `init` with a non-empty `models` list.
- `probe.ts`: `probeModels(provider, binary, signal): Promise<ModelOption[] | null>` with the Task 2 call sequence; Codex keeps `supportedReasoningEfforts` as `efforts` and `isDefault`. Timeout 10 s, then process-tree kill and `null`. One probe per provider in flight (shared promise); `closeAll()` aborts it.

- [ ] **Step 1: Failing tests** (`modelCatalog.test.ts`, fake CLIs via `fakeJsonRpc.mjs` / `fakeClaude.mjs` and the two new fixtures):
  - `codex probe returns the CLI list with efforts and default`.
  - `concurrent requests share one probe` (two `list` calls → one spawn).
  - `probe timeout kills the child and falls back to the cache` (fake that never answers; source `cache`, child gone).
  - `session init models are remembered and survive reopen` (new `AppDb` on the same file).
  - `providers without a side-effect-free probe never spawn for a list` (agy per Task 2's result: spawn count 0).
  - `corrupt cache reads as empty; invalid model values are dropped`.
  - `hub replies to ctlModelList; disabled provider is unsupported; missing binary without cache is cli-not-found` (`hub.test.ts`).
- [ ] **Step 2: Run** `npx vitest run core/test/modelCatalog.test.ts core/test/hub.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** catalog, probe and hub handler (follow the `ctlWorkspace*` reply pattern). The probe reuses the adapters' spawn/env/kill helpers, not a copy.
- [ ] **Step 4: Run** the same command and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): model catalog from CLI lists, session cache and fallback`. Add the `ctlModelList` contract and the per-provider source to `CONST.md`.

### Task 4: Model picker in New session

**Files:**
- Modify: `ui/src/components/NewSession.tsx`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`, `ui/src/styles.css` (only if the hint row needs it), `e2e/shots/launch.ts` (fake Codex uses the new fixture)
- Create: `e2e/fixtures/codex-model-list.ndjson` (fake Codex answers `initialize` and `model/list` with 3 synthetic models)
- Test: `ui/src/components/NewSession.test.tsx`

**Interfaces:**
- Consumes `ctlModelList` (Task 3) through `request()`.
- The model field stays a text input with a `datalist` of the catalog (`option value` = model id, label = display name); the static `modelAliases` constant moves to core (Task 3). A small line under the field shows the source: `new.modelSource.live` ("From the CLI"), `.cache` ("From your last session, {time}"), `.static`, `.none` ("No list available — type a model name"), plus a refresh button (`refresh: true`) and a loading state.
- When the chosen model has `efforts`, the effort select shows only those; a selected effort the model does not support resets to Default.

- [ ] **Step 1: Failing tests.**
  - `codex and agy show the catalog list` (mock `request` → 3 options; datalist has 3 entries with labels).
  - `typed model not in the list is sent as typed` (`ctlCreate.model` equals the typed text, case kept).
  - `a late model reply for another provider is ignored` (switch provider before the reply resolves).
  - `list failure keeps free text and shows the none hint` (`cli-not-found` and timeout).
  - `refresh asks core with refresh: true`.
  - `model efforts narrow the effort select`.
- [ ] **Step 2: Run** `npx vitest run ui/src/components/NewSession.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command, `npx tsc -b`, and `npm run shots` (`SHOTS_SCENES=newsession-claude,newsession-codex,newsession-agy` while iterating, the full run before reporting). Expected: PASS; UI done definition met.
- [ ] **Step 5: Commit** `feat(ui): model list for every provider in New session`.

### Task 5: Compact limits in the sidebar

**Files:**
- Modify: `ui/src/components/LimitCards.tsx`, `ui/src/components/Sidebar.tsx`, `ui/src/App.tsx`, `ui/src/styles.css`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`, `e2e/shots/shots.spec.ts` (header assertion), `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md` (§2.7 and §6.9: limits live in the sidebar, decided by Samet 2026-12-05)
- Create: `ui/src/components/LimitCards.test.tsx`
- Test: `ui/src/App.test.tsx`

**Interfaces:**
- `LimitCards` gains `variant?: 'detail' | 'compact'` (default `detail`; `LimitsPanel` keeps it). Compact: one block per enabled provider, stacked: mascot + provider name on one line, then one line per window (label, thin bar, percent); reset time and source/stale text in `title`; agy refresh `⟳` kept; no-data shows `limits.noDataYet` in one line.
- `Sidebar` props gain `limits: LimitCardsProps`. The block sits between the session list and the footer; the session list scrolls, the limits block does not (`flex-shrink: 0`).
- The top bar loses `LimitCards`. `.dashboard-top` drops `max-height: 45dvh` and the ≥ 1560 px two-column rule; the header is one row (workspace bar + layout menu).

- [ ] **Step 1: Failing tests.**
  - `compact variant renders one stacked block per enabled provider` (agy disabled → two blocks).
  - `compact variant shows no-data, stale and threshold states` (same inputs as the detail cards; percent text and `title` present).
  - `top bar has no limit cards; sidebar has them` (`App.test.tsx`).
  - `compact limits stay visible with a long session list` (50 reader sessions: the limits block is outside the scrolling list element).
  - In `shots.spec.ts`: for scene `start` at 1000x700, `headerHeight ≤ 0.15 × height` and `overflowX` false at both sizes.
- [ ] **Step 2: Run** `npx vitest run ui/src/components/LimitCards.test.tsx ui/src/App.test.tsx`. Expected: FAIL. (`npm run shots` fails on the header assertion.)
- [ ] **Step 3: Implement.** Reuse the existing limit colors and bar classes; no new visual language.
- [ ] **Step 4: Run** the same command, `npx tsc -b` and `npm run shots`. Expected: PASS; UI done definition met (manager compares `start-1000x700-*` with the Task 1 baseline).
- [ ] **Step 5: Commit** `feat(ui): move limit cards into a compact sidebar block`.

### Task 6: Sidebar filtered by selected folders

**Files:**
- Modify: `shared/types.ts`, `core/src/settings.ts`, `ui/src/App.tsx`, `ui/src/components/Sidebar.tsx`, `ui/src/components/Settings.tsx`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`, `e2e/shots/scenes.ts` (settings scene shows two folders)
- Test: `core/test/settings.test.ts`, `ui/src/App.test.tsx`, `ui/src/components/Settings.test.tsx`

**Interfaces:**
- `ServerSettings.projectsRoot: string` is replaced by `sidebarFolders: string[]` (default `[]`). Each entry: trimmed, absolute, ≤ 1024 chars, no NUL; at most 50; duplicates by `workspaceKey` dropped (first kept). Migration in `parseSettings`: stored settings without `sidebarFolders` and with a non-empty `projectsRoot` read as `[projectsRoot]`. An invalid list in `reject` mode throws `Invalid setting: sidebarFolders`.
- Effective filter (renderer, `sidebarFilter(settings, workspaces): { source: 'settings' | 'workspaces' | 'none'; folders: string[] }`):
  1. `sidebarFolders` non-empty → those folders (`settings`).
  2. Else the paths of non-archived workspaces, if any (`workspaces`).
  3. Else no filter (`none`): every session shows.
  A session matches when its `cwd` (else `workspace`) equals a folder or is inside it, using the existing `normalizeDirectory`/`workspaceKey` rules. Unmatched agents follow their `cwd` the same way. The filter replaces the `projectsRoot` check in `sessionEntries` and so applies wherever `active` is used (sidebar and the "All" grid). Controlled sessions in the top bar are not filtered.
- Sidebar shows one line under "All": `sidebar.filter.settings` ("{n} folders"), `.workspaces` ("Workspace folders"), `.none` ("All folders"), plus `sidebar.hidden` ("{n} hidden") when the filter hides sessions; the line opens Settings.
- Settings: "Sidebar folders" list with one row per folder (path + remove), "Add folder" (`window.core.pickFolder`) and a text field + Add for typed paths; inline error for invalid paths. Helper text explains the workspace fallback.

- [ ] **Step 1: Failing tests.**
  - `parses sidebarFolders and migrates projectsRoot` (`settings.test.ts`: limits, dedupe on Windows case, NUL, relative path, 51st entry, reject mode).
  - `settings folders filter the sidebar including subfolders` (`App.test.tsx`).
  - `empty folder list falls back to workspace folders, then to all`.
  - `sidebar shows the filter source and the hidden count`.
  - `archived workspaces are not used as fallback folders`.
  - `settings adds, types and removes sidebar folders` (`Settings.test.tsx`, en and tr strings).
- [ ] **Step 2: Run** `npx vitest run core/test/settings.test.ts ui/src/App.test.tsx ui/src/components/Settings.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.** Remove every `projectsRoot` use (`rg projectsRoot` returns only the migration line and its test).
- [ ] **Step 4: Run** the same command, `npx tsc -b` and `npm run shots`. Expected: PASS; UI done definition met (`start-*`, `settings-*`).
- [ ] **Step 5: Commit** `feat: sidebar shows sessions from selected folders`. Record the fallback rule in `CONST.md`.

### Task 7: End-to-end coverage

**Files:**
- Create: `e2e/ui-fixes.spec.ts`

**Interfaces:**
- Consumes `launchApp()` (Task 1) or the existing `fixtureHome.ts` helpers, `e2e/fixtures/codex-model-list.ndjson` (Task 4) and `ctlModelList`.

- [ ] **Step 1: Write the specs.**
  - `new session lists codex models from the CLI and starts with a picked one` (fake Codex answers `model/list`; the started session's model equals the picked id).
  - `limits sit in the sidebar and the header stays one row at 1000x700`.
  - `sidebar folder filter survives relaunch` (add a folder in Settings, relaunch with the same profile, only matching sessions listed).
- [ ] **Step 2: Do not run yet.** The phase-end run covers it (needs Samet's approval for e2e).
- [ ] **Step 3: Commit** `test(e2e): cover model list, sidebar limits and folder filter`.

## Deferred

- Visual redesign (layout polish, typography, colors, the sidebar look): the design phase, planned separately. This phase's screenshots are its baseline.
- Model list in the Composer for a running session already comes from `init` (unchanged). Role settings model field: uses the same catalog only if it is a one-line change; otherwise deferred.
- Per-workspace sidebar filters, hiding controlled sessions by folder: not requested.
- Phase 4/3/2 deferred items in `BACKLOG.md` stay deferred.

## Done when

- [ ] `npx vitest run`, `npx tsc -b`, `npm run build` and `npm run shots` pass.
- [ ] `npm run e2e` passes (run only after Samet approves).
- [ ] Manager reviewed the final full shot set (28+ PNGs) against the Task 1 baseline and recorded the result in `BACKLOGLOG.md`.
- [ ] Manual smoke on Windows in a disposable profile (`AGENT_DASHBOARD_USER_DATA`): New session model lists for all three real CLIs, limits in the sidebar at a narrow window, folder filter with settings / workspaces / none, both languages.
- [ ] `CLAUDE.md` lists `e2e/shots/`, `core/src/models/` and the `shots` commands; its plan pointer names this file.

## Decisions

Plan approved by Samet on 2026-12-05.

1. Decided (Samet, 2026-12-05): with no folder in Settings, the sidebar uses the open (non-archived) workspace folders; with no workspace either, it shows everything (Task 6).
2. Decided (Samet, 2026-12-05): the folder list is free (folder picker or typed path), not limited to workspaces; the old single `projectsRoot` value migrates into it (Task 6).
3. Decided (Samet, 2026-12-05): model lists come from the CLI where a side-effect-free probe exists, else from the last session's list (cache), with a static fallback and free text always available (Tasks 2-4).
4. Decided (Samet, 2026-12-05): limits leave the top bar entirely; the spec's "three limit bars in the top bar" (§2.7, §6.9) is updated to "compact limits in the sidebar, always visible". The detail cards stay in the Limits panel (Task 5).
