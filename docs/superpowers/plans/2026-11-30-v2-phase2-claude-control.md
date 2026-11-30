# agent-dashboard v2 — Phase 2 (Claude control) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From the app, start a Claude Code session in a folder, chat with streamed replies, answer tool approvals, stop a running turn, switch model / effort / permission mode, and have the session continue as a controlled session after an app restart.

**Architecture:** A provider-neutral `ProviderAdapter` interface lives in `core/src/providers/`. Its first implementation drives `claude -p` over NDJSON stream-json, with `--permission-prompts host` so tool approvals come to the app as control requests. A `SessionManager` in `core/src/sessions/` owns the live adapters, an append-only chat timeline and the pending approvals. It persists sessions and finished timeline items in `app.db` and talks to the renderer through new `ServerMsg`/`ClientMsg` variants on the existing `CoreHub`. The read-only readers stay as they are. A controlled session is passed `--session-id <uuid>`, so the reader sees the same `claude:<uuid>` session and still supplies tokens, context %, diffs and the CLI's own subagents for it.

**Tech Stack:** As in phase 1, plus `zod` 4.6.7 (exact) for protocol and client-message validation. No other new runtime dependency.

**Spec:** `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md`. Covers:
- §8 phase 2
- §2 goals 1, 2, 14 (Claude only)
- §4 anti-goals: lost approval, orphan processes, unnoticed quota use, terminal-like latency
- §6.3, §6.10, §7
- §9a.2, §9a.3 (Claude resume), §9a.7, §9a.11, §9a.13 (text only), §10 (first risk)

Later phases get their own plans.

## Global Constraints

**Git and workflow**
- Branch `v2`. Commit after every task and push `v2` to `origin`. No AI attribution lines.
- Execution order: Tasks 1–8 in order.
- After every task, in the same commit:
  - update `BACKLOG.md` and append to `BACKLOGLOG.md`
  - add new invariants to `CONST.md`: protocol facts, version pins, the permission-mode mapping
  - keep the `CLAUDE.md` map accurate (new folders `core/src/providers/`, `core/src/sessions/`)
- Routing (agent-orchestration, Claude + agy only, never Codex):
  - Tasks 3 and 5 are async state machines: `coder-critical`, with a Neon high diff review.
  - The other tasks go to `coder` or Neon/Hydrogen per the skill's table.
  - Phase-end branch review: `reviewer-critical` + Neon high, then fix the findings.

**Process and protocol**
- `core/` must not import `electron`, `app/` or `ui/` (the boundary test stays green).
- Spawn the CLI without a shell. Pass `cwd` as a spawn option, never as an interpolated string.
- Child env = `process.env` minus `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` and `ELECTRON_RUN_AS_NODE`. The first two make `claude` refuse to start when the app was launched from inside a Claude Code session.
- Children inherit the core's Job Object. No extra kill logic beyond `close()`.
- Never write CLI global config. Everything goes per session through flags.
- No `--mcp-config` in this phase (phase 5).
- The app makes no provider network calls itself.
- Every stdout line from the CLI goes through a zod schema.
  - An unknown `type`/`subtype` or a failed parse is not an error. It becomes `{ kind: 'unknown', raw }`. Log it once per distinct `type`, then drop it.
  - A line that is not JSON is logged and dropped.
- "Full auto" (`bypassPermissions`) is never a default. The UI only sends it after a red confirmation dialog (§9a.11).
- "Allow for this session" applies to the current session only (§9a.2). It never writes settings files.

**Data**
- Chat timeline items are append-only and persisted.
- Streaming deltas are not persisted. They are coalesced to at most one `chatDelta` message per session every 50 ms.
- Persisted `text` fields are capped at 16 000 characters, with a `truncated: true` flag.
- No user-visible literals outside `ui/src/i18n/{en,tr}.ts`. The Turkish-letter scanner test stays green.
- Test fixtures are recorded from a real CLI and then redacted. They contain no email, account or organization name, home path, real session id or user prompt from Samet's work.
- Test runner `npx vitest run <path>`, typecheck `npx tsc -p tsconfig.json --noEmit`, e2e `npm run e2e`.

## Review Focus

1. **`claude` missing or wrong path.** "New session" gets the error reply `claude-not-found`. The UI shows it with a link to Settings. Core keeps serving. → test in Task 3 (resolver) and Task 5 (manager reply).
2. **CLI dies or misbehaves mid-turn.** Cases: exit code ≠ 0, stderr noise, non-JSON stdout, a half line before exit.
   - The session status becomes `error` and a `notice` item carries the last 2 KB of stderr.
   - Pending approvals become `cancelled` items.
   - "Restart" resumes with `--resume`.
   - → tests in Task 3 (adapter) and Task 5 (manager).
3. **Renderer reload while an approval is pending or a reply is streaming.** The new snapshot carries the pending approval. `chatSubscribe` returns the persisted items, and the approval can still be answered. → hub test in Task 5, e2e in Task 8.
4. **Double-click Allow, or an answer to a stale approval id.** Stale means already answered, or the process restarted. Exactly one `control_response` is written; the second answer is ignored. → test in Task 3.
5. **Non-ASCII and multibyte data.** Cases: a cwd with spaces and Turkish letters, Turkish/emoji text, a UTF-8 character split across two stdout chunks. The text arrives intact and the cwd works without a shell. → tests in Task 2 (splitter) and Task 3 (spawn args).

---

### Task 1: Probe the Claude stream-json protocol and record fixtures

**Files:**
- Create:
  - `core/scripts/probe-claude-stream.ts`
  - `core/scripts/redact-fixture.ts`
  - `core/test/fixtures/claude-stream/*.ndjson`
  - `docs/superpowers/research/2026-11-30-claude-stream-probe.md`
- Modify: `CONST.md`

**Interfaces:**
- Produces redacted fixtures. Every later task's tests read them.
  - `new-session.ndjson`: init + initialize + one text reply
  - `approval-allow.ndjson`: Write tool, allowed
  - `approval-deny.ndjson`: Bash tool, denied
  - `allow-session.ndjson`: allowed with session scope, then the same tool again without a prompt
  - `interrupt.ndjson`
  - `set-model.ndjson`
  - `resume.ndjson`
  - `ask-question.ndjson`: an AskUserQuestion prompt
  - `plan-exit.ndjson`: an ExitPlanMode prompt in `plan` mode
- Each line is prefixed with its direction: `{"dir":"in"|"out","msg":{...}}`.

- [ ] **Step 1: Write the probe.**
  - Run it with `npx tsx core/scripts/probe-claude-stream.ts <outDir>`.
  - Spawn `claude.exe` (resolve it on PATH) in a fresh temp dir. Use the child env rule from Global Constraints.
  - Args: `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompts host --permission-mode <mode> --model haiku --effort low --session-id <uuid>`.
  - Write NDJSON to stdin and log both directions. The scenarios are the fixture list above. Use trivial prompts only, for example "create hello.txt containing hi", "run: echo hi".
  - Send these control requests and record each reply:
    - `{"type":"control_request","request_id":"…","request":{"subtype":"initialize"}}`
    - `interrupt`
    - `set_model`
    - `set_permission_mode`
  - Also try a control request that sets the effort, and record whether it works.
  - Samet pre-approved this use of his Claude quota (2026-11-30). Keep total turns ≤ 15.
- [ ] **Step 2: Answer these questions in the research doc**, with the exact JSON shapes:
  1. Which `--permission-mode` value is the standard "ask" mode. `claude --help` lists `acceptEdits, auto, bypassPermissions, manual, dontAsk, plan`; `manual` is expected.
  2. The exact `can_use_tool` request fields. Expected: `tool_name`, `input`, `tool_use_id`, `permission_suggestions`.
  3. The allow and deny response bodies. Expected: `{behavior:'allow', updatedInput, updatedPermissions?}` and `{behavior:'deny', message}`.
  4. How a session-scoped allow is expressed. Expected: `updatedPermissions` from `permission_suggestions`, with destination `session`.
  5. The `initialize` response, including whether it lists models (`models[]` with value/displayName).
  6. Whether effort can change mid-session.
  7. What `interrupt` produces. Expected: a `result` with an error subtype.
  8. Whether `--resume` replays history on stdout. Expected: no.
  9. The `session_id` in `system/init` when resuming.
  10. Whether `rate_limit_event` (or similar) carries usable utilization numbers.
  11. The AskUserQuestion and ExitPlanMode request/response shapes.
- [ ] **Step 3: Write `redact-fixture.ts`** and run it over the raw logs. It replaces:

  | Value | Placeholder |
  |---|---|
  | email addresses | `user@example.com` |
  | account, organization and display names in `initialize`/`init` | `"Example"` |
  | the home dir and the temp dir | `C:/Users/user` and `C:/work/demo` |
  | each distinct UUID | `00000000-0000-4000-8000-00000000000N` |
  | cost/usage numbers | kept |

  Then `grep -iE "samet|@gmail|Users\\\\[a-z]+" core/test/fixtures/claude-stream` must return nothing.
- [ ] **Step 4: Update `CONST.md`**, section "Contracts and gotchas", with:
  - the Claude CLI version probed (`claude --version`, 2.1.332 at plan time)
  - the ask-mode name
  - the effort-change mechanism
  - the resume facts

  A probe answer that contradicts this plan wins. Note the deviation in `BACKLOGLOG.md`, and the later tasks follow the fixture.
- [ ] **Step 5: Commit** `docs: claude stream-json probe and redacted fixtures`.

### Task 2: Claude protocol schemas and NDJSON reader

**Files:**
- Create: `core/src/providers/ndjson.ts`, `core/src/providers/claude/protocol.ts`
- Test: `core/test/ndjson.test.ts`, `core/test/claudeProtocol.test.ts`
- Modify: `package.json` (add `"zod": "4.6.7"` to dependencies), `CONST.md` (zod row)

**Interfaces:**
- Produces: `createLineReader(onLine: (line: string) => void): { push(chunk: Buffer): void; end(): void }`. It decodes with `StringDecoder('utf8')`, splits on `\n`, strips a trailing `\r` and skips empty lines. `end()` flushes a final unterminated line.
- Produces: `parseClaudeOut(line: string): ClaudeOut`. The union is:
  - `system/init`: `{ session_id, model, permissionMode, cwd, tools }`
  - `assistant`: `{ message: { id, content: Block[] }, parent_tool_use_id }`
  - `user`: tool results
  - `stream_event`: text deltas, `{ event }`
  - `result`: `{ subtype, is_error, duration_ms, total_cost_usd?, usage?, session_id }`
  - `control_request` from the CLI (`can_use_tool`)
  - `control_response`: `{ response: { subtype: 'success'|'error', request_id, response?, error? } }`
  - `{ kind: 'unknown'; raw: unknown }`

  `Block` is `text` | `thinking` | `tool_use {id,name,input}` | `tool_result {tool_use_id, content, is_error?}`. Unknown blocks are ignored.
- Produces: `encodeUserMessage(text: string): string` and `encodeControlRequest(requestId: string, request: object): string`. Both build stdin lines terminated with `\n`.
- Produces: `encodeControlResponse(requestId: string, body: object): string`.

- [ ] **Step 1: Failing tests.**
  - `ndjson.test.ts`:
    - `splits a UTF-8 char across chunks` (push `Buffer.from('{"t":"ş')` minus its last byte, then the rest + `"}\n`, and get one line `{"t":"ş"}`)
    - `CRLF and empty lines`
    - `end flushes the last line`
  - `claudeProtocol.test.ts` parses every `out` line of every fixture and asserts:
    - no line from a known `type` becomes `unknown`
    - `parseClaudeOut('{"type":"brand_new"}').kind === 'unknown'`
    - `parseClaudeOut('not json')` throws `SyntaxError`
    - the encoders round-trip (`JSON.parse(encodeUserMessage('hi'))` matches the `in` user lines of `new-session.ndjson`)
- [ ] **Step 2: Run** `npx vitest run core/test/ndjson.test.ts core/test/claudeProtocol.test.ts`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement.**
  - Use zod schemas with `.passthrough()` on objects, so new fields never fail a parse.
  - Discriminate on `type`, then on `subtype` where it applies.
- [ ] **Step 4: Run the tests and `tsc`.** Expected: PASS, clean.
- [ ] **Step 5: Commit** `feat(core): claude stream-json schemas and NDJSON reader`.

### Task 3: `ProviderAdapter` interface and Claude adapter

**Files:**
- Create:
  - `core/src/providers/types.ts`
  - `core/src/providers/claude/adapter.ts`
  - `core/src/providers/resolveBinary.ts`
  - `core/test/helpers/fakeClaude.mjs`
- Test: `core/test/claudeAdapter.test.ts`, `core/test/resolveBinary.test.ts`

**Interfaces:**
- Produces (`types.ts`):
  ```ts
  export type PermissionMode = 'ask' | 'acceptEdits' | 'plan' | 'bypass';
  export interface StartOptions {
    cwd: string; model: string | null; effort: string | null; permissionMode: PermissionMode;
    sessionId: string;          // native id to create (--session-id) or resume (--resume)
    resume: boolean;
  }
  export interface ApprovalAsk {
    id: string;                 // the CLI's control request_id
    tool: string; toolUseId: string | null;
    kind: 'tool' | 'plan' | 'question';
    input: unknown; canAllowSession: boolean;
  }
  export type ApprovalAnswer =
    | { decision: 'allow' | 'allowSession' | 'deny'; message?: string }
    | { decision: 'answer'; answers: Record<string, string> };   // AskUserQuestion
  export type AdapterEvent =
    | { type: 'init'; nativeId: string; model: string | null; models: { value: string; label: string }[] }
    | { type: 'delta'; text: string }
    | { type: 'assistant'; text: string }
    | { type: 'tool.call'; toolUseId: string; name: string; input: unknown }
    | { type: 'tool.result'; toolUseId: string; ok: boolean; text: string }
    | { type: 'approval.request'; ask: ApprovalAsk }
    | { type: 'turn.end'; ok: boolean; interrupted: boolean; durationMs: number | null; costUsd: number | null }
    | { type: 'exit'; code: number | null; stderrTail: string };
  export interface ProviderSession {
    send(text: string): void;
    respond(approvalId: string, answer: ApprovalAnswer): boolean;  // false = unknown or already answered
    interrupt(): Promise<void>;
    setModel(model: string): Promise<void>;
    setPermissionMode(mode: PermissionMode): Promise<void>;
    close(): Promise<void>;     // end stdin, kill after 3 s; resolves after 'exit'
  }
  export interface ProviderAdapter {
    readonly provider: Provider;
    readonly efforts: readonly string[];   // Claude: ['low','medium','high','xhigh','max']
    start(opts: StartOptions, onEvent: (e: AdapterEvent) => void): ProviderSession;
  }
  ```
- Produces: `createClaudeAdapter(cmd: { command: string; prefixArgs: string[] }): ProviderAdapter`.
- Produces: `resolveClaudeBinary(settingPath: string, env: NodeJS.ProcessEnv): string | null`.
  - A non-empty `settingPath` must exist.
  - Otherwise the first `claude.exe` on `PATH`. On non-Windows, the first `claude`.
  - `.cmd` shims are not supported in this phase; return null.
- Consumes: Task 2 parsers and encoders.

- [ ] **Step 1: Write `fakeClaude.mjs`.** It is a Node script:
  - It reads `--fixture <path>` and its own argv.
  - It replays the fixture's `out` lines.
  - Before each `out` group it waits until the matching `in` line has arrived on stdin. Matching means same `type`/`subtype`; for a `control_response` the `request_id` must also match.
  - It echoes its argv and cwd as the first stdout line, `{"type":"fake_argv","argv":[...],"cwd":"..."}`, so tests can assert flags.
  - Flags:
    - `--exit-after <n>` dies with code 3 after n lines and writes `boom` to stderr
    - `--garbage` interleaves non-JSON lines
- [ ] **Step 2: Failing tests** in `claudeAdapter.test.ts`. The adapter is built with `{ command: process.execPath, prefixArgs: [fakeClaude, '--fixture', f] }`.
  - `start args`: a new session gets `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompts host --session-id <id>`. A resumed one gets `--resume <id>` instead of `--session-id`. `--model`/`--effort` are present only when set. Permission mode mapping: `ask→<Task 1 ask mode>`, `acceptEdits→acceptEdits`, `plan→plan`, `bypass→bypassPermissions`.
  - `cwd with spaces and Turkish letters` (temp dir `ç ş ğ dir`): the fake reports that cwd.
  - `child env drops CLAUDECODE`.
  - `emits init, deltas, assistant, turn.end for new-session.ndjson`.
  - `approval round-trip`:
    - `approval.request` → `respond(id,{decision:'allow'})` writes exactly one `control_response` with `behavior:'allow'` and the original input as `updatedInput`.
    - A second `respond` with the same id returns `false` and writes nothing.
  - `deny writes behavior deny with message`.
  - `allowSession sends the session-scoped permission update` (shape from Task 1).
  - `AskUserQuestion answer`: `decision:'answer'` produces the shape from `ask-question.ndjson`.
  - `interrupt resolves on the control response and turn.end has interrupted: true`.
  - `exit mid-turn`: `--exit-after 3` gives `exit` with code 3 and `stderrTail` containing `boom`.
  - `garbage lines are skipped`.
  - `close() ends stdin and kills after 3 s` (use fake timers or a fake that ignores EOF).
- [ ] **Step 3: Failing tests** in `resolveBinary.test.ts`, using a temp PATH with dummy files:
  - picks `claude.exe`
  - ignores `claude.cmd`
  - an explicit setting path that does not exist → null
- [ ] **Step 4: Run** `npx vitest run core/test/claudeAdapter.test.ts core/test/resolveBinary.test.ts`. Expected: FAIL.
- [ ] **Step 5: Implement.**
  - Outgoing `control_request` ids are `ad-<counter>`. Each control call returns a promise settled by the matching `control_response`, or rejected after 10 s or on exit.
  - Pending CLI approvals are kept in a `Map<request_id, ApprovalAsk>`; an entry is deleted when answered.
  - `kind` is `'question'` for `AskUserQuestion`, `'plan'` for `ExitPlanMode`, `'tool'` otherwise.
  - `canAllowSession` is true when `permission_suggestions` is non-empty.
  - The stderr ring buffer is 2 KB.
- [ ] **Step 6: Run the tests and `tsc`.** Expected: PASS. Commit `feat(core): provider adapter interface and claude adapter`.

### Task 4: Controlled-session store in `app.db`

**Files:**
- Modify: `core/src/db.ts` (migration index 1)
- Create: `core/src/sessions/repo.ts`
- Test: `core/test/sessionRepo.test.ts`

**Interfaces:**
- Migration 1 (DDL):
  ```sql
  CREATE TABLE controlled_sessions (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, native_id TEXT NOT NULL, cwd TEXT NOT NULL,
    model TEXT, effort TEXT, permission_mode TEXT NOT NULL, parent_id TEXT, title TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ended_at INTEGER);
  CREATE TABLE chat_items (
    session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL, json TEXT NOT NULL,
    PRIMARY KEY (session_id, seq));
  ```
  `parent_id` is unused until phase 5.
- `AppDb` gains `raw(): DatabaseSync`, used only by repos in `core/src`.
- Produces `SessionRepo`:
  ```ts
  createSessionRepo(db: AppDb): {
    insert(rec: SessionRecord): void;
    update(id: string, patch: Partial<Omit<SessionRecord, 'id' | 'provider' | 'createdAt'>>): void;
    open(): SessionRecord[];                              // ended_at IS NULL, oldest first
    appendItem(sessionId: string, item: ChatItem): void;  // item.seq = previous max + 1, assigned by the caller
    lastSeq(sessionId: string): number;                   // -1 when none
    page(sessionId: string, beforeSeq: number | null, limit: number): { items: ChatItem[]; hasMore: boolean };
  }
  ```
  `SessionRecord` mirrors the table in camelCase and lives in `repo.ts`. `ChatItem` is added to `shared/types.ts` in this task; Task 5 adds the rest of the protocol types.
- `ChatItem` (in `shared/types.ts`), each with `seq: number; ts: number`:
  - `{ kind: 'user'; text }`
  - `{ kind: 'assistant'; text; truncated?: true }`
  - `{ kind: 'tool'; toolUseId; name; summary }`
  - `{ kind: 'toolResult'; toolUseId; ok; text; truncated?: true }`
  - `{ kind: 'approval'; approvalId; tool; summary; decision: 'allow' | 'allowSession' | 'deny' | 'answer' | 'cancelled' }`
  - `{ kind: 'turn'; ok; interrupted; durationMs: number | null; costUsd: number | null }`
  - `{ kind: 'notice'; code: 'exited' | 'resumed' | 'forked' | 'spawnFailed'; detail?: string }`

- [ ] **Step 1: Failing tests.**
  - `migrates a phase-1 db (user_version 1) without losing settings`
  - `insert/open/update/ended sessions are excluded from open()`
  - `page returns newest-first windows in ascending order with hasMore`
  - `non-ASCII text round-trips`
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.** Use prepared statements. `page` selects `seq < beforeSeq ORDER BY seq DESC LIMIT limit+1`, then reverses.
- [ ] **Step 4: Run the tests and `tsc`.** Expected: PASS. Commit `feat(core): controlled session and chat item storage`.

### Task 5: `SessionManager` and hub protocol

**Files:**
- Create: `core/src/sessions/manager.ts`, `core/src/sessions/clientMsg.ts` (zod schemas for the new client messages)
- Modify:
  - `shared/types.ts`
  - `core/src/hub.ts`
  - `core/src/settings.ts`
  - `core/src/main.ts` (accepts `--claude-command=<json array>`, used only by e2e)
  - `app/main/coreProcess.ts` (passes `--claude-command` only when `testHooks()` and `AD_E2E_CLAUDE_COMMAND` is set)
- Test: `core/test/sessionManager.test.ts`, `core/test/hub.test.ts` (extend)

**Interfaces:**
- `shared/types.ts` additions:
  ```ts
  export type CtlStatus = 'starting' | 'idle' | 'running' | 'waiting' | 'error' | 'ended';
  export interface PendingApproval { id: string; sessionId: string; tool: string; kind: 'tool'|'plan'|'question';
    summary: string; detail: string /* JSON or unified diff, ≤ 16 000 chars */; canAllowSession: boolean; createdAt: number }
  export interface ControlledSession { id: string; provider: Provider; nativeId: string; cwd: string; title: string;
    model: string | null; effort: string | null; permissionMode: PermissionMode; status: CtlStatus; live: boolean;
    models: { value: string; label: string }[]; efforts: string[]; pending: PendingApproval[];
    costUsd: number | null; createdAt: number; endedAt: number | null }
  export type CtlError = 'claude-not-found' | 'invalid-cwd' | 'unknown-session' | 'ended' | 'spawn-failed' | 'busy';
  ```
  Move `PermissionMode` here. `providers/types.ts` re-exports it.
  - `ServerSettings` gains `claudePath: string` (default `''`).
  - The snapshot gains `controlled: ControlledSession[]`.
  - New `ServerMsg` variants:
    - `{ type: 'ctl'; session: ControlledSession }`
    - `{ type: 'chat'; sessionId: string; items: ChatItem[]; reset: boolean; older: boolean; hasMore: boolean; requestId?: number }`
    - `{ type: 'chatDelta'; sessionId: string; text: string }`: the accumulated partial text of the current assistant message; empty string clears it
    - `{ type: 'ctlReply'; requestId: number; ok: boolean; sessionId?: string; error?: CtlError; detail?: string }`
  - New `ClientMsg` variants:
    - `{ type: 'ctlCreate'; requestId: number; provider: 'claude'; cwd: string; model: string | null; effort: string | null; permissionMode: PermissionMode }`
    - `{ type: 'ctlSend'; sessionId: string; text: string }`
    - `{ type: 'ctlApprove'; sessionId: string; approvalId: string; answer: ApprovalAnswer }`
    - `{ type: 'ctlInterrupt' | 'ctlEnd' | 'ctlRestart'; sessionId: string }`
    - `{ type: 'ctlSet'; sessionId: string; model?: string; effort?: string; permissionMode?: PermissionMode }`
    - `{ type: 'chatSubscribe' | 'chatUnsubscribe'; sessionId: string }`
    - `{ type: 'chatOlder'; sessionId: string; beforeSeq: number; requestId?: number }`

  `ApprovalAnswer` moves to `shared/types.ts` too.
- `SessionManager`:
  ```ts
  new SessionManager({ repo, adapters: { claude: ProviderAdapter | null }, now: () => number,
    publish: (s: ControlledSession) => void, chat: (sessionId: string, items: ChatItem[]) => void,
    delta: (sessionId: string, text: string) => void })
  load(): void                     // open records → status 'idle', live false (lazy resume)
  list(): ControlledSession[]
  create(msg): Promise<{ ok: true; sessionId: string } | { ok: false; error: CtlError; detail?: string }>
  send / approve / interrupt / set / end / restart (sessionId, …): CtlError | null
  page(sessionId, beforeSeq | null): { items; hasMore }
  closeAll(): Promise<void>        // close every live adapter; does not mark records ended
  ```
- Behavior that is pinned:
  - **create**
    - Validates that `cwd` is an existing directory (`invalid-cwd`).
    - Resolves the binary (`claude-not-found`).
    - Inserts the record with a new `crypto.randomUUID()` as both `id` and `nativeId`.
    - Starts the adapter with `resume: false`. Status is `starting`, then `idle` on `init`.
    - Title = the first 60 characters of the first user message, else the cwd basename.
  - **Lazy resume**
    - A non-live session (after `load()`, after `exit`, or `restart`) starts the adapter with `resume: true` on `send`, `restart` or `set(model)`.
    - It appends `notice 'resumed'` first.
    - If `init.nativeId` differs from the record, update `native_id` and append `notice 'forked'`. This happens when `--resume` copied a session that was running elsewhere.
  - **Status**: `running` after `send`; `waiting` while `pending` is non-empty; `idle` on `turn.end`; `error` on `exit` during `running`/`waiting` or with code ≠ 0; `ended` after `end`.
  - **exit**
    - Every pending approval → `approval` item `cancelled`; `pending` cleared.
    - `notice 'exited'` with detail = code + stderr tail.
    - `live = false`.
  - **effort** change: if the probe found a control request, use it. Otherwise, while idle, close and lazily resume with the new `--effort`. While `running`/`waiting`, reject with `busy`.
  - **`set(model)`** uses `setModel`. **`set(permissionMode)`** uses `setPermissionMode`. On a non-live session both only update the record.
  - **Approval `summary`**: Bash → `input.command`; Edit/Write/MultiEdit → `input.file_path`; otherwise the tool name.
  - **Approval `detail`**: Edit/MultiEdit → unified text built with `lineDiff` from `core/src/readers/claude.ts`; Write → the first 200 lines of `content`; ExitPlanMode → `input.plan`; AskUserQuestion → the questions JSON; else pretty JSON.
  - Deltas are coalesced per session with a 50 ms timer. `chatDelta ''` is sent when the `assistant` item is appended.
- Hub changes:
  - `receive` validates the new messages with `clientMsg.ts`; invalid ones are ignored.
  - Chat subscriptions use the same cursor/page pattern as `conv`, with page size 200.
  - `dispose()` awaits `manager.closeAll()` before `db.close()`.
  - The Claude adapter is built from the `--claude-command` option if given, else from `resolveClaudeBinary(settings.claudePath)` at `create`/resume time.
  - `parseSettings` accepts `claudePath` (string ≤ 1024 chars).

- [ ] **Step 1: Failing tests** in `sessionManager.test.ts` (fake adapter in the test, no process):
  - `create persists and publishes starting→idle`
  - `invalid cwd`
  - `claude not found`
  - `send appends a user item and goes running`
  - `deltas are coalesced to one per 50 ms` (fake timers)
  - `approval → waiting → approve → running`
  - `exit cancels pending approvals and records notice`
  - `load() restores open sessions as idle and not live; send resumes with resume:true and a resumed notice`
  - `forked native id is recorded`
  - `end marks ended_at and excludes the session from the next load()`
  - `effort change while running is rejected as busy`
- [ ] **Step 2: Failing hub tests** in `hub.test.ts`:
  - `snapshot includes controlled sessions with pending approvals`
  - `chatSubscribe returns the latest page`
  - `chatOlder pages back`
  - `invalid ctl messages are ignored and the client keeps working`
  - `stop() closes live sessions before the db`
- [ ] **Step 3: Run** `npx vitest run core/test/sessionManager.test.ts core/test/hub.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement** per the pinned behavior.
- [ ] **Step 5: Run the full `npx vitest run` and `tsc`.** Expected: PASS. Commit `feat(core): session manager and controlled session protocol`.

### Task 6: Renderer — new session, chat view, composer

**Files:**
- Create:
  - `ui/src/components/NewSession.tsx`
  - `ui/src/components/ChatView.tsx`
  - `ui/src/components/Composer.tsx`
  - `ui/src/components/ChatView.test.tsx`
  - `ui/src/components/Composer.test.tsx`
- Modify:
  - `ui/src/coreStore.ts` (+ test)
  - `ui/src/App.tsx`
  - `ui/src/components/Sidebar.tsx`
  - `ui/src/components/Settings.tsx` (`claudePath` field)
  - `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`
  - `app/main/window.ts` or `index.ts` (`ipcMain.handle('pick-folder')`)
  - `app/preload/index.ts` (`window.core.pickFolder(): Promise<string | null>`)

**Interfaces:**
- Consumes: the Task 5 protocol.
- `coreStore` state gains:
  - `controlled: ControlledSession[]` (from the snapshot and `ctl`)
  - `chat: Record<sessionId, { items: ChatItem[]; hasMore: boolean; delta: string }>`, filled only for subscribed sessions
  - `request(msg: ClientMsg & { requestId }) : Promise<ctlReply>`, resolved by `ctlReply` and rejected after 15 s or on disconnect
  - `older` replies dropped after a reset, the same rule as `conv`
- `pick-folder`:
  - The handler checks that `event.senderFrame` is the main window's top frame.
  - It uses `dialog.showOpenDialog(win, { properties: ['openDirectory'] })` and returns the first path or null.
- UI behavior:
  - **Sidebar**
    - A "New session" button.
    - A "Controlled" list: title, cwd basename and a status dot. Selecting an item opens `ChatView` in the main area in place of the grid.
    - The existing session grid marks a reader session whose id is `claude:<nativeId>` of a controlled session with a "controlled" badge. Clicking it opens that session's `ChatView`.
  - **NewSession dialog**
    - Fields: cwd (text field + "Browse…" via `pickFolder`), model, effort and permission mode.
    - Model is a free-text field with `opus`/`sonnet`/`haiku` suggestions before the first `init` lists real models. The `<datalist>` holds the aliases accepted by `--model`.
    - On an error reply, show the error and keep the dialog open. `claude-not-found` shows a link that opens Settings.
  - **ChatView**
    - Messages render as plain text (no HTML injection), with the streaming `delta` shown below the last item.
    - Tool calls are collapsible rows; a tool result attaches to its call by `toolUseId`.
    - `notice` and `turn` items are small grey lines; `turn` shows duration and cost if present.
    - "Load older" at the top uses `chatOlder`.
    - Scroll stays pinned to the bottom unless the user has scrolled up.
    - It subscribes on mount and unsubscribes on unmount.
  - **Composer**
    - A textarea: Enter sends, Shift+Enter adds a newline.
    - Model select (from `session.models`, plus the current value) and effort select (from `session.efforts`), both sending `ctlSet`.
    - Permission mode select. Choosing `bypass` opens a red confirmation dialog first.
    - A Stop button while `running`/`waiting` (`ctlInterrupt`), and an "End session" menu item (`ctlEnd`).
    - On `error`, a "Restart" button (`ctlRestart`).
    - Send works while running; the CLI queues it.

- [ ] **Step 1: Failing tests.**
  - `coreStore.test.ts`:
    - `ctl upserts controlled sessions`
    - `chat reset/append/older`
    - `chatDelta replaces delta`
    - `request resolves on ctlReply and rejects on disconnect`
  - `ChatView.test.tsx`:
    - `renders items as text, not HTML` (an item text `<img src=x onerror=alert(1)>` appears literally)
    - `tool result nests under its call`
    - `shows delta`
  - `Composer.test.tsx`:
    - `Enter sends ctlSend, Shift+Enter does not`
    - `bypass needs confirmation`
    - `Stop visible only while running or waiting`
- [ ] **Step 2: Run** `npx vitest run ui/src`. Expected: FAIL.
- [ ] **Step 3: Implement.** Style follows `referans/mockup.html` tokens already in `styles.css`. Every string goes through `useT`.
- [ ] **Step 4: Run the full `npx vitest run`, `tsc` and `npm run build`.** Expected: PASS. Commit `feat(ui): new session dialog, chat view and composer`.

### Task 7: Approval cards and the always-visible pending badge

**Files:**
- Create: `ui/src/components/ApprovalCard.tsx`, `ui/src/components/ApprovalCard.test.tsx`
- Modify:
  - `ui/src/components/ChatView.tsx`
  - `ui/src/components/Sidebar.tsx`
  - `ui/src/App.tsx`
  - `ui/src/sound.ts` (add an `approval` tone and `EventKind`-independent `playApprovalSound`)
  - i18n files

**Interfaces:**
- Consumes: `ControlledSession.pending`, `ctlApprove`.
- Behavior:
  - **Cards**: every entry of `pending` renders as a card pinned at the bottom of its `ChatView`, above the composer and outside the scroll area, so it cannot scroll away.
    - `kind 'tool'`: tool name, summary and collapsible `detail`. Unified-diff lines are colored with the existing `DiffView` classes. Buttons: Allow, "Allow for this session" (only if `canAllowSession`), Deny with an optional reason field.
    - `kind 'plan'`: the plan text, then "Approve plan" (`allow`) and "Keep planning" (`deny`).
    - `kind 'question'`: each question with its options as radio buttons plus an "Other" text field; "Send answer" sends `{decision:'answer', answers}`.
    - After a click, buttons are disabled until the `ctl` update removes the card. This prevents double answers; core also ignores them.
  - **Badge**: in the Sidebar, a badge with the total count of pending approvals across all controlled sessions stays visible in every view, including Settings, and is never hidden by scrolling. Clicking it opens the oldest pending session's `ChatView`. The window `document.title` is prefixed with `(N) ` while N > 0.
  - **Sound**: when a new pending id appears, play the `approval` tone once, honoring the sound settings (mute/volume).

- [ ] **Step 1: Failing tests.**
  - `ApprovalCard.test.tsx`:
    - `tool card sends allow/allowSession/deny with reason`
    - `allowSession hidden when not offered`
    - `plan card`
    - `question card sends answers`
    - `buttons disable after click`
  - `App.test.tsx`:
    - `pending badge counts approvals across sessions and opens the oldest`
    - `document.title shows the count`
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the full `npx vitest run`, `tsc` and `npm run build`.** Expected: PASS. Commit `feat(ui): approval cards and pending approval badge`.

### Task 8: E2E — control flow with a fake Claude, and resume after restart

**Files:**
- Create: `e2e/fakeClaude.mjs` (or reuse `core/test/helpers/fakeClaude.mjs` through the command env), `e2e/control.spec.ts`
- Modify: `e2e/fixtureHome.ts` if needed

**Interfaces:**
- Consumes: `AD_E2E_CLAUDE_COMMAND='["node","<abs>/core/test/helpers/fakeClaude.mjs","--fixture","<abs fixture>"]'` (Task 5).

- [ ] **Step 1: Write `control.spec.ts`**:
  - `new session → message → streamed reply`: fill the NewSession cwd field with a temp dir, then send "hi". The reply text from `new-session.ndjson` appears.
  - `approval card allow`: with `approval-allow.ndjson`, the card appears and the Sidebar badge shows 1. Click Allow; the card disappears and the badge is gone.
  - `reload keeps the pending approval`: with the card visible, `page.reload()`. The card is still there and Allow still works.
  - `stop`: with `interrupt.ndjson`, click Stop and see the interrupted `turn` line.
  - `restart resumes as controlled`: close the app and relaunch with the same userData. The session is in the Controlled list (not read-only). Send a message; the fake's `fake_argv` line contains `--resume` and the same session id, and the chat shows `resumed`.
  - `no orphan`: after the app closes, no `node` process running `fakeClaude.mjs` remains. Check with `tasklist`/`wmic` filtered on the command line; Windows only.
- [ ] **Step 2: Run** `npm run e2e`. Expected: all phase 1 e2e tests plus the new ones PASS, in 3 consecutive runs (flake check, as in phase 1 Task 9).
- [ ] **Step 3: Commit** `test: e2e control flow with fake claude`.

### Phase end

- [ ] `npx vitest run`, `tsc`, `npm run build` and `npm run e2e` are all green.
- [ ] Manual smoke with the real CLI, done by the manager once. Use a temp folder with model `haiku` and effort `low` (pre-approved quota):
  - start a session
  - ask it to create a file → approve
  - ask it to run `echo hi` → deny
  - Stop a long reply
  - restart the app, send one more message
  
  Record the results in `BACKLOGLOG.md`.
- [ ] Phase-end branch review (`reviewer-critical` + Neon high, blind and in parallel), fix the findings, re-verify.
- [ ] Fast-forward `main`: `git push origin v2:main`.
- [ ] `BACKLOG.md`: phase 2 done; next is writing the phase 3 plan (Codex + agy control). Move anything deferred into its "Deferred" list.
