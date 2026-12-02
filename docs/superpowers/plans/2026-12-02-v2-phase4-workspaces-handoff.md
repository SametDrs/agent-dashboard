# agent-dashboard v2 — Phase 4 (Workspaces + hand-off) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Organize controlled sessions by folder, restore the selected workspace and session after restart, reopen ended sessions from searchable history, resume or hand off external read-only sessions, recover automatically from failed native resumes via self hand-off, and hand off conversations with bounded git diff summaries.

**Architecture:** `app.db` owns workspace identity and session links. `CoreHub` exposes workspace, history and external-session commands over the existing typed MessagePort. `SessionManager` reuses lazy resume, owns the live summary turn, handles automatic self hand-off on resume failure, and reads workspace git diff summaries via no-shell `execFile`. The renderer builds the top bar from workspace and session state, deduplicates controlled sessions from read-only views, and stores selection in its existing user-data profile.

**Tech Stack:** Electron, TypeScript, React 18, SQLite through `core/src/util/sqlite.ts`, zod, Vitest, and Playwright with the existing fake CLIs. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md` (§2 goals 3–4, §6.4, §6.6, §6.9 top bar, §8 phase 4, §9a.3 all steps and final paragraph, §9a.13, §9a.14).

## Global Constraints

- `core` never imports `electron`, `app/` or `ui/`. Electron keeps `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, typed IPC and no remote content. CLI children use no shell and receive `cwd` as a spawn option.
- Every new UI string goes through `useT` with English and Turkish entries. Core never sends display text. Use codes and data on the wire, as with `EventText`. The fixed hand-off prompt and summary are provider input.
- No app-owned network requests. Provider requests come from the CLIs. Never write CLI global configs (`~/.claude`, `~/.codex`, `~/.gemini`) or touch the opt-in statusline bridge in this phase.
- Never open or print `.env`, tokens, keys or credential files. Keep fixtures synthetic and keep personal paths and user-specific defaults out of code.
- TDD. Run the failing test before the implementation. Make one commit per finished task on `v2`, then push `v2`. No AI attribution.
- Every **Files** list also includes `BACKLOG.md`, `BACKLOGLOG.md` and `CONST.md` in the same implementation commit. Update the next task and blockers in `BACKLOG.md`, append the date, task, commit, writer/reviewer and test result to `BACKLOGLOG.md`, and record new fixed facts in `CONST.md`. Keep the project map in `CLAUDE.md` accurate when it changes.

## Review Focus

1. **Migration splits one Windows folder or drops history for a missing folder.** Task 1 tests mixed case, slash and trailing-separator variants across open and ended rows, with the old settings and transcript intact.
2. **Reopen races the previous provider process or duplicates the chat.** Task 3 tests repeated reopen while close is still pending, followed by one native resume with the same id and contiguous chat sequence.
3. **A reconnect or a closed tab hides an approval in another workspace.** Task 4 tests restoring a valid selection, clearing an ended selection after a fresh snapshot and navigating from the existing global badge to the correct workspace and session.
4. **Fallback omits real edits, forwards failed edits/oversized text, or hangs on git.** Task 6 tests successful tool/result pairs from all three providers, corrupt and legacy records, the shared summary cap, and bounded no-shell git diff timeout/omission.
5. **A user send or a late source reply is captured as the hand-off summary.** Task 7 tests the source guard, timeout followed by late output, and one target prompt. The same task checks that closing the source or shutting down during capture cancels the transfer.
6. **External resume hijacks a live CLI or duplicates the session in reader and controlled lists.** Tasks 9–10 test per-provider liveness rules (live PID refusal, uncertain confirmation, foreign process check), idempotent/reopen deduplication by `(provider, nativeId)`, and hiding controlled entries from read-only lists.
7. **Automatic self hand-off loops on repeated resume failure or ends the session on non-resume errors.** Task 11 tests that only resume-specific adapter errors trigger self hand-off, `cli-not-found`/`invalid-cwd`/startup mode errors leave the session intact, a failed replacement start keeps the old tab open, and a self-handed-off session never self-hands-off again across restarts.

---

### Task 1: Workspace storage and v4 migration

**Files:**
- Create: `core/src/workspaces/path.ts`, `core/src/workspaces/repo.ts`, `core/test/workspaceRepo.test.ts`
- Modify: `core/src/db.ts`, `core/src/sessions/repo.ts`, `core/src/sessions/manager.ts`, `shared/types.ts`, `core/test/db.test.ts`, `core/test/sessionRepo.test.ts`, `core/test/sessionManager.test.ts`, `core/test/hub.test.ts`

**Interfaces:**
- Consumes: `openAppDb(dataDir: string): AppDb`, `AppDb.raw(): DatabaseSync`, `createSessionRepo(appDb: AppDb): SessionRepo`.
- Produces in `shared/types.ts`:
  ```ts
  export interface Workspace {
    id: string; path: string; name: string; createdAt: number; lastUsedAt: number; archived: boolean;
  }
  ```
- Produces in `core/src/workspaces/`:
  ```ts
  export interface NormalizedWorkspacePath { path: string; key: string }
  export function normalizeWorkspacePath(input: string, platform?: NodeJS.Platform): NormalizedWorkspacePath | null;
  export function existingWorkspacePath(input: string): NormalizedWorkspacePath | null;
  export interface WorkspaceRepo {
    list(): Workspace[];
    get(id: string): Workspace | null;
    upsert(folder: NormalizedWorkspacePath, now: number): Workspace;
    rename(id: string, name: string): Workspace | null;
    archive(id: string): 'archived' | 'missing' | 'busy';
    touch(id: string, now: number): void;
  }
  export function createWorkspaceRepo(appDb: AppDb): WorkspaceRepo;
  ```
- Adds `workspaceId: string | null` and `handoffSourceSessionId: string | null` to `SessionRecord` and its SQL mapping. `SessionPatch` gains those fields through the existing `Omit`.

- [ ] **Step 1: Failing tests.** `v3 attaches open and ended rows by cwd` (`expect(new Set(rows.map(r => r.workspaceId)).size).toBe(1)` for Windows variants, `expect(history).toEqual(oldHistory)`, `expect(version).toBe(4)`). `workspace paths preserve roots and POSIX case` (`expect(winA.key).toBe(winB.key)`, `expect(posixA.key).not.toBe(posixB.key)`). `archive refuses an open session and re-add preserves the name` (`expect(workspaces.archive(id)).toBe('busy')`, then re-add returns the same id and edited name after ending and archiving).
- [ ] **Step 2: Run** `npx vitest run core/test/db.test.ts core/test/sessionRepo.test.ts core/test/workspaceRepo.test.ts`. Expected: FAIL on v4 backfill and workspace repo assertions.
- [ ] **Step 3: Implement.** Add a code migration at index 3 inside the existing `BEGIN IMMEDIATE`/rollback block. Create `workspaces(id, path, path_key, name, created_at, last_used_at, archived)` with unique `path` and `path_key`, add nullable `workspace_id` and `handoff_source_session_id` to `controlled_sessions`, and index `(workspace_id, ended_at)`. Normalize lexically with the platform path API, preserving drive/UNC roots, stripping non-root trailing separators and rejecting relative, drive-relative and NUL paths. Keep path spelling for display and fold the key on Windows. Use the same normalization during migration and add, and `statSync(...).isDirectory()` only for live validation. Backfill all valid absolute cwd values, including missing folders, taking the earliest `created_at` and latest `updated_at` per workspace. Preserve session cwd, ids, settings and chat. A malformed legacy cwd leaves its row intact with a null link. Use basename (root path for a root folder), upsert by key without replacing the name or id, and make archive conditional on zero open rows. Use native absolute paths in DB fixtures on each platform and pass `'win32'` explicitly in normalization tests. Extend the existing record fixtures and v1-to-current assertions. Ordinary creates can still write a null workspace link until Task 2.
- [ ] **Step 4: Run** `npx vitest run core/test/db.test.ts core/test/sessionRepo.test.ts core/test/workspaceRepo.test.ts core/test/sessionManager.test.ts core/test/hub.test.ts` and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add workspace storage and backfill controlled sessions`.

### Task 2: Workspace commands and controlled-session attachment

**Files:**
- Modify: `shared/types.ts`, `core/src/sessions/clientMsg.ts`, `core/src/sessions/manager.ts`, `core/src/hub.ts`, `core/src/store.ts`, `ui/src/coreStore.ts`, `ui/src/components/ctlError.ts`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`
- Test: `core/test/hub.test.ts`, `core/test/store.test.ts`, `core/test/sessionManager.test.ts`, `core/test/codexAdapter.test.ts`, `core/test/agyAdapter.test.ts`, `ui/src/coreStore.test.ts`, `ui/src/components/testSession.ts`

**Interfaces:**
- Consumes: Task 1 `WorkspaceRepo`, `existingWorkspacePath(input: string): NormalizedWorkspacePath | null`, and the existing `create(req: CreateRequest): Promise<CreateResult>` with `CreateRequest = { provider: Provider; cwd: string; model: string | null; effort: string | null; permissionMode: PermissionMode }`.
- Produces these `ClientMsg` variants:
  ```ts
  | { type: 'ctlWorkspaceList' | 'ctlWorkspaceRecent'; requestId: number }
  | { type: 'ctlWorkspaceAdd'; requestId: number; path: string }
  | { type: 'ctlWorkspaceRename'; requestId: number; workspaceId: string; name: string }
  | { type: 'ctlWorkspaceArchive'; requestId: number; workspaceId: string }
  ```
- Adds `workspaceId: string | null` to `ControlledSession`, `workspaces: Workspace[]` to the server `snapshot`, and `{ type: 'workspaces'; workspaces: Workspace[] }` to `ServerMsg`. `ctlReply` gains optional `workspaceId?: string`, `workspaces?: Workspace[]` and `recentFolders?: Workspace[]`. List returns `workspaces`, Recent returns `recentFolders`, and each successful mutation returns `workspaceId`. Adds `'unknown-workspace'` to `CtlError`.
- `SessionManagerOptions` gains `workspaces: WorkspaceRepo` and `workspaceChanged: () => void`. `Store` gains the fourth constructor parameter `readWorkspaces: () => Workspace[]` with a default empty array. `DashState` gains `workspaces: Workspace[]`. Extend `CtlRequest` for the five commands. `request(message: CtlRequest): Promise<CtlReply>` keeps its contract.

- [ ] **Step 1: Failing tests.** `workspace commands validate and broadcast` (`expect(badAdd.error).toBe('invalid-cwd')`, `expect(malformedRename.error).toBe('invalid-input')`, `expect(archivingOpen.error).toBe('busy')`, `expect(otherSnapshot.workspaces).toContainEqual(renamed)`). `ctlCreate attaches and lists a recent folder before ctl publication` (`expect(ctl.workspaceId).toBe(workspace.id)`, `expect(recentFolders[0].id).toBe(workspace.id)`). `workspace snapshot replaces stale metadata` (`expect(state.workspaces).toEqual(snapshot.workspaces)`).
- [ ] **Step 2: Run** `npx vitest run core/test/hub.test.ts core/test/store.test.ts core/test/sessionManager.test.ts ui/src/coreStore.test.ts`. Expected: FAIL on routing, attachment and snapshot state.
- [ ] **Step 3: Implement.** Add zod schemas in `clientMsg.ts` and use the existing `receiveCtl` correlation. Require valid ids, path length up to 4096, and a trimmed nonblank name up to 120 characters with no NUL. Add validates before upsert. List includes archived records. Recent returns the ten newest by `lastUsedAt`, with a stable id tie-break, including archived choices. Re-adding an archived path validates it and reactivates the same workspace. After create validates the cwd, adapter and controls, upsert its workspace and save the id with the session. Preserve `ctlCreate` by cwd for existing callers. An explicit create in an archived folder reactivates it. Broadcast workspace updates before publishing the new session. Update manager harnesses and typed view defaults. Keep the workspaces in the store's snapshots for both initial attach and reconnect. New command failures use codes and omit raw database or filesystem error text. Register `ctl.error.unknown-workspace` in both dictionaries and in `ctlError.ts`.
- [ ] **Step 4: Run** `npx vitest run core/test ui/src/coreStore.test.ts` and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): expose workspace commands and attach new sessions`.

### Task 3: Search ended controlled sessions and reopen lazily

**Files:**
- Modify: `shared/types.ts`, `core/src/sessions/repo.ts`, `core/src/sessions/manager.ts`, `core/src/sessions/clientMsg.ts`, `core/src/hub.ts`, `ui/src/coreStore.ts`
- Test: `core/test/sessionRepo.test.ts`, `core/test/sessionManager.test.ts`, `core/test/hub.test.ts`

**Interfaces:**
- Consumes: `SessionRepo.page(sessionId: string, beforeSeq: number | null, limit: number): { items: ChatItem[]; hasMore: boolean }`, and `SessionManager.send(sessionId: string, text: string): CtlError | null`, `restart(sessionId: string): CtlError | null` and `end(sessionId: string): CtlError | null`.
- Produces:
  ```ts
  export interface WorkspaceHistoryEntry {
    sessionId: string; provider: Provider; title: string; firstUserText: string | null;
    endedAt: number; canResume: boolean;
  }
  // SessionRepo
  get(id: string): SessionRecord | null;
  history(workspaceId: string, query: string): WorkspaceHistoryEntry[];
  reopen(workspaceId: string, sessionId: string, now: number): boolean;
  // SessionManager
  history(workspaceId: string, query: string): WorkspaceHistoryEntry[];
  reopen(workspaceId: string, sessionId: string): CreateResult;
  ```
- Adds `{ type: 'ctlWorkspaceHistory'; requestId: number; workspaceId: string; query: string }` and `{ type: 'ctlHistoryResume'; requestId: number; workspaceId: string; sessionId: string }` to `ClientMsg` and `CtlRequest` (without `requestId` for the latter type). History replies use `ctlReply` with optional `history?: WorkspaceHistoryEntry[]` and `workspaceId`. Resume success uses `sessionId` as for `ctlCreate`.

- [ ] **Step 1: Failing tests.** `history searches only ended rows in the specified workspace` (`expect(ids('needle')).toEqual([titleMatch, firstUserMatch])`, even when a later message matches and a legacy chat row is corrupt). `reopen during close waits and keeps one native id and chat sequence` (`expect(starts).toHaveLength(1)` until the old process closes, `expect(resumeOpts).toMatchObject({ resume: true, sessionId: originalNativeId })`, `expect(seqs).toEqual([...originalSeqs, nextSeq, nextSeq + 1])`). `reopen after hub restart checks membership` (`expect(wrong.error).toBe('unknown-session')`, `expect(reopened.sessionId).toBe(id)`, `expect(opened.live).toBe(false)`).
- [ ] **Step 2: Run** `npx vitest run core/test/sessionRepo.test.ts core/test/sessionManager.test.ts core/test/hub.test.ts`. Expected: FAIL on search and reopen behavior.
- [ ] **Step 3: Implement.** Query indexed ended rows newest first (tie by id) and find the first valid `user` item by `seq`, guarding JSON reads against corrupt rows. Match a trimmed, case-folded substring against the title or full stored first-user text. Send a 160-character preview. Validate query length at 256. Resume requires an active workspace (`unknown-workspace` otherwise) and a record in that workspace (`unknown-session` otherwise). A missing native id has `canResume: false` and returns `unsupported` on resume. Clear `ended_at` conditionally in the DB before publishing `idle`/`live: false`. Reuse the ended runtime's outstanding close barrier when reopening in the same process, or hydrate a runtime and its last `seq` from the repo after restart. Repeated resume of the same open record succeeds without resetting it. Refresh `lastUsedAt` after a successful reopen and broadcast it. Keep native-id selection, cwd validation, adapter start and chat reset in the existing lazy path on the next send or restart.
- [ ] **Step 4: Run** `npx vitest run core/test/sessionRepo.test.ts core/test/sessionManager.test.ts core/test/hub.test.ts` and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): search and reopen workspace session history`.

### Task 4: Workspace top bar, session tabs and saved selection

**Files:**
- Create: `ui/src/components/WorkspaceBar.tsx`
- Modify: `ui/src/App.tsx`, `ui/src/components/NewSession.tsx`, `ui/src/components/Sidebar.tsx`, `ui/src/styles.css`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`
- Test: `ui/src/App.test.tsx`, `ui/src/components/NewSession.test.tsx`, `e2e/control.spec.ts`, `e2e/control-multi.spec.ts`

**Interfaces:**
- Consumes: Task 2 `DashState.workspaces`, `ControlledSession.workspaceId`, workspace commands via `request`, `window.core.pickFolder(): Promise<string | null>`, `Mascot`, `providerName`, `PendingBadge` and `LimitCards`.
- Produces:
  ```ts
  interface WorkspaceBarProps {
    workspaces: Workspace[]; controlled: ControlledSession[]; connected: boolean;
    workspaceId: string | null; sessionId: string | null;
    onWorkspace: (workspaceId: string) => void;
    onSession: (sessionId: string) => void;
    onNew: () => void;
  }
  export function WorkspaceBar(props: WorkspaceBarProps): React.JSX.Element;
  // AppBody selection stored as JSON under 'ad-workspace-selection'.
  interface WorkspaceSelection {
    workspaceId: string | null; sessionIds: Record<string, string>;
  }
  ```
- `NewSessionProps` gains `initialCwd?: string`. `onCreated: (sessionId: string) => void` and the `ctlCreate` payload stay as they are. The `new` dialog captures the initial `cwd` when opened.

- [ ] **Step 1: Failing tests.** `restores selection and follows an approval across workspaces after reconnect` (`expect(screen.getByRole('tab', { name: /1 pending approval/ })).toBeTruthy()`, click the global badge and `expect(secondSessionTab.getAttribute('aria-selected')).toBe('true')` after the previous tab ends and a new snapshot arrives). `new session prefills the selected workspace and keeps Folder editable` (`expect(folder.value).toBe(workspace.path)`, then edit and check `ctlCreate.cwd`). `folder picker and recent actions use workspace commands` (`expect(request).toHaveBeenCalledWith({ type: 'ctlWorkspaceAdd', path })`, and cancellation sends nothing).
- [ ] **Step 2: Run** `npx vitest run ui/src/App.test.tsx ui/src/components/NewSession.test.tsx`. Expected: FAIL on tabs, selection or preset folder.
- [ ] **Step 3: Implement.** Place the two tab rows alongside the existing limit cards above the main content. Show one session tab for each `endedAt === null` row in the active workspace, with mascot, title, localized status and count. Sum pending counts across each workspace's open sessions even when it is inactive. Retain the global oldest-approval shortcut, title count and sound. Route it and `SessionGrid.onPickChat` through the same selection as a session tab. Remove the controlled list and new-session button from `Sidebar`, preserving its reader groups, settings and existing links. Provide Add (picker and recent folders), Rename and Archive with localized errors. New Session uses the active path or an empty editable Folder for the first session. Derive the new session's workspace from store state when its id appears. Validate stored selection after a connected snapshot, fall back to the first active workspace and its first open session, and allow an empty workspace. Keep reader navigation separate from the saved controlled tab. Update existing E2E selectors to scoped workspace/session tablists, and use `initialCwd`-compatible setup for the first session.
- [ ] **Step 4: Run** `npx vitest run ui/src`, `npx tsc -b` and `npm run e2e`. Expected: PASS, including the existing reader and control cases.
- [ ] **Step 5: Commit** `feat(ui): add workspace and controlled session tabs`.

### Task 5: Workspace history UI

**Files:**
- Create: `ui/src/components/WorkspaceHistory.tsx`, `ui/src/components/WorkspaceHistory.test.tsx`
- Modify: `ui/src/App.tsx`, `ui/src/components/WorkspaceBar.tsx`, `ui/src/styles.css`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`

**Interfaces:**
- Consumes: Task 3 `ctlWorkspaceHistory`, `ctlHistoryResume`, `WorkspaceHistoryEntry`, and Task 4's controlled-session selection.
- Produces `onHistory: () => void` on `WorkspaceBarProps` and:
  ```ts
  interface WorkspaceHistoryProps {
    workspace: Workspace; connected: boolean;
    onClose: () => void; onResumed: (sessionId: string) => void;
  }
  export function WorkspaceHistory(props: WorkspaceHistoryProps): React.JSX.Element;
  ```

- [ ] **Step 1: Failing tests.** `history drops a late reply from an older search` (`expect(screen.queryByText('Old result')).toBeNull()` after the newer reply renders). `resume navigates only after success` (`expect(onResumed).toHaveBeenCalledWith(id)` after `ctlHistoryResume`, `expect(onResumed).not.toHaveBeenCalled()` on disconnect or failure). `non-resumable history row cannot issue a command` (`expect(resumeButton.disabled).toBe(true)`).
- [ ] **Step 2: Run** `npx vitest run ui/src/components/WorkspaceHistory.test.tsx ui/src/App.test.tsx`. Expected: FAIL on history rendering and commands.
- [ ] **Step 3: Implement.** Open history for the active workspace with its id captured in the dialog. Show provider, title, first message preview and ended time. Search through the hub with a short debounce. Drop stale responses when the query, connection or dialog changes. Show translated empty, loading and error states. Disable each resume action while its request is pending. On success, select the returned id through the same path as New Session. Keep the dialog open on a failed reply.
- [ ] **Step 4: Run** `npx vitest run ui/src/components/WorkspaceHistory.test.tsx ui/src/App.test.tsx ui/src/i18n/i18n.test.ts` and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): browse and resume workspace history`.

### Task 6: Transcript fallback, edited file metadata and git diff summary

**Files:**
- Create: `core/src/sessions/handoffSummary.ts`, `core/test/handoffSummary.test.ts`
- Modify: `shared/types.ts`, `core/src/sessions/repo.ts`, `core/src/sessions/manager.ts`, `core/src/providers/types.ts`, `core/src/providers/agy/adapter.ts`
- Test: `core/test/sessionRepo.test.ts`, `core/test/sessionManager.test.ts`, `core/test/agyAdapter.test.ts`

**Interfaces:**
- Consumes: `AdapterEvent` variants `tool.call { toolUseId, name, input }` and `tool.result { toolUseId, ok, text }`, and the persisted `ChatItem` union.
- Produces `editedFiles?: string[]` on the stored `tool` and `toolResult` items and on the `AdapterEvent` `tool.result` variant. Adds `handoffItems(sessionId: string): Iterable<ChatItem>` to `SessionRepo`, newest sequence first.
- Produces in `core/src/sessions/handoffSummary.ts`:
  ```ts
  export const HANDOFF_TEXT_CAP = 12_000;
  export const GIT_DIFF_TIMEOUT_MS = 3_000;
  export const GIT_DIFF_CAP = 2_000;
  export function buildHandoffFallback(items: Iterable<ChatItem>): string;
  export function capHandoffText(text: string): string;
  export function readWorkspaceDiffSummary(
    cwd: string,
    opts?: { timeoutMs?: number; cap?: number; run?: (args: string[], cwd: string, timeoutMs: number) => Promise<string | null> },
  ): Promise<string | null>;
  export function appendHandoffDiff(summary: string, diffSummary: string | null): string;
  ```

- [ ] **Step 1: Failing tests.** `fallback includes recent dialogue and only confirmed edits` (`expect(summary).toContain('b.ts')` for the second Codex change, and include Claude and agy paths, with `expect(summary).not.toContain('failed.ts')`). `fallback tolerates corrupt and pre-v4 tool rows and caps Unicode` (`expect(summary.length).toBeLessThanOrEqual(12_000)`, `expect(summary).not.toMatch(/[\uD800-\uDBFF]$/u)`, `expect(summary).toContain('newest user text')`). `agy completed diff records all paths` (`expect(result.editedFiles).toEqual(['a.ts', 'b.ts'])`). `git diff summary appends stat and untracked files, caps size and omits silently on failure` (`expect(diff).toContain('a.ts')`, `expect(diff).toContain('new.txt')`, `expect(diff!.length).toBeLessThanOrEqual(GIT_DIFF_CAP)`, `expect(await readWorkspaceDiffSummary(nonGitDir)).toBeNull()`, `expect(appendHandoffDiff('x'.repeat(HANDOFF_TEXT_CAP), diff).length).toBeLessThanOrEqual(HANDOFF_TEXT_CAP)`).
- [ ] **Step 2: Run** `npx vitest run core/test/handoffSummary.test.ts core/test/sessionRepo.test.ts core/test/sessionManager.test.ts core/test/agyAdapter.test.ts`. Expected: FAIL on summary, git diff helper and missing path metadata.
- [ ] **Step 3: Implement.** Capture only bounded path strings from Claude `Edit`/`Write`/`MultiEdit` `file_path`, Codex `edit` `input.changes[].path`, and agy `edit` `rawInput`/`args` `Path` or completed `content` diff paths. Pair call paths with an `ok` result by `toolUseId`. Use successful legacy pairs where the stored Claude/Codex summary contains a path. Skip unstructured legacy items without path evidence, tool output text and unsuccessful edits. Stream SQLite rows in descending `seq` and skip invalid JSON/unsupported shapes. Build provider input from the last 12 delivered user/non-warning assistant messages, in conversation order, and up to 40 unique edited paths. Reserve space for the file list, retain the newest dialogue first when trimming, and cap the complete payload without splitting a surrogate pair. Keep empty transcripts usable with a short fixed context marker.
  - Implement `readWorkspaceDiffSummary` via `execFile('git', args, { cwd, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 256 * 1024 })` (no shell). Run `['--no-optional-locks', 'diff', '--stat', 'HEAD']` (falling back to `['--no-optional-locks', 'diff', '--stat']` on an unborn branch with no `HEAD`) and `['--no-optional-locks', 'ls-files', '--others', '--exclude-standard']` (capped to 40 paths). Combine non-empty sections, cap to `GIT_DIFF_CAP` without splitting a surrogate pair, and return `null` silently on missing `git`, non-git directory, timeout, error or empty output. `appendHandoffDiff` appends a non-empty diff block to `summary`, reserving space for the bounded diff block and trimming `summary` cleanly so the combined text stays within `HANDOFF_TEXT_CAP`.
- [ ] **Step 4: Run** `npx vitest run core/test/handoffSummary.test.ts core/test/sessionRepo.test.ts core/test/sessionManager.test.ts core/test/agyAdapter.test.ts` and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): build bounded hand-off summaries and git diff stat`.

### Task 7: Live hand-off and target session creation

**Files:**
- Modify: `shared/types.ts`, `core/src/sessions/manager.ts`, `core/src/sessions/clientMsg.ts`, `core/src/hub.ts`, `ui/src/coreStore.ts`
- Test: `core/test/sessionManager.test.ts`, `core/test/hub.test.ts`, `ui/src/coreStore.test.ts`, `ui/src/components/testSession.ts`

**Interfaces:**
- Consumes: `CreateRequest`, `CreateResult`, `ProviderSession.send(text: string): boolean`, Task 6 summary and git diff functions (`buildHandoffFallback`, `capHandoffText`, `readWorkspaceDiffSummary`, `appendHandoffDiff`) and the existing generation-gated `assistant`, `turn.end`, and `exit` events.
- Produces `export const HANDOFF_CAPTURE_MS = 120_000` (real CLIs need well over 10 s for a summary turn), optional `readDiff?: (cwd: string) => Promise<string | null>` on `SessionManagerOptions` (defaults to `readWorkspaceDiffSummary`), `SessionManager.handoff(sourceSessionId: string, provider: Provider): CtlError | null`, which validates and claims synchronously and finishes asynchronously, and private `startNew(req: CreateRequest, handoff?: { sourceSessionId: string; text: string }): CreateResult`, with public `create(req: CreateRequest): Promise<CreateResult>` delegating to it.
- Adds `{ type: 'ctlHandoff'; requestId: number; sessionId: string; provider: Provider }` to `ClientMsg`, its request-id-free form to `CtlRequest`, and `handoffSourceSessionId: string | null` and `handoffPending: boolean` to `ControlledSession`. `ctlHandoff` replies `ok: true` as soon as the hand-off is accepted (so the 15-second request timeout never covers the capture). Completion is the new server message `{ type: 'handoffDone'; sourceSessionId: string; targetSessionId: string | null; error: CtlError | null; detail?: string }`, sent after the target `ctl` publication; `CoreStore` exposes `onHandoffDone(notify: (msg: HandoffDoneMsg) => void): () => void` and the renderer navigates on it. For `cli-not-found`, `detail` is the target provider.

- [ ] **Step 1: Failing tests.** `live hand-off captures exactly one turn and rejects concurrent source sends` (`expect(manager.send(sourceId, 'racing')).toBe('busy')`, `expect(target.sent).toEqual(['Goal: ...'])`, `expect(source.closed).toBe(0)`). `time-out uses stored chat once despite a late successful source reply` (`await vi.advanceTimersByTimeAsync(HANDOFF_CAPTURE_MS)`, `expect(target.sent).toEqual([fallback])` after the stale reply). `ctlHandoff replies before capture ends and handoffDone carries the target` (`expect(reply.ok).toBe(true)` while `handoffPending` is true, then `expect(done).toMatchObject({ sourceSessionId, targetSessionId: expect.any(String), error: null })`). `non-live, busy, failed and empty source replies use fallback` (`expect(extraSourceStarts).toBe(0)` for non-live, `expect(targetOpts).toMatchObject({ cwd, model: null, effort: null, permissionMode: 'ask' })`). `git diff summary is appended to hand-off text and errors omit it silently` (`expect(target.sent[0]).toContain('Workspace diff:')`, `expect(target.sent[0].length).toBeLessThanOrEqual(HANDOFF_TEXT_CAP)`). `end or shutdown cancels capture` (`expect(targetStarts).toHaveLength(0)`). `target start refusal leaves no empty success tab` (`expect(done.error).not.toBeNull()`, `expect(done.targetSessionId).toBeNull()`, `expect(repo.open().map(r => r.id)).toEqual([sourceId])`). Verify the target link survives a fresh manager load.
- [ ] **Step 2: Run** `npx vitest run core/test/sessionManager.test.ts core/test/hub.test.ts`. Expected: FAIL on capture, fallback, diff append and target linking.
- [ ] **Step 3: Implement.** Validate the controlled source, its active workspace and a different available target with `ask` support before prompting. Snapshot the fallback before any live prompt is sent. Use live capture only with an attached idle process, zero outstanding turns, no pending approval, no queued controls/outbox and no in-flight setting or close. Send the fixed provider prompt `Summarize this conversation for a developer taking over. Include the goal, decisions, work done, open work, and changed files. Reply with the summary only. Do not use tools.`
  - Claim the source synchronously before dispatch. Reject public `send`, `set`, `restart` and another `handoff` with `busy` while claimed. Let approval answers and Stop use their existing routes. End and shutdown cancel the operation. Publish `handoffPending` and clear it on every settlement.
  - Write only to the already attached source process through the existing prompt accounting. A false return or throw uses the fallback without starting a source process. Attribute finalized assistant chunks and the first terminal result to the claimed generation and turn. Account for callbacks emitted synchronously in `send` before accepting a result. Use only a nonblank captured reply from a successful, uninterrupted turn. On failure, exit, Stop on the source or the `HANDOFF_CAPTURE_MS` deadline, settle once with the pre-prompt fallback. Clear the timer, let late output finish in the source's normal chat, and keep its process and tab under the usual controls.
  - Kick off `readDiff(source.cwd)` (catching errors to `null`) in parallel with live capture or before settling fallback; cancel cleanly if the source ends or the manager shuts down while `readDiff` is pending. Combine the chosen summary and `diffSummary` with `appendHandoffDiff` before queuing the target prompt.
  - Start the target in the source workspace with model/effort `null` and permission mode `ask`. Reuse the `create` startup path and persist the source id with the initial record. Queue the capped summary via the target's normal first-send path before exposing the target tab or acknowledging success. Suppress early target `ctl` publication from synchronous adapter callbacks until the summary is accepted. A write refused before acceptance or a synchronous startup failure closes and removes the unstarted target. Later provider failures use the existing error path. Keep both sessions open on success. Broadcast `handoffDone` to all clients (a reconnecting renderer learns the result from the snapshot's `handoffPending`/`handoffSourceSessionId`). Stop on the source during capture ends the capture at once and uses the fallback.
- [ ] **Step 4: Run** `npx vitest run core/test ui/src/coreStore.test.ts` and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): hand off controlled sessions between providers`.

### Task 8: Composer hand-off action, `/handoff` and `/new`

**Files:**
- Modify: `ui/src/App.tsx`, `ui/src/components/ChatView.tsx`, `ui/src/components/Composer.tsx`, `ui/src/styles.css`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`
- Test: `ui/src/components/Composer.test.tsx`, `ui/src/App.test.tsx`

**Interfaces:**
- Consumes: `ProviderInfo[]` from `useCore()`, Task 7 `ctlHandoff` and `handoffPending`, and Task 4's dialog and tab selection.
- Adds these optional callbacks to the props of `ChatView` and `Composer`: `onNew?: () => void` and `onHandoff?: (sessionId: string) => void`. Adds `providers?: ProviderInfo[]` to `Composer` props. `ChatView` reads provider info from `useCore()` and passes the callbacks and providers through.
- Produces in `Composer.tsx`:
  ```ts
  export type ComposerCommand = { type: 'new' } | { type: 'handoff'; provider: Provider }
    | { type: 'invalid' } | { type: 'send'; text: string };
  export function parseComposerCommand(text: string): ComposerCommand;
  ```

- [ ] **Step 1: Failing tests.** `handoff menu and slash command use ctlHandoff and select the target` (`expect(request).toHaveBeenCalledWith({ type: 'ctlHandoff', sessionId, provider: 'codex' })`, `expect(onHandoff).toHaveBeenCalledWith(targetId)` after a `handoffDone` message for that source). `/new opens the preset dialog and unsupported app syntax stays local` (`expect(onNew).toHaveBeenCalledOnce()`, `expect(request).not.toHaveBeenCalled()` for `/handoff` and `/new extra`). `provider commands keep their send route` (`expect(request).toHaveBeenCalledWith({ type: 'ctlSend', sessionId, text: '/compact' })`). `pending hand-off disables Send across remounts` (`expect(sendButton.disabled).toBe(true)`).
- [ ] **Step 2: Run** `npx vitest run ui/src/components/Composer.test.tsx ui/src/App.test.tsx`. Expected: FAIL on command routing and pending controls.
- [ ] **Step 3: Implement.** Render “Hand off to <provider>” in the existing composer menu for providers other than the current one. Disable targets whose `ProviderInfo` says unavailable or lacks `ask`. Recognize exactly `/new` and `/handoff <claude|codex|agy>` (provider ids case-insensitive), and show translated usage for invalid arguments to those app commands. Preserve other slash text on the normal send path. `/new` opens the source workspace's preset dialog. Both hand-off entry points share one request; the target tab is selected when `handoffDone` for that source arrives (only if the user is still on the source), and a `handoffDone` error is shown through the existing localized ctl error path. Keep unsent text if hand-off is refused and surface errors through `runCommand`. Guard duplicate submissions and ignore stale navigation after the user leaves the source. Keep Stop and approval controls usable during capture.
- [ ] **Step 4: Run** `npx vitest run ui/src` and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): add composer hand-off and app commands`.

### Task 9: External session liveness, resume and hand-off in core

**Files:**
- Create: `core/src/sessions/external.ts`, `core/test/externalSessions.test.ts`
- Modify: `shared/types.ts`, `core/src/store.ts`, `core/src/watcher.ts`, `core/src/sessions/repo.ts`, `core/src/sessions/handoffSummary.ts`, `core/src/sessions/manager.ts`, `core/src/sessions/clientMsg.ts`, `core/src/hub.ts`, `ui/src/coreStore.ts`, `ui/src/components/ctlError.ts`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`
- Test: `core/test/watcher.test.ts`, `core/test/store.test.ts`, `core/test/sessionRepo.test.ts`, `core/test/handoffSummary.test.ts`, `core/test/sessionManager.test.ts`, `core/test/hub.test.ts`

**Interfaces:**
- Consumes: Task 1 `WorkspaceRepo` and `normalizeWorkspacePath`/`existingWorkspacePath`, Task 3 `SessionManager.reopen` and `ctlWorkspaceHistory`, Task 6 `HANDOFF_TEXT_CAP`/`capHandoffText`/`readWorkspaceDiffSummary`/`appendHandoffDiff`, Task 7 `startNew` and `handoffDone`, and `DashboardWatcher.targets` / `ClaudeLive` / `TranscriptModel`.
- Produces in `shared/types.ts`:
  ```ts
  export type ExternalLiveness = 'live' | 'uncertain' | 'stopped';
  ```
  Adds optional `liveness?: ExternalLiveness` to `Session`, `'confirm-required'` to `CtlError`, optional `source?: 'controlled' | 'external'`, `targetId?: string` and `liveness?: ExternalLiveness` to `WorkspaceHistoryEntry`, and these `ClientMsg` variants (request-id-free in `CtlRequest`):
  ```ts
  | { type: 'ctlExternalResume'; requestId: number; targetId: string; confirm?: boolean }
  | { type: 'ctlExternalHandoff'; requestId: number; targetId: string; provider: Provider }
  ```
- Produces in `core/src/sessions/external.ts`:
  ```ts
  export const EXTERNAL_FRESH_MS = 120_000;
  export const PROCESS_CHECK_TIMEOUT_MS = 2_000;
  export interface ExternalSessionSnapshot {
    targetId: string; provider: Provider; nativeId: string; cwd: string | null;
    title: string; firstUserText: string | null; mtime: number;
    liveness: ExternalLiveness; lines: readonly ConvLine[]; diffs: readonly FileDiff[];
  }
  export function classifyExternalLiveness(input: {
    provider: Provider; now: number; mtime?: number; livePid?: boolean;
    finished?: 'done' | 'err' | null; openToolCall?: boolean; foreignProcess?: boolean;
  }): ExternalLiveness;
  export function hasForeignSessionProcess(
    nativeId: string,
    opts?: { excludePids?: ReadonlySet<number>; timeoutMs?: number; listProcesses?: () => Promise<{ pid: number; cmd: string }[] | null> },
  ): Promise<boolean | null>;
  ```
- Produces `buildExternalHandoffFallback(lines: readonly ConvLine[], diffs: readonly FileDiff[]): string` in `core/src/sessions/handoffSummary.ts`, `findByNativeId(provider: Provider, nativeId: string): SessionRecord | null` and `SessionRuntimeData.external?: true` in `core/src/sessions/repo.ts`, and on `SessionManager`:
  ```ts
  resumeExternal(targetId: string, confirm?: boolean): Promise<CreateResult>;
  handoffExternal(targetId: string, provider: Provider): CtlError | null;
  ```
  `SessionManagerOptions` gains optional `externalLookup?: (targetId: string) => ExternalSessionSnapshot | null`, `externalList?: () => ExternalSessionSnapshot[]`, and `checkForeignProcess?: (nativeId: string) => Promise<boolean | null>`.

- [ ] **Step 1: Failing tests.** `liveness classifies Claude PID/freshness and marks idle Codex and agy uncertain` (`expect(classifyExternalLiveness({ provider: 'claude', now, mtime: old, livePid: true })).toBe('live')`, `expect(classifyExternalLiveness({ provider: 'claude', now, mtime: old, livePid: false })).toBe('stopped')`, `expect(classifyExternalLiveness({ provider: 'codex', now, mtime: old, finished: 'done', openToolCall: false })).toBe('uncertain')`, `expect(classifyExternalLiveness({ provider: 'agy', now, mtime: now - 10_000 })).toBe('live')`). `resumeExternal refuses live, requires confirmation when uncertain and resumes lazily once confirmed` (`expect(liveRes).toEqual({ ok: false, error: 'busy' })`, `expect(unconfirmed).toEqual({ ok: false, error: 'confirm-required' })`, `expect(confirmed.ok).toBe(true)`, then first `send` after a fresh `SessionManager.load()` passes `{ resume: true, sessionId: externalNativeId }`). `resumeExternal deduplicates existing controlled rows and workspace history excludes already-controlled external sessions` (`expect(second.sessionId).toBe(first.sessionId)`, `expect(history.filter(h => h.targetId === targetId)).toHaveLength(0)`). `handoffExternal builds capped reader summary plus git diff without live capture` (`expect(reply.ok).toBe(true)`, `expect(done.targetSessionId).toEqual(expect.any(String))`, `expect(target.sent[0]).toContain('reader prompt')`, `expect(target.sent[0]).toContain('Workspace diff:')`, `expect(target.sent[0].length).toBeLessThanOrEqual(HANDOFF_TEXT_CAP)`).
- [ ] **Step 2: Run** `npx vitest run core/test/externalSessions.test.ts core/test/handoffSummary.test.ts core/test/sessionManager.test.ts core/test/hub.test.ts`. Expected: FAIL on liveness classification, external resume and external hand-off.
- [ ] **Step 3: Implement.** Compute `ExternalLiveness` per provider from local evidence:
  - **Claude:** `~/.claude/sessions/<pid>.json` with `livePid(pid)` -> `'live'`; no live PID and transcript `mtime` within `EXTERNAL_FRESH_MS` (2 min) -> `'uncertain'`; no live PID and `mtime >= EXTERNAL_FRESH_MS` -> `'stopped'`.
  - **Codex / agy:** no PID/lock file exists; transcript/DB-or-WAL `mtime < EXTERNAL_FRESH_MS`, or open tool call within `sessionIdleMs` (10 min) -> `'live'`; otherwise -> `'uncertain'` (never silently `'stopped'`).
  - Propagate `liveness` on `Session` in `DashboardWatcher` and recompute on `Store.tick(now)`. Expose only top-level external reader sessions (`!t.parent && !link?.isSubagent`) through `DashboardWatcher.externalSnapshot(targetId)` and `externalSnapshots()`.
  - In `resumeExternal`: re-check live PID / mtime and run `hasForeignSessionProcess(nativeId)` via no-shell `execFile` (`PROCESS_CHECK_TIMEOUT_MS = 2_000`; Windows fixed PowerShell `Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`, POSIX `ps -eo pid=,args=`, zero user input interpolated, matched in Node for `nativeId.length >= 8` excluding `process.pid` and managed child PIDs). Any foreign process upgrades liveness to `'live'` (`busy`); a listing failure falls back to the file signal. Reject `'live'` with `busy` and `'uncertain'` without `confirm: true` with `confirm-required`. Validate `existingWorkspacePath(cwd)` (`invalid-cwd`), adapter (`cli-not-found`, `detail: provider`), and UUID format for Claude (`unsupported`). If `repo.findByNativeId(provider, nativeId)` finds an open row, return its id; if ended, reactivate its workspace and reopen it via Task 3. Otherwise upsert the workspace, persist the controlled record with `nativeId`, `permissionMode: 'ask'`, `model: null`, `effort: null`, `runtime.external = true`, seed up to the last `CHAT_PAGE` (200) `user`/`ai` lines from the reader transcript (each capped via `capped()`), and publish `workspaceChanged()` then `ctl` (`status: 'idle'`, `live: false`). Update `conversationStarted(rt)` to return `true` when `rt.rec.runtime?.external` is set so Codex/agy never clear `nativeId` after a restart.
  - In `handoffExternal`: validate the top-level external target, `existingWorkspacePath(cwd)`, target adapter (`cli-not-found`, `detail: provider`) and `ask` support (`unsupported`) synchronously without requiring the external session to be stopped; reject duplicate in-flight external hand-off for the same `targetId` with `busy`. Reply `ok: true`, then asynchronously build `buildExternalHandoffFallback(snapshot.lines, snapshot.diffs)` (same 12-message / 40-file / `HANDOFF_TEXT_CAP` rules as Task 6), append `readDiff(cwd)` via `appendHandoffDiff`, upsert workspace, start the target via `startNew` with `handoffSourceSessionId: targetId`, publish workspace + `ctl`, and broadcast `handoffDone`.
  - Extend `ctlWorkspaceHistory` to merge non-controlled external snapshots matching the workspace's normalized path key, deduplicated against all `controlled_sessions` rows by `(provider, nativeId)`, using the same substring search and newest-first order. Register `ctl.error.confirm-required` in `ctlError.ts`, `en.ts` and `tr.ts`.
- [ ] **Step 4: Run** `npx vitest run core/test ui/src/coreStore.test.ts` and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): resume and hand off external read-only sessions`.

### Task 10: External session UI actions, confirmation and deduplication

**Files:**
- Modify: `ui/src/App.tsx`, `ui/src/components/Sidebar.tsx`, `ui/src/components/SessionGrid.tsx`, `ui/src/components/Terminal.tsx`, `ui/src/components/WorkspaceHistory.tsx`, `ui/src/styles.css`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`
- Test: `ui/src/App.test.tsx`, `ui/src/components/SessionGrid.test.tsx`, `ui/src/components/WorkspaceHistory.test.tsx`

**Interfaces:**
- Consumes: Task 9 `ctlExternalResume`, `ctlExternalHandoff`, `Session.liveness`, extended `WorkspaceHistoryEntry`, `ProviderInfo[]`, and `onHandoffDone`.
- Updates `controlledLinks(controlled)` in `SessionGrid.tsx` to index only open controlled sessions (`item.endedAt === null && item.nativeId !== ''`).
- Extends `TerminalProps` with optional `externalActions?: { liveness: ExternalLiveness; canResume: boolean; providers: ProviderInfo[]; busy: boolean; onResume: () => void; onHandoff: (provider: Provider) => void }`.
- Extends `WorkspaceHistoryProps` with optional `providers?: ProviderInfo[]`.

- [ ] **Step 1: Failing tests.** `resumed external session is hidden from read-only sidebar and grid` (`expect(sidebar.queryByText('demo')).toBeNull()`, `expect(grid.queryByText('demo')).toBeNull()` once a matching open controlled session exists, while `SessionGrid.test.tsx` keeps its direct controlled badge test green). `uncertain external session requires confirmation before ctlExternalResume confirm:true` (`expect(request).not.toHaveBeenCalled()` before clicking confirm, then `expect(request).toHaveBeenCalledWith({ type: 'ctlExternalResume', targetId, confirm: true })`, and `'live'` keeps Resume disabled). `external hand-off in reader view and history issues ctlExternalHandoff and selects target on handoffDone` (`expect(request).toHaveBeenCalledWith({ type: 'ctlExternalHandoff', targetId, provider: 'codex' })`, then `handoffDone` selects `targetSessionId`).
- [ ] **Step 2: Run** `npx vitest run ui/src/App.test.tsx ui/src/components/SessionGrid.test.tsx ui/src/components/WorkspaceHistory.test.tsx`. Expected: FAIL on deduplication, confirmation prompt and external actions.
- [ ] **Step 3: Implement.** Filter open controlled sessions (`links.has(entry.session.id)`) out of the active reader list passed to `Sidebar` and `SessionGrid` in `App.tsx` so resumed or app-created sessions never appear twice, while preserving `SessionGrid`'s own `controlled` prop badge/redirect for direct callers. Keep `Sidebar` showing only active external sessions; inactive external sessions for a workspace surface in `WorkspaceHistory` with a translated External badge.
  - Add "Resume in app" and "Hand off to <provider>" controls to `SessionHeader` (for non-virtual external sessions), `Terminal` header (for external main sessions only, never subagents), and external rows in `WorkspaceHistory`. Disable Resume when `liveness === 'live'`, the provider is unavailable, `cwd` is empty, or Claude's native id is not a UUID, with a localized reason. When `liveness === 'uncertain'` or core replies `confirm-required`, show a localized confirmation dialog warning that the session may still be open elsewhere before sending `confirm: true`. On resume success, clear `selectedId`, close `Terminal`/`WorkspaceHistory`, and select the new controlled session tab and its workspace. Allow external hand-off even when `liveness === 'live'`, disabling providers that are unavailable or lack `ask`; navigate to `targetSessionId` on `handoffDone` and display `handoffDone.error` via `replyErrorText`. Add all English and Turkish i18n keys.
- [ ] **Step 4: Run** `npx vitest run ui/src` and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): resume, hand off and deduplicate external sessions`.

### Task 11: Automatic self hand-off on native resume failure

**Files:**
- Modify: `shared/types.ts`, `core/src/providers/types.ts`, `core/src/providers/claude/adapter.ts`, `core/src/providers/codex/adapter.ts`, `core/src/providers/agy/adapter.ts`, `core/src/sessions/repo.ts`, `core/src/sessions/manager.ts`, `ui/src/App.tsx`, `ui/src/components/ChatItems.tsx`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`
- Test: `core/test/claudeAdapter.test.ts`, `core/test/codexAdapter.test.ts`, `core/test/agyAdapter.test.ts`, `core/test/sessionManager.test.ts`, `core/test/hub.test.ts`, `ui/src/components/ChatItems.test.tsx`, `ui/src/App.test.tsx`

**Interfaces:**
- Consumes: Task 6 `buildHandoffFallback`, `readWorkspaceDiffSummary`, `appendHandoffDiff`, Task 7 `startNew` and `handoffDone`, and Task 8 `onHandoffDone`.
- Extends `AdapterEvent` (`core/src/providers/types.ts`) `notice` variant with optional `cause?: 'resume' | 'startup'`.
- Extends `ChatItem` (`shared/types.ts`) `notice` `code` union with `'selfHandoff'`.
- Extends `SessionRuntimeData` (`core/src/sessions/repo.ts`) with optional `selfHandoff?: true` (persisted in `runtime_json`).

- [ ] **Step 1: Failing tests.** `Claude adapter emits resumeFailed only on resume-specific error` (`expect(notice).toEqual({ type: 'notice', code: 'resumeFailed', cause: 'resume', detail: expect.stringContaining('No conversation found') })` for missing session, and no `resumeFailed` on ENOENT or generic crash). `Codex and agy tag genuine resume RPC failures and exclude startup set_mode or transport errors` (`expect(codexNotice.cause).toBe('resume')`, `expect(agySetModeNotice.cause).toBe('startup')`). `resume-specific failure triggers same-provider self hand-off once, links and ends old session, and emits selfHandoff notice` (`expect(old.endedAt).not.toBeNull()`, `expect(replacement).toMatchObject({ provider: old.provider, workspaceId: old.workspaceId, handoffSourceSessionId: old.id })`, `expect(replacementSent[0]).toContain(oldPrompt)`, `expect(replacementItems).toContainEqual(expect.objectContaining({ kind: 'notice', code: 'selfHandoff' }))`, `expect(done).toMatchObject({ sourceSessionId: old.id, targetSessionId: replacement.id, error: null })`). `self hand-off does not loop across restarts and does not fire on cli-not-found, invalid-cwd or startup failure` (`expect(starts).toHaveLength(1)` when the replacement fails resume again after `load()`, and `expect(old.endedAt).toBeNull()` when replacement `startNew` fails or `cause === 'startup'`). `ChatItems renders localized selfHandoff notice and App switches tab on handoffDone` (`expect(screen.getByText(/Could not resume/)).toBeTruthy()` in EN and TR).
- [ ] **Step 2: Run** `npx vitest run core/test/claudeAdapter.test.ts core/test/codexAdapter.test.ts core/test/agyAdapter.test.ts core/test/sessionManager.test.ts core/test/hub.test.ts ui/src/components/ChatItems.test.tsx ui/src/App.test.tsx`. Expected: FAIL on adapter tagging, self hand-off trigger, loop guard and notice rendering.
- [ ] **Step 3: Implement.** Define resume-specific errors strictly per adapter (only when `opts.resume === true`):
  - **Claude:** before `system/init` or any successful `turn.end`, non-zero numeric exit with `stderrTail` matching `/no conversation found|conversation.*not found|session.*not found|invalid session|cannot resume|failed to resume/i`, or an `is_error: true` `result` / `initialize` error matching that pattern emits `{ type: 'notice', code: 'resumeFailed', cause: 'resume', detail }` before exit.
  - **Codex:** `thread/resume` rejecting with `RpcError` or `ZodError` while `writable()` is true emits `{ type: 'notice', code: 'resumeFailed', cause: 'resume', detail }`; transport close, timeout, or pre-resume `initialize`/`model/list` errors do not emit `resumeFailed`.
  - **agy:** `!canResume && !canLoad`, `session/resume` + `session/load` `RpcError`, or malformed/mismatched resume result emits `cause: 'resume'`; keep `initial set_mode failed` emitting `code: 'resumeFailed'` with `cause: 'startup'` so existing adapter tests stay intact and never trigger self hand-off.
  - In `SessionManager`: track `rt.resuming` (true only during a `resume: true` start before `init`) and `rt.selfHandoffInFlight`. On `notice` with `code === 'resumeFailed' && e.cause !== 'startup' && rt.resuming && !rt.selfHandoffInFlight && !rt.rec.runtime?.selfHandoff && rt.status !== 'ended' && !this.closed`: detach the failed process, capture any unsent outbox prompts before `dropOutbox`, snapshot `buildHandoffFallback(repo.handoffItems(oldId))` (appending any dropped outbox text so the triggering message is kept), verify `existingWorkspacePath(rt.rec.cwd)` and `this.adapter(rt.rec.provider)`, then asynchronously read `readDiff(rt.rec.cwd)` and re-check `!this.closed && rt.status !== 'ended'`. Start a new controlled session on the same provider in the same workspace preserving `model`, `effort`, `permissionMode` and `title`, with `handoffSourceSessionId: oldId`, persisted `runtime.selfHandoff = true`, and `appendHandoffDiff(fallback, diffSummary)` as first message. Only after `startNew` succeeds: append one `{ kind: 'notice', code: 'selfHandoff' }` to the replacement chat, mark the old session ended and publish it, publish the replacement `ctl`, and broadcast `handoffDone`. If `startNew` or prechecks fail, keep the old session open in `error` state. Never self-hand-off a session whose `runtime.selfHandoff` is true (persisted across restarts and reopen) without user action.
  - In UI: render `chat.notice.selfHandoff` in `ChatItems.tsx` with English and Turkish entries, and handle `onHandoffDone` in `App.tsx` so viewing `sourceSessionId` switches cleanly to `targetSessionId`.
- [ ] **Step 4: Run** `npx vitest run core/test ui/src` and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): auto self hand-off when native resume fails`.

### Task 12: Fake CLI end-to-end coverage

**Files:**
- Modify: `e2e/control-multi.spec.ts`
- Create: `e2e/fixtures/claude-handoff.ndjson`

**Interfaces:**
- Consumes: `AD_E2E_CLAUDE_COMMAND`, `AD_E2E_CODEX_COMMAND`, `AD_E2E_AGY_COMMAND` as JSON argv arrays, `makeEmptyHome(): Promise<string>`, `makeUserData(): Promise<string>`, and the existing fake stdin reports. Claude uses `core/test/helpers/fakeClaude.mjs --fixture <path> --report <path>`, and Codex/agy use the existing `reportStdin` wrapper for `core/test/helpers/fakeJsonRpc.mjs`.
- Produces `launch(work: Setup, replay?: { provider: Provider; fixture: string }, claudeFixture?: string): Promise<{ app: ElectronApplication; page: Page; report: string; claudeReport: string }>` in `e2e/control-multi.spec.ts`, extending it to enable both fakes in one isolated profile.

- [ ] **Step 1: Write the specs.** `workspace tabs keep approvals visible and restore selection` (`await expect(otherWorkspaceTab).toHaveAccessibleName(/1 pending approval/)`, `await expect(restoredTab).toHaveAttribute('aria-selected', 'true')` after app relaunch). `history reopens the same controlled session lazily` (`expect(await readReport(report)).toEqual([])` before sending, then expect `thread/resume` for the original id and one copy of every old message). `Claude hands off to Codex without closing the source` (`expect(targetTurn.params).toMatchObject({ input: [{ type: 'text', text: expectedSummary, text_elements: [] }] })`, `await expect(openSessionTabs).toHaveCount(2)`). `external reader session resumes in app with confirmation when uncertain and disappears from read-only list` (seed an external stopped Claude session and an uncertain Codex rollout; assert direct resume for Claude with `--resume`, confirmation dialog for Codex with `thread/resume`, and neither remains in `Sidebar`'s read-only list). `external session hands off to another provider with git diff summary` (seed a temporary git repo with a modified file and an untracked file plus an external transcript; assert Codex `turn/start` includes the reader summary, modified file stat and untracked file name). `failed native resume self-hands-off once and does not loop` (relaunch Codex with `resume-unknown.ndjson` and a new-thread fallback; assert old tab ends, replacement tab shows the self-handoff notice and fallback summary in `turn/start`, and a second resume failure after relaunch leaves the replacement in `error` without creating a third tab).
- [ ] **Step 2: Check each spec can fail.** Temporarily break one assertion per spec (e.g. expect a wrong summary text), run `npm run e2e -- e2e/control-multi.spec.ts --grep 'workspace tabs|history reopens|hands off|external|self-hands-off'`, expect FAIL, then restore. Unit tests in Tasks 1-11 carry the TDD; this task only adds end-to-end coverage. Electron does not start inside the Codex sandbox, so the manager runs Playwright.
- [ ] **Step 3: Implement the test wiring.** Reuse the existing Codex approval, `resume-unknown` and resume fixtures, the Codex start fixture for the target, and a synthetic Claude initialize → ordinary turn → summary turn recording. Use separate report paths by provider and launch, temporary folders (including one initialized with `git` for the diff case), and the same userData across relaunches. Assert the preset Folder and cross-workspace pending badge in the tab case. Verify the source receives the fixed summary request and the target's first `turn/start` contains the exact summary, uses `on-request`, and starts in the source cwd. Assert separate source and target tabs by accessible roles, confirmation modal text, reader deduplication, and self-handoff non-looping. Drive every flow through the UI and inspect the reports with `expect.poll` where output is asynchronous.
- [ ] **Step 4: Run** `npm run e2e -- e2e/control-multi.spec.ts` and `npm run e2e`. Expected: PASS for the new flows and the existing suites.
- [ ] **Step 5: Commit** `test(e2e): cover workspaces, history, external sessions and hand-off`.

## Deferred

- `/role` composer command (§9a.13; roles arrive in phase 5).

## Done when

- [ ] `npx vitest run`, `npx tsc -b`, `npm run build` and `npm run e2e` pass.
- [ ] Manual Windows smoke with a disposable app profile and scratch folders (at least one initialized as a git repo). Add and rename a workspace, open two controlled tabs, verify an approval badge from another workspace, relaunch and check the saved selection, then end, search for and resume a controlled session. Resume an external read-only session (including the confirmation prompt for an uncertain Codex/agy session) and verify it disappears from the read-only list. Hand off between two installed providers and from an external read-only session in a git repo, verifying the target's first message (including git diff summary) and open tabs. Verify automatic self hand-off on a resume failure emits one notice without looping, and switch to Turkish to check all new controls and notices. Use provider defaults for hand-off and record results in `BACKLOGLOG.md`.
