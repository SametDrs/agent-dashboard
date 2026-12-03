# agent-dashboard v2 — Phase 5 (MCP server + roles + spawn approval) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let controlled parent sessions delegate to global roles through per-session MCP tools. Let users edit roles, approve launches and control children that retain their parent and workspace across restarts.

**Architecture:** `CoreHub` owns a loopback MCP listener and publishes role and child state over the existing typed MessagePort. `SessionManager` owns child startup, spawn approvals, turns and shutdown. `app.db` stores roles and durable agent ids. The existing controlled-session records carry the parent and workspace links.

**Tech Stack:** Electron, TypeScript, React 18, SQLite via `core/src/util/sqlite.ts`, zod, Vitest and Playwright. Add `@modelcontextprotocol/sdk` as an exactly pinned runtime dependency in the root manifest and lockfile. The repo has one `package.json`.

**Spec:** `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md` (§2 goals 5, 10–12, 14; §4, §6.1–6.5, §6.10, §6.12, §7, §8 phase 5, §9, §9a.1–3, 5–7, 10–14, §10).

## Global Constraints

- `core` never imports `electron`, `app/` or `ui/`. Keep `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, typed IPC and local renderer content. Start provider processes without a shell. They inherit Job Object ownership and the existing process-tree cleanup.
- Provider requests come from the CLIs. The only new app-owned listener is the §6.5/§7 Streamable HTTP endpoint bound to `127.0.0.1`. Core serves incoming CLI connections and makes no outbound provider requests. Renderer traffic stays on MessagePort.
- Keep CLI global configs and the statusline bridge untouched. Never open or print `.env`, credential files, keys or tokens. Use disposable app profiles, scratch folders and synthetic or redacted fixtures. Keep personal paths and secret-bearing argv, env, config and wire bodies out of diagnostics.
- New UI strings use `useT` and both English and Turkish dictionaries. Core sends codes and structured data. Role instructions, tasks and the bundled orchestration text are provider input.
- TDD. Run the failing test before implementation. Make one commit per finished task on `v2`, then push `v2`. No AI attribution.
- Every **Files** list includes `BACKLOG.md`, `BACKLOGLOG.md` and `CONST.md` in the same implementation commit. Update the next task and blockers, append date, task, commit, writer/reviewer and test result, and record fixed facts. Update `CLAUDE.md` when the project map changes.

## Review Focus

1. **A CLI accepts the configuration without connecting.** Task 1 `records an authenticated tool call on new and resumed sessions` requires server-side evidence. Task 4 `injects only on verified parent paths` pins adapter behavior.
2. **A browser or a sibling parent can use a session's endpoint.** Task 2 `rejects foreign host, origin, credential and MCP session id` and Task 7 `foreign ids are indistinguishable from missing ids` cover both boundaries.
3. **A role appears runnable with a closed provider or ineffective restriction.** Tasks 3–4 pin `closed providers remain editable but disappear from active roles` and `unsupported tool constraints block role launch`.
4. **A spawn waits for completion, launches before approval or leaks capacity.** Task 6 `returns the reservation id before approval and start` and `the sixth reservation asks even in never mode` cover the decision and slot accounting. Task 7 `wait times out without stopping the child` covers waiting.
5. **Restart or self hand-off loses ownership or repeats a task.** Task 5 `restores child ownership lazily and preserves the agent id on self hand-off` and `ending a parent settles every direct child` cover persistence and cancellation.
6. **A missing tab or renderer reload hides a pending spawn.** Task 8 `global badge finds a spawn approval after reconnect` covers the card and cross-workspace navigation.
7. **Worktree review applies a stale patch or deletes unmerged work.** Task 9 `rejects stale previews and preserves both folders on conflict` and `retries cleanup without reapplying a merged patch` cover the disposition.

---

### Task 1: Probe per-session MCP and instruction delivery on the real CLIs

**Files:**
- Create: `core/scripts/probe-session-mcp.ts`, `core/test/sessionMcpProbe.test.ts`, `docs/superpowers/research/2026-12-03-v2-session-mcp-probe.md`
- Modify: `package.json`, `package-lock.json` for the exactly pinned MCP SDK used by the probe and production server.
- Create: synthetic startup/resume recordings in `core/test/fixtures/claude-stream/`, `core/test/fixtures/codex-app-server/` and `core/test/fixtures/agy-acp/`

**Interfaces:**
- Consumes the NDJSON and JSON-RPC patterns in `core/scripts/probe-claude-stream.ts`, `probe-codex-app-server.ts` and `probe-agy-acp.ts`, native binary resolution in `core/src/providers/resolveBinary.ts` and the pinned Codex and ACP types.
- Produces a provider/version matrix with separate new and resume outcomes, endpoint/auth shape, capability signal and instruction delivery.
- The local probe tool `probe_echo({ value: 'phase5-probe' })` returns `{ value: 'phase5-probe' }`. Evidence records the attempt label and whether the current authenticated client called the tool.

- [ ] **Step 1: Failing tests.**
  - `records an authenticated tool call on new and resumed sessions` requires a fresh lease and a call in each tested path.
  - `redacts probe configuration and caps charged turns` feeds a synthetic credential and a hanging fake, asserts the credential is absent from output and checks the prompt counter.
- [ ] **Step 2: Run** `npx vitest run core/test/sessionMcpProbe.test.ts`. Expected: FAIL before the harness exists.
- [ ] **Step 3: Implement and run the probe.** Use the SDK to expose the harmless probe tool on ephemeral loopback. Check help, flags and protocol handshakes first. Cap each provider at one initial and one resumed model turn, with per-launch deadlines and process cleanup. Require an authenticated tool invocation for a verified path.
  - **Claude:** use `--mcp-config` with an app-owned temporary config and HTTP header in the existing stream-json launch. Check whether `--strict-mcp-config` is required and its effect on other servers. Check `--append-system-prompt`, `--resume` and capability evidence in the first turn.
  - **Codex:** try `-c mcp_servers.<name>.url=…` and `-c mcp_servers.<name>.bearer_token_env_var=…` on `codex app-server`, with the secret in the child environment. Confirm argument placement, quoting, `thread/start`, `thread/resume` and the pinned `developerInstructions` field.
  - **agy:** inspect `initialize` and pass the authenticated HTTP entry in `session/new.mcpServers`. Probe `session/resume` or `session/load` with the same field. Verify header forwarding and tool invocation. Check for a supported instruction hook and whether `--conversation` offers a per-session MCP route.
  - Record observed versions, command and RPC shapes, native instruction hooks and any restriction evidence in the research note and `CONST.md`. Probe results override the proposed transport mappings. Quota and auth failures are inconclusive.
  - An unsupported or unverified injection path gets no Dashboard MCP tools and a localized reason. Keep the session usable for chat and manual delegation. The affected provider can still run a child role if its role policy is supported.
- [ ] **Step 4: Run** the harness tests and `npx tsc -b`. Expected: PASS. Record real CLI outcomes and charged-turn counts separately from synthetic coverage.
- [ ] **Step 5: Commit** `docs: probe per-session MCP on Claude, Codex and agy`.

### Task 2: Authenticated loopback MCP transport

**Files:**
- Create: `core/src/mcp/server.ts`, `core/test/mcpServer.test.ts`
- Test: `core/test/boundary.test.ts`

**Interfaces:**
- Consumes the verified HTTP shape and the MCP SDK's server and Streamable HTTP APIs.
- Produces in `core/src/mcp/server.ts`:
  ```ts
  export interface McpLease {
    readonly url: string;
    readonly bearerToken: string;
    revoke(): Promise<void>;
  }
  export interface SessionMcpServer {
    issue(parentId: string, generation: number): McpLease;
    close(): Promise<void>;
  }
  export function startSessionMcpServer(
    register: (server: McpServer, parentId: string, generation: number, signal: AbortSignal) => void,
  ): Promise<SessionMcpServer>;
  ```

- [ ] **Step 1: Failing tests.**
  - `rejects foreign host, origin, credential and MCP session id` checks valid initialization and tool calls, missing and wrong bearer, wrong Host, browser Origin and a different parent's MCP session id.
  - `revocation aborts pending calls and port closes with active streams` checks abort, rejected reuse and shutdown.
- [ ] **Step 2: Run** `npx vitest run core/test/mcpServer.test.ts core/test/boundary.test.ts`. Expected: FAIL on leases and listener behavior.
- [ ] **Step 3: Implement.** Use Node HTTP on an OS-assigned port at `127.0.0.1` in core. Direct CLI HTTP follows §6.5 and requires no extra shim process or Node executable in the installed app.
  - Issue a 32-byte random bearer and an opaque route per live parent process. Check exact Host, reject browser Origin headers and require the bearer for every method. Compare equal-length credentials in constant time.
  - Associate each SDK MCP session id with its authenticated lease. Bind the application parent id and generation from the lease. Bound request bodies to 128 KiB, set deadlines that accommodate Task 7's maximum wait, and close streams and sockets on revoke or shutdown.
  - Bind failure is a degraded MCP capability. Keep credentials in core and the CLI's per-launch configuration only. The credential scopes ordinary local access and cannot protect against inspection of the same user's process memory or private files.
- [ ] **Step 4: Run** the same suites, `npx tsc -b` and `npm run build`. Expected: PASS with the SDK available to the core bundle.
- [ ] **Step 5: Commit** `feat(core): add authenticated loopback MCP transport`.

### Task 3: Global role storage, starter roles and provider settings

**Files:**
- Create: `core/src/roles/repo.ts`, `core/src/roles/defaults.ts`, `core/src/roles/schema.ts`, `core/test/roleRepo.test.ts`
- Modify: `core/src/db.ts`, `core/src/settings.ts`, `core/src/hub.ts`, `core/src/store.ts`, `core/src/sessions/clientMsg.ts`, `shared/types.ts`, `ui/src/coreStore.ts`
- Test: `core/test/db.test.ts`, `core/test/settings.test.ts`, `core/test/hub.test.ts`, `ui/src/coreStore.test.ts`

**Interfaces:**
- Consumes `AppDb.raw()`, `parseSettings(value, mode)`, `CoreHub.providerInfos()` and the existing `receiveCtl`/`ctlReply` correlation.
- Produces in `shared/types.ts`:
  ```ts
  export type SpawnApprovalMode = 'always' | 'threshold' | 'never';
  export type WorkingFolderMode = 'shared' | 'worktree';
  export interface RoleInput {
    name: string; provider: Provider; model: string | null; effort: string | null;
    instructions: string; allowedTools: string[] | null; permissionMode: PermissionMode;
    workingFolder: WorkingFolderMode; appearanceId: string | null;
  }
  export interface Role extends RoleInput { id: string }
  export interface RoleView extends Role {
    inactiveReason: 'provider-disabled' | 'cli-not-found' | 'unsupported-role-policy' | null;
  }
  ```
- Adds `RoleRepo.list(): Role[]`, `get(id: string): Role | null`, `save(id: string | null, input: RoleInput): Role` and `remove(id: string): boolean`. `createRoleRepo(db: AppDb): RoleRepo` builds the repo.
- Adds `ctlRoleList`, `ctlRoleSave { id: string | null, role: RoleInput }` and `ctlRoleDelete { id: string }` to `ClientMsg` and `CtlRequest`. Replies use `roleId?` or `roles?: RoleView[]`. Errors include `unknown-role`, `role-name-taken` and `invalid-input`.
- Adds `roles` to snapshots and `{ type: 'roles', roles: RoleView[] }` to `ServerMsg`. Adds `enabledProviders: Record<Provider, boolean>`, `spawnApprovalMode`, `concurrentAgentLimit: number` and `nativeSubagents: boolean` to `ServerSettings`. `ProviderInfo.enabled` is separate from binary availability.

- [ ] **Step 1: Failing tests.**
  - `v4 migration seeds roles once and preserves existing data` checks version 5, six names, unchanged chat/workspaces/settings and no reseed after delete.
  - `closed providers remain editable but disappear from active roles` checks activity after disable, enable and provider refresh.
  - `role commands reject duplicate folded names and unknown update ids` checks error codes and snapshot replacement.
- [ ] **Step 2: Run** `npx vitest run core/test/db.test.ts core/test/roleRepo.test.ts core/test/settings.test.ts core/test/hub.test.ts ui/src/coreStore.test.ts`. Expected: FAIL on migration, role validation and snapshots.
- [ ] **Step 3: Implement.** Add a v5 transaction in `db.ts`. Create `roles(id, name, name_key UNIQUE, provider, model, effort, instructions, allowed_tools_json, permission_mode, working_folder, appearance_id)` and seed once.
  - Validate trimmed ASCII slugs of 1–64 characters (letters, digits, internal hyphens) with a lowercase unique key. Reuse model/effort validation. Cap instructions at 8,000 characters and tool lists at 32 exact names of 1–80 characters. Reject NUL. A null list uses provider defaults.
  - Seed `scout` = Claude `haiku`/low, plan, map files and entry points. `researcher` = agy `gemini-3.8-flash-low`/low, plan, collect evidence and summarize. `coder` = Codex `gpt-6.2-sol`/high, ask, implement a bounded change and run relevant tests.
  - Seed `coder-critical` = Claude `opus`/high, ask, implement and verify critical changes. `reviewer` = Claude `sonnet`/medium, plan, report defects with references. `reviewer-critical` = agy `gemini-4-neon-xhigh`/xhigh, plan, review correctness and regressions independently. Use verified alternatives if a seeded value is unavailable in the supported version.
  - Seed shared folders and null tool lists and appearances. Keep roles global. Per-workspace desk assignment belongs to the Office phases.
  - Default missing legacy settings to all providers enabled, spawn approval `never`, concurrency threshold 5 and native subagents enabled. Validate the threshold as an integer from 1–20. Recompute role activity on settings and provider refresh. Keep disabled roles editable. Gate controlled adapter resolution and launch when the provider is off. Suspend agy usage polling and ignore refresh requests while agy is disabled. Task 5 handles live session suspension.
- [ ] **Step 4: Run** the same suites and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): persist global roles and spawn settings`.

### Task 4: Provider injection, role policies and the orchestration skill

**Files:**
- Create: `core/src/mcp/orchestration.ts`, `core/src/roles/policy.ts`, `core/test/rolePolicy.test.ts`
- Modify: `core/src/providers/types.ts`, `core/src/providers/claude/adapter.ts`, `core/src/providers/codex/adapter.ts`, `core/src/providers/agy/adapter.ts`, `core/src/providers/capabilities.ts`, `core/src/hub.ts`
- Test: `core/test/claudeAdapter.test.ts`, `core/test/codexAdapter.test.ts`, `core/test/agyAdapter.test.ts`, `core/test/hub.test.ts`

**Interfaces:**
- Extends `StartOptions` with `mcp?: { url: string; bearerToken: string }`, `sessionInstructions?: string`, `roleTools?: readonly string[]` and `disableNativeSubagents?: boolean`. Keep `ProviderAdapter.start(opts, onEvent)` unchanged.
- Adds `rolePolicy(role: Role, provider: ProviderInfo)` returning either `{ ok: true; options: Pick<StartOptions, 'permissionMode' | 'roleTools'> }` or `{ ok: false; error: 'unsupported-role-policy' }`. Exports `ORCHESTRATION_INSTRUCTIONS: string`.
- Defines the controlled view's `orchestration` field as `'available' | 'checking' | 'unsupported-cli' | 'local-server-unavailable' | 'child-session'`. Task 7 connects it to leases and capability evidence.

- [ ] **Step 1: Failing tests.**
  - `injects only on verified parent paths` checks Claude argv/config, Codex override location and env, ACP new/resume/load and every empty child start.
  - `unsupported tool constraints block role launch` exercises capabilities for each provider and absence of a launch when a restriction cannot take effect.
  - `bootstrap instructions ride the first normal prompt without a second turn` checks provider input for new/resumed processes, later prompts and exclusion from hand-off capture. Task 5 checks that stored chat contains the original prompt.
- [ ] **Step 2: Run** `npx vitest run core/test/rolePolicy.test.ts core/test/claudeAdapter.test.ts core/test/codexAdapter.test.ts core/test/agyAdapter.test.ts core/test/hub.test.ts`. Expected: FAIL on injection or policy.
- [ ] **Step 3: Implement.** Extend `buildClaudeArgs`, Codex `startSession` and agy `startup` using the verified Task 1 mappings.
  - Generate any Claude config under app-owned data with restricted access, keep the header out of argv and remove the file on process teardown. Clean abandoned app-owned configs on restart. Use `--strict-mcp-config` only if required by the probe and document its effect.
  - Codex uses a process-local override and child env. agy uses the probed shape over its `RpcPeer`, retaining `mcpServers: []` when unequipped. Scrub secrets before adapter errors reach logs, fixtures or chat.
  - Map Claude tool constraints through verified allowed/disallowed tool mechanisms, Codex modes through thread/turn sandbox and approval policy, and agy modes through `--mode` or the verified ACP equivalent. An exact tool allowlist is offered only if enforceable. Mark unsupported roles inactive in the hub and explain the reason in Settings. Preserve explicit bypass confirmation. Apply verified Claude native subagent denials ahead of role allow rules and report limits on other providers.
  - Bundle the skill in `orchestration.ts`. Tell parents to consult `list_roles` for the current work descriptions, use `spawn_agent` for cross-provider delegation and use `get_agent_status`, `wait_agent` and `send_to_agent` with the returned id. Keep the role table out of the text. Tell children to complete their assigned role task themselves. Direct shell launches of other CLIs are outside this workflow.
  - Use verified native instruction hooks first. Otherwise prefix the first real prompt of each attached process with delimited instructions and the original prompt. Add no extra model turn. The manager's `write` integration in Task 5 persists and counts the original prompt. Leave the prefix out of chat and captured hand-off summaries.
- [ ] **Step 4: Run** the same suites and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): equip provider sessions with scoped MCP and role policy`.


### Task 5: Child sessions, ownership and restart

**Files:**
- Create: `core/src/sessions/agentRepo.ts`, `core/test/agentRepo.test.ts`
- Modify: `core/src/db.ts`, `core/src/sessions/repo.ts`, `core/src/sessions/manager.ts`, `core/src/hub.ts`, `shared/types.ts`
- Test: `core/test/db.test.ts`, `core/test/sessionRepo.test.ts`, `core/test/sessionManager.test.ts`, `core/test/hub.test.ts`

**Interfaces:**
- Consumes `SessionRecord.parentId`, `workspaceId`, `SessionManager.startNew`, `write`, `end`, `load`, `resume` and `closeAll`, and Phase 4 automatic self hand-off.
- Produces in `shared/types.ts`:
  ```ts
  export type AgentState = 'pending-approval' | 'starting' | 'running' | 'waiting' | 'idle'
    | 'completed' | 'failed' | 'cancelled' | 'ended';
  export type AgentFailure = 'approval-denied' | 'approval-expired' | 'cancelled' | 'interrupted'
    | 'provider-disabled' | 'cli-not-found' | 'unsupported-role-policy' | 'spawn-failed'
    | 'worktree-unavailable' | 'turn-failed';
  export interface AgentRunView {
    id: string; parentId: string; sessionId: string | null; workspaceId: string;
    roleId: string; role: string; provider: Provider; taskPreview: string;
    state: AgentState; result: string | null; error: AgentFailure | null; updatedAt: number;
  }
  ```
- Adds `parentId: string | null` and `agentId: string | null` to `ControlledSession` and controlled `WorkspaceHistoryEntry` rows. `AgentRepo` exposes `list(): AgentRunView[]` and `getOwned(parentId: string, id: string): AgentRunView | null`. Internal launch takes `startRoleChild(id: string, signal: AbortSignal): Promise<CreateResult>`. The provider uses the current controlled session id and the agent id stays stable.

- [ ] **Step 1: Failing tests.**
  - `restores child ownership lazily and preserves the agent id on self hand-off` checks zero starts on load, the original native id on next send, and the same agent id after replacement.
  - `ending a parent settles every direct child` checks end times, process closure and stale startup events.
  - `child starts inside its parent's workspace without a second workspace row` asserts exact workspace link, `parent_id` and cwd.
  - `disabled provider suspends live sessions and restores them lazily when enabled` checks closure without ending records or replaying old tasks.
- [ ] **Step 2: Run** `npx vitest run core/test/db.test.ts core/test/agentRepo.test.ts core/test/sessionRepo.test.ts core/test/sessionManager.test.ts core/test/hub.test.ts`. Expected: FAIL on ownership, cancellation and migration.
- [ ] **Step 3: Implement.** Add v6 `agent_runs` with id, parent/session/workspace links, frozen role JSON, task, state, result, failure, timestamps and nullable worktree metadata. Index `(parent_id, id)` and `controlled_sessions(parent_id, ended_at)`. Enforce uniqueness of the current session link. Existing parent links and history stay intact.
  - Reuse controlled startup and prompt accounting. Validate the open root and active workspace. Commit child `parent_id`, exact workspace id and run link together. Publish the child before writing its first task. Avoid workspace upsert. Shared children use the workspace path. Separate children use Task 9's worktree cwd with the same workspace id.
  - Snapshot the role at reservation time. Apply it to child start and resume. A renderer permission change must retain enforceable role restrictions. Track start, active turns, completion, Stop, exit and failure from existing generation-gated events. Store the latest completed turn's final assistant text, capped at 4,000 UTF-16 units without splitting a surrogate pair. Clear the result on the next accepted prompt and settle only when that task ends.
  - End a root and its open direct children in one DB transaction, cancel pending work and close attached processes. End on a child affects that child only. App/core shutdown closes processes and clears approvals while leaving established open rows reopenable. On load, settle unstarted reservations and interrupted turns without replay. A child without a usable native conversation settles visibly through the startup failure path.
  - Reuse lazy native resume on the next send or restart (`--resume`, `thread/resume`, `session/resume` then `session/load`). The spec's agy `--conversation` stream-json fallback applies if ACP has no resume/load capability and the available stream path preserves controlled approvals. Start with the supported ACP path in CONST.md and record any unsupported legacy gap. A genuine resume failure uses the existing one-shot same-provider self hand-off.
  - A child may reopen from workspace history only when its root is open and its working folder is usable. Resolve any missing parent as a recovery error. Recover interrupted reservations and provider startup failures without promoting children into root tabs.
  - Preserve the frozen role, worktree cwd, parent and stable agent id when a child self-hands off. When a root self-hands off, move its children and run ownership in the same transaction and revoke the old credential. Cancel the old generation's unresolved approval requests. Manual hand-off creates an independent root.
  - When a provider is disabled, detach its live sessions, cancel pending requests owned by or targeting the provider, and gate further controls that would start a process. Keep records and workspace links for lazy resume after re-enable.
- [ ] **Step 4: Run** the same suites and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): persist and resume controlled child sessions`.

### Task 6: Immediate spawn reservations and approval policy

**Files:**
- Create: `core/src/sessions/spawnPolicy.ts`, `core/test/spawnPolicy.test.ts`
- Modify: `core/src/sessions/manager.ts`, `core/src/sessions/agentRepo.ts`, `core/src/hub.ts`, `core/src/store.ts`, `core/src/sessions/clientMsg.ts`, `shared/types.ts`
- Test: `core/test/sessionManager.test.ts`, `core/test/hub.test.ts`

**Interfaces:**
- Consumes the active-role view, `AgentRepo` and `SessionManager.approve(sessionId, approvalId, answer)`.
- Produces `SpawnCaller = { parentId: string; generation: number } | { parentId: string; source: 'renderer' }` and `requestRoleSpawn(caller: SpawnCaller, role: string, task: string): SpawnAccepted | SpawnRejected`. `SpawnAccepted` is `{ ok: true; id: string; state: 'pending-approval' | 'starting' }`. `SpawnRejected` is `{ ok: false; error: SpawnError }` using `SpawnError` in `shared/types.ts`.
  ```ts
  export type SpawnError = 'invalid-input' | 'unknown-role' | 'provider-disabled' | 'cli-not-found'
    | 'unsupported-role-policy' | 'worktree-unavailable' | 'unknown-session' | 'depth-limit'
    | 'invalid-cwd' | 'ended' | 'busy' | 'spawn-failed';
  ```
- Adds `ctlRoleSpawn { sessionId: string, role: string, task: string, requestId: number }` and optional `agentId` on `ctlReply`. Extends `PendingApproval.kind` with `'spawn'` and `spawn?: { agentId, role, provider, model, effort, taskPreview, reason }`. `reason` contains one or more of `'always' | 'threshold' | 'capacity'`.
- `ServerMsg.snapshot` includes `agentRuns: AgentRunView[]` and `{ type: 'agentRun', agent: AgentRunView }` publishes a changed run.

- [ ] **Step 1: Failing tests.**
  - `returns the reservation id before approval and start` checks gated and ungated paths while child startup is deliberately blocked.
  - `the sixth reservation asks even in never mode` uses two parents and simultaneous requests, then checks slot release after failure.
  - `expires and cancels spawn approval without a CLI write` checks timeout, Stop, exit, a normal parent turn end and late Approve.
  - `threshold matches premium models and xhigh or higher effort` checks aliases, agy suffixes and provider defaults.
- [ ] **Step 2: Run** `npx vitest run core/test/spawnPolicy.test.ts core/test/sessionManager.test.ts core/test/hub.test.ts`. Expected: FAIL on reservation and approval policy.
- [ ] **Step 3: Implement.** Resolve the role slug case-insensitively. Validate the open root, generation for MCP, role, provider and workspace. A separate-folder request returns `worktree-unavailable` until Task 9 wires the allocator. Depth is one. An app-controlled child receives no delegation tools and cannot delegate through the renderer either.
  - Reserve and persist a stable id before asynchronous startup or waiting. Count app-wide pending reservations, starting children and active child turns, including across providers and parents. The configurable threshold defaults to five. Any spawn above it needs one-time approval even in `never` mode. An approval covers only its reservation. Settle each slot once on completion, failure, cancellation or end. Later accepted child turns occupy capacity while active.
  - `always` asks for each spawn. `threshold` asks on an Opus or Gemini Neon model family, or `xhigh`, `max` or `ultra` effort, including a model id's effort suffix. When a provider-default model or effort cannot be classified, ask in threshold mode. `never` is the default in §2.12. Spawn approval is independent of provider tool permissions.
  - Keep the decision in core for up to 120 seconds. `spawn_agent` returns the id immediately in both states. The parent's separate `wait_agent` tool call can wait while the user decides. A parent turn may complete normally while the card remains pending.
  - Use the existing parent chat approval collection and global badge. Accept only `allow` or `deny` and settle once inside core. Do not call `ProviderSession.respond` for this card. Cancel on Stop, process loss/replacement, End, provider disable or shutdown. Before launch recheck the parent, provider and frozen policy. Denial, expiry and cancellation settle visibly with no child process.
- [ ] **Step 4: Run** the same suites and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): gate child startup with scoped spawn approvals`.

### Task 7: MCP tool schemas, scoped dispatch and hub lifecycle

**Files:**
- Create: `core/src/mcp/tools.ts`, `core/test/mcpTools.test.ts`
- Modify: `core/src/mcp/server.ts`, `core/src/hub.ts`, `core/src/sessions/manager.ts`, `core/src/sessions/agentRepo.ts`, `core/src/store.ts`, `shared/types.ts`
- Test: `core/test/mcpServer.test.ts`, `core/test/hub.test.ts`, `core/test/sessionManager.test.ts`

**Interfaces:**
- Consumes leases, active roles and Task 5–6 run handling. All tool inputs and outputs are strict zod objects. `RoleName` is the Task 3 slug. `AgentId` is a UUID. `TaskText` and `MessageText` are nonblank strings up to 16,000 UTF-16 units with no NUL. `timeout` is a whole number of milliseconds from 0 to 20,000, default 15,000.
- `spawn_agent({ role: RoleName, task: TaskText }) → { id: AgentId, state: 'pending-approval' | 'starting' }`.
- `list_roles({}) → { roles: { name: RoleName, provider: Provider, model: string | null, effort: string | null, description: string, workingFolder: WorkingFolderMode }[] }`. Description is the first nonblank line of the saved instructions capped at 240 UTF-16 units, or empty. Sort by name.
- `send_to_agent({ id: AgentId, message: MessageText }) → { id: AgentId, accepted: true }`.
- `get_agent_status({ id: AgentId }) → AgentStatusResult`.
- `wait_agent({ id: AgentId, timeout?: number }) → { agent: AgentStatusResult, timedOut: boolean }`.
  ```ts
  export interface AgentStatusResult {
    id: string; state: AgentState; result: string | null; error: AgentFailure | null;
  }
  export type AgentToolError = SpawnError | 'unknown-agent' | 'agent-not-ready' | 'cancelled' | 'internal';
  ```
- Success supplies `structuredContent` and matching JSON text for text-only clients. Tool errors use `isError: true` and JSON text `{ error: AgentToolError }`. Registered tools map argument validation to `invalid-input`. Malformed protocol envelopes and unknown methods keep the SDK's protocol errors. Return no raw DB, HTTP or CLI errors.
- Every tool can return `invalid-input`, `ended` for a retired caller, or `internal` for an unexpected handler failure. Spawn adds the rest of `SpawnError`. Status, wait and send return `unknown-agent` for unknown or foreign ids. Wait adds `busy` and `cancelled`. Send adds `agent-not-ready`, `busy`, `provider-disabled`, `cli-not-found`, `invalid-cwd`, `worktree-unavailable` and `spawn-failed`. Asynchronous child failure appears in `AgentStatusResult.error`.

- [ ] **Step 1: Failing tests.**
  - `foreign ids are indistinguishable from missing ids` checks all three id-bearing tools from two valid leases and verifies no side effect.
  - `wait times out without stopping the child` advances timers, checks `timedOut: true` and obtains the later result.
  - `completion and caller cancellation remove waiters` checks completion races, disconnect and timer/listener cleanup.
  - `lease follows the parent process generation only` covers new start, resume, child start, replacement and shutdown.
- [ ] **Step 2: Run** `npx vitest run core/test/mcpTools.test.ts core/test/mcpServer.test.ts core/test/hub.test.ts core/test/sessionManager.test.ts`. Expected: FAIL before registration and lifecycle binding.
- [ ] **Step 3: Implement.** Bind all five tools to an authenticated open root and its current process generation. Resolve each id through `getOwned`. Exclude inactive roles from `list_roles`. Verify no provider or code path registers these tools for controlled children.
  - `send_to_agent` returns `agent-not-ready` before startup, `busy` during an active child turn or approval, and `ended` for a cancelled or ended run. Established idle/completed children and recoverable failed children use the existing controlled send/resume path. Recheck provider and cwd and map rejected sends to the documented codes.
  - `wait_agent` settles on completed, failed, cancelled or ended, or immediately for a restored idle child with no active task. Subscribe, then recheck state to avoid a missed completion. A timeout returns current status. Cancellation removes only the wait. Allow one wait per parent/child pair. A parallel wait gets `busy`.
  - Start the listener from `CoreHub.initialize`. Issue leases at the manager's common new/resume startup point only on verified paths. Allow transport initialization during startup and reject run operations until the parent is committed. Revoke on exit, detach, replacement, disable or End and abort the listener before waiting for shutdown in `dispose`.
  - Publish `checking` while capability is unconfirmed and `available` on the verified signal. Keep the coded fallback on bind failure, unsupported or failed injection. A provider without an early capability signal uses the confirmed capability matrix until the first actual discovery outcome. Keep credentials and URLs out of renderer messages, SQLite and chat.
- [ ] **Step 4: Run** the same suites, `npx vitest run core/test` and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): expose scoped agent tools over MCP`.

### Task 8: Role editing, composer command, approval card and child tree

**Files:**
- Create: `ui/src/components/RoleSettings.tsx`, `ui/src/components/RoleLauncher.tsx`, `ui/src/components/ChildAgentTree.tsx`, `ui/src/components/ChildAgentTree.test.tsx`
- Modify: `ui/src/App.tsx`, `ui/src/coreStore.ts`, `ui/src/components/Settings.tsx`, `ui/src/components/ChatView.tsx`, `ui/src/components/Composer.tsx`, `ui/src/components/ApprovalCard.tsx`, `ui/src/components/WorkspaceBar.tsx`, `ui/src/components/WorkspaceHistory.tsx`, `ui/src/components/LimitCards.tsx`, `ui/src/components/ctlError.ts`, `ui/src/styles.css`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`
- Test: `ui/src/App.test.tsx`, `ui/src/coreStore.test.ts`, `ui/src/components/Settings.test.tsx`, `ui/src/components/Composer.test.tsx`, `ui/src/components/ApprovalCard.test.tsx`

**Interfaces:**
- Consumes `RoleView[]`, `AgentRunView[]`, `ControlledSession.parentId` and `orchestration`, `ctlRole*`, `ctlApprove`, the existing `AppBody` workspace selection and `PendingBadge`.
- Adds `onRole?: (name?: string) => void` to `ComposerProps` and `ChatViewProps` and `{ type: 'role'; name?: string }` to `ComposerCommand`. Adds `agentRuns` to `DashState` and replaces role and run collections on a fresh snapshot.

- [ ] **Step 1: Failing tests.**
  - `global badge finds a spawn approval after reconnect` checks another workspace, renderer reload and one-shot Approve/Deny.
  - `role command is local and preserves provider commands` checks the picker, preselection, localized usage and `ctlSend` for `/compact`.
  - `child selection stays under the parent tab and native children remain read-only` tests controlled child chat, native transcript navigation and reopen.
  - `Settings shows disabled and unsupported roles without offering them for spawn` checks both languages and persisted editor values.
- [ ] **Step 2: Run** `npx vitest run ui/src/App.test.tsx ui/src/coreStore.test.ts ui/src/components/Settings.test.tsx ui/src/components/Composer.test.tsx ui/src/components/ApprovalCard.test.tsx ui/src/components/ChildAgentTree.test.tsx`. Expected: FAIL on rendering and routing.
- [ ] **Step 3: Implement.** Add role create/edit/delete with provider/model/effort, instructions, permissions, tools, appearance and working-folder fields. Show coded inactive reasons and use the existing explicit bypass confirmation. Add provider switches, native-subagent setting, approval mode and concurrent threshold. Filter closed providers from launchers, tabs, reader lists and limits while preserving history data.
  - §9a.13 names `/role` without specifying behavior. Assume a single-line, case-insensitive `/role` opens a role-and-task picker for the selected parent, and `/role <name>` preselects an active role. Invalid app syntax stays local. The picker calls `ctlRoleSpawn` and leaves focus on the parent until the user selects a child. Offer the same action in the composer menu, including when MCP is unavailable. Preserve drafts on failure and existing slash routing.
  - Build the tree from persisted parent ids and run views. Root tabs stay stable. Show role, provider, task and pending/start/completion/error status. Open a controlled child's `ChatView` with its own chat, controls and reader diff via its native id. Provide a route back to the parent. Filter duplicate reader entries through `controlledLinks`. Keep native children under their owner when known, with read-only transcript navigation.
  - Count root and child approvals on workspace and global badges. Keep the existing title count, sound and oldest-approval navigation. Show spawn card role, provider, model, effort, task preview and reason. Reuse Approve and Deny with no session-scope choice. Show a localized MCP availability reason in the parent chat. Use run updates for completion and error in the tree.
- [ ] **Step 4: Run** `npx vitest run ui/src` and `npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): manage roles, child agents and spawn approvals`.

### Task 9: Separate worktrees and explicit change review

**Files:**
- Create: `core/src/workspaces/agentWorktree.ts`, `core/test/agentWorktree.test.ts`, `ui/src/components/WorktreeReview.tsx`
- Modify: `core/src/sessions/agentRepo.ts`, `core/src/sessions/manager.ts`, `core/src/hub.ts`, `core/src/sessions/clientMsg.ts`, `shared/types.ts`, `ui/src/App.tsx`, `ui/src/coreStore.ts`, `ui/src/components/ChildAgentTree.tsx`, `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`
- Test: `core/test/sessionManager.test.ts`, `core/test/hub.test.ts`, `ui/src/App.test.tsx`

**Interfaces:**
- Consumes `existingWorkspacePath`, the bounded no-shell approach in `handoffSummary.ts`, `AgentRunView` and `FileDiff`. Stores worktree path, original Git root, base commit and disposition in core-owned run metadata.
- Produces `WorktreePreview = { revision: string; files: FileDiff[]; unassigned: string[]; truncated: boolean }`. Renderer-only `ctlAgentWorktreePreview { agentId }` and `ctlAgentWorktreeResolve { agentId, revision, action: 'merge' | 'discard' }` use request ids and reply with `preview?` or `conflictPaths?`. Errors include `worktree-unavailable`, `worktree-stale` and `worktree-conflict`.

- [ ] **Step 1: Failing tests.**
  - `isolated child edits leave the parent unchanged and share its workspace id` checks distinct cwd, tracked and untracked changes and attribution.
  - `rejects stale previews and preserves both folders on conflict` checks conflict paths and no partial apply.
  - `retries cleanup without reapplying a merged patch` simulates failure and restart between disposition and cleanup.
  - `non-git and unborn workspaces reject a separate role before provider launch` checks the error code and zero starts.
- [ ] **Step 2: Run** `npx vitest run core/test/agentWorktree.test.ts core/test/sessionManager.test.ts core/test/hub.test.ts ui/src/App.test.tsx`. Expected: FAIL on allocation, preview and disposition.
- [ ] **Step 3: Implement.** Verify a local Git repo with a valid HEAD. Allocate a unique detached worktree under app data at that base commit. Keep the parent's relative repo subfolder as the child cwd if present. Use argument arrays, bounded processes and an isolated Git environment with hooks disabled and external diff/text conversion off. Validate the generated path is under the app's worktree root before cleanup. Keep an edited worktree recoverable after any interrupted startup.
  - Offer review when the child finishes a turn or ends. Compute a bounded patch from the base including commits, tracked changes and non-ignored additions. Use a private index so preview preserves the user's index. Attribute edits with the same successful tool/results and reader diff evidence as Phase 4. Show changes without confirmed edit events, including shell changes, as unassigned. Block merge if the preview is incomplete.
  - Serialize review resolution per worktree, freeze new sends and wait for an attached child process to close before final validation. A change since the preview invalidates its revision. Merge dry-runs the whole patch against the original checkout. On failure show affected conflict paths and keep both folders. Apply without partial/reject mode or an automatic commit in the parent.
  - Persist disposition before cleanup. If interrupted during apply, detect an already-applied patch or require a fresh review before retry. Make Discard explicit. Keep unresolved worktrees through End and shutdown. After resolution end the child and use validated `git worktree remove`. Retain chat history with a non-resumable reason.
- [ ] **Step 4: Run** the same suites and `npx tsc -b`. Expected: PASS including the temporary Git repo cases.
- [ ] **Step 5: Commit** `feat(core): isolate role worktrees and review changes before merge`.

### Task 10: Fake CLI end-to-end coverage

**Files:**
- Modify: `e2e/control-multi.spec.ts`, `core/test/helpers/fakeClaude.mjs`, `core/test/helpers/fakeJsonRpc.mjs`
- Create: `e2e/fixtures/claude-mcp.ndjson`, `e2e/fixtures/codex-mcp.ndjson`, `e2e/fixtures/agy-mcp.ndjson`, `core/test/helpers/fakeMcpClient.mjs`

**Interfaces:**
- Consumes `makeEmptyHome()`, `makeUserData()`, `AD_E2E_CLAUDE_COMMAND`, `AD_E2E_CODEX_COMMAND`, `AD_E2E_AGY_COMMAND` argv arrays, `reportStdin` and the Task 1 matrix.
- Extend the existing launch helper to equip multiple fakes in an isolated profile. Opt-in fixture actions read the injected config and call the real local SDK server. Report only call names, selected result fields and counts, with no secrets, endpoint URLs or raw configuration.

- [ ] **Step 1: Write failing specs.**
  - `fake parent delegates to a cross-provider child through MCP` parameterizes verified injection shapes and checks `list_roles`, an immediate id, correct role and cwd, one first prompt, status, wait result, follow-up and visible tree row.
  - `pending spawn survives renderer reload and denies without launching` checks the badge and both approval decisions.
  - `relaunch retains parent and child ownership and resumes lazily` checks no replay, the native resume id and zero Dashboard MCP config for the child.
  - `unsupported injection shows why and manual role launch still works` checks the fallback without a global config.
- [ ] **Step 2: Run** `npm run e2e -- e2e/control-multi.spec.ts --grep 'delegates|pending spawn|child ownership|unsupported injection'` before wiring the fake actions. Expected: FAIL because the fake cannot make the tool call or the fixture's expected event never appears.
- [ ] **Step 3: Implement test wiring.** Reuse playback and redacted reports. Give each launch a separate report path and reuse only its app profile for relaunch. Drive requests and approvals through the UI and poll for asynchronous tool or chat results.
  - Simulate unsupported injection separately even if all three real providers pass. Assert End/quit drains processes and run existing no-orphan coverage.
- [ ] **Step 4: Run** `npm run e2e -- e2e/control-multi.spec.ts` and `npm run e2e`. Expected: PASS.
- [ ] **Step 5: Commit** `test(e2e): cover MCP role delegation and child lifecycle`.

## Deferred

- Office character placement and per-workspace desks (§6.8, §9a.12) use the persisted role and workspace links in phases 7–8. Windows notifications and tray behavior (§9a.10) stay in phase 9.

## Done when

- [ ] `npx vitest run`, `npx tsc -b`, `npm run build` and `npm run e2e` pass.
- [ ] Run the phase-end real-CLI spawn smoke on Windows with Claude, Codex and agy as parents in a disposable profile and scratch workspace. For each provider verify actual tool discovery, a spawn request with approval, one child turn and the returned result. Cap the initial smoke at one parent turn and one child turn per provider, with one extra parent/child exchange for resume verification. Across the smoke verify one native resume after relaunch and one cross-provider hand-off. Record CLI versions, turn counts and outcomes in `BACKLOGLOG.md`. Record unsupported or quota-blocked providers as gaps with the fallback outcome.

## Open questions

1. Should `/role` pick a role and start a child in the current workspace as assumed here, or apply a role to the current session? §9a.13 names the command without specifying its effect.
2. Which injection and instruction paths do the installed CLIs support, especially agy ACP resume/load? Task 1 settles this from observed calls. Until then the provider-specific fallback applies.
