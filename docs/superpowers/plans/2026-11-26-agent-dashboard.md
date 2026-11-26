# agent-dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Local web dashboard (127.0.0.1:4317) that shows Claude/Codex/agy limits, active sessions grouped by workspace, and their sub-agents live, with a read-only terminal view, diffs, sounds, a 7-day token chart and a mini mode.

**Architecture:** A Node/TypeScript server watches `~/.claude`, `~/.codex`, `~/.gemini/antigravity-cli` with chokidar, parses them with pure per-provider readers into one in-memory store, and pushes a snapshot plus incremental updates over WebSocket. A React (Vite) client, ported 1:1 from `referans/mockup.html`, renders the store. Claude limits come from a statusline bridge that exists in `~/.claude/statusline.ps1` only while the server runs.

**Tech Stack:** Node 24 (installed v24.21.0), TypeScript 5, `chokidar` 4, `ws` 8, built-in `node:sqlite` (DatabaseSync; avoids native build on Node 24), `vitest` 2, React 18 + Vite 5. No other runtime deps without a reason in the task.

**Spec:** `docs/superpowers/specs/2026-11-26-agent-dashboard-design.md` (Turkish). Visual reference: `referans/mockup.html`.

## Global Constraints

- Bind only to `127.0.0.1`, fixed port `4317`; if taken, exit with a clear message (`Port 4317 kullanımda`), non-zero code.
- All provider files are read-only. SQLite opened with `new DatabaseSync(file, { readOnly: true })`. The only write to a user file is the statusline bridge (Task 5).
- No network requests to any provider. The only provider call is the `agy -p "/usage"` CLI (Task 6), min interval 1 min, timeout 30 s.
- No invented values: unknown → `null` in data, `—` in UI.
- Colors: Claude `#d97757`, Codex `#6d8cff`, agy `#e6d3a8`; status run `#22c55e`, done `#38bdf8`, err `#f04c5c`, stuck `#f5a524`. Chart stack bottom→top: claude, codex, agy.
- Token definition: `input` = non-cached input; `cache` = cache reads; `output` = output + reasoning. Codex input = `input_tokens - cached_input_tokens`. Chart value = input + output.
- UI copy is Turkish, taken from the mockup.
- Commits: conventional messages, no AI attribution lines. Do not commit fixtures that contain personal data (see Task 1 fixture rule).
- Windows paths: always `path.win32`-safe; never assume `/`.

## Review Focus

1. **Partially written JSONL line** at the end of a file being appended → must be buffered, not parsed or dropped. Test in Task 1.
2. **agy SQLite busy/locked or mid-write** → reader returns last good state, never throws out of the watcher. Test in Task 2.
3. **Server killed / crashes with bridge installed** → next start or `npm run unbridge` restores the file byte-identical to the backup; a second install never doubles the block. Test in Task 5.
4. **Provider file format drift** (unknown event types, missing fields, undecodable protobuf) → record skipped, field `null`, no crash. Tests in Tasks 2–4.
5. **Large history at startup** (hundreds of transcripts, MB-sized JSONL) → startup scans only last 7 days and serves the snapshot; daily totals come from cache for unchanged files. Test in Task 9.

---

## File Structure

```
agent-dashboard/
  package.json                 scripts: dev, build, start, test, unbridge
  tsconfig.json  vite.config.ts  vitest.config.ts
  shared/types.ts              all types shared by server and web
  server/src/
    paths.ts                   home-dir based source paths (overridable for tests)
    util/jsonlTail.ts          incremental JSONL reader with offsets
    util/protobuf.ts           schema-less protobuf decoder
    util/workspace.ts          cwd → {project, workspace}
    readers/claude.ts          sessions/<pid>.json, transcripts, subagents
    readers/codex.ts           rollout-*.jsonl
    readers/agy.ts             conversations/<id>.db
    readers/statusline.ts      bridge JSON → limits + context %
    bridge/statusline.ts       install/uninstall the bridge block
    agyUsage.ts                /usage poller + parser
    linking.ts                 attach codex/agy agents to Claude sessions
    store.ts                   store, status machine, stuck timer, events
    daily.ts                   7-day token totals + cache
    settings.ts                server settings JSON
    watcher.ts                 chokidar → readers → store
    index.ts                   http (static) + ws + lifecycle
  server/test/**               vitest, fixtures under server/test/fixtures
  web/
    index.html  src/main.tsx  src/App.tsx  src/styles.css
    src/ws.ts                  client store (useSyncExternalStore)
    src/mascots.ts             pixel grids from mockup
    src/sound.ts               WebAudio tones from mockup
    src/components/{Sidebar,LimitCards,SessionGrid,AgentGrid,AgentCard,
                    Terminal,DiffView,Settings,UsageModal,UsageChart,Mini}.tsx
  data/                        runtime: settings.json, daily-tokens.json, statusline.ps1.bak (gitignored)
```

## Shared types (Task 1 creates; every later task consumes)

```ts
// shared/types.ts
export type Provider = 'claude' | 'codex' | 'agy';
export type AgentStatus = 'run' | 'done' | 'err' | 'stuck';
export interface Tokens { input: number; output: number; cache: number }
export interface DiffStat { files: number; added: number; removed: number }
export interface Agent {
  id: string;                 // `${provider}:${nativeId}`
  provider: Provider; model: string | null; task: string; now: string;
  status: AgentStatus; longToolCall: boolean;
  tokens: Tokens | null; steps: number;
  startedAt: number; lastEventAt: number; endedAt: number | null;
  sessionId: string | null;   // parent Session.id, null = unmatched
  link: 'exact' | 'heuristic' | 'none';
  cwd: string | null; diff: DiffStat;
}
export interface Session {
  id: string;                 // `${provider}:${nativeId}`
  provider: Provider; model: string | null;
  project: string; workspace: string; cwd: string;
  startedAt: number; active: boolean; endedAt: number | null;
  contextPct: number | null; tokens: Tokens | null; agentIds: string[];
}
export interface LimitWindow { usedPct: number; resetsAt: number | null }
export interface Limits {
  claude: { fiveHour: LimitWindow | null; weekly: LimitWindow | null; updatedAt: number | null };
  codex:  { fiveHour: LimitWindow | null; weekly: LimitWindow | null; updatedAt: number | null };
  agy:    { geminiFiveHour: LimitWindow | null; geminiWeekly: LimitWindow | null;
            argonWeekly: LimitWindow | null; updatedAt: number | null; error: string | null };
}
export interface ConvLine { seq: number; kind: 'sys'|'user'|'ai'|'tool'|'out'; text: string; ts: number }
export interface FileDiff { path: string; added: number; removed: number; unified: string }
export interface DailyTokens { day: string; claude: number; codex: number; agy: number } // day = 'YYYY-MM-DD' local
export interface ServerSettings { stuckMinutes: number; limitPct: number; agyIntervalMin: number; agyOnlyWhenRunning: boolean }
export type EventKind = 'done' | 'err' | 'stuck' | 'limit';
export type ServerMsg =
  | { type: 'snapshot'; sessions: Session[]; agents: Agent[]; limits: Limits; daily: DailyTokens[]; settings: ServerSettings }
  | { type: 'session'; session: Session } | { type: 'sessionRemoved'; id: string }
  | { type: 'agent'; agent: Agent } | { type: 'limits'; limits: Limits }
  | { type: 'event'; kind: EventKind; msg: string; agentId: string | null }
  | { type: 'conv'; targetId: string; lines: ConvLine[]; older: boolean; hasMore: boolean }
  | { type: 'diff'; targetId: string; files: FileDiff[] }
  | { type: 'daily'; daily: DailyTokens[] } | { type: 'settings'; settings: ServerSettings };
export type ClientMsg =
  | { type: 'subscribe'; targetId: string } | { type: 'unsubscribe'; targetId: string }
  | { type: 'older'; targetId: string; beforeSeq: number }
  | { type: 'settings'; settings: ServerSettings } | { type: 'refreshAgy' };
export const DEFAULT_SETTINGS: ServerSettings = { stuckMinutes: 5, limitPct: 80, agyIntervalMin: 2, agyOnlyWhenRunning: true };
```

`targetId` is an `Agent.id` or a `Session.id` (main-session terminal).

Every reader produces a **TranscriptModel**:

```ts
// server/src/readers/model.ts (Task 1)
export interface TranscriptModel {
  ingest(records: unknown[]): void;   // idempotent per record order; unknown records ignored
  tokens(): Tokens | null; model(): string | null; task(): string; now(): string;
  steps(): number; startedAt(): number; lastEventAt(): number;
  finished(): 'done' | 'err' | null;  // terminal state if the transcript says so
  openToolCall(): boolean;            // a tool call without result yet
  conv(): ConvLine[];                 // all lines, seq ascending
  diffs(): FileDiff[];
}
```

---

### Task 1: Scaffold, shared types, JSONL tail, workspace util

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore` (`node_modules`, `dist`, `data/`), `shared/types.ts`, `server/src/readers/model.ts`, `server/src/paths.ts`, `server/src/util/jsonlTail.ts`, `server/src/util/workspace.ts`
- Test: `server/test/jsonlTail.test.ts`, `server/test/workspace.test.ts`

**Interfaces:**
- Produces: types above; `class JsonlTail { constructor(file: string); readNew(): Promise<unknown[]>; reset(): void; offset: number }`; `toWorkspace(cwd: string, home: string): { project: string; workspace: string }`; `paths(home?: string): { claudeSessions, claudeProjects, claudeStatuslineDir, statuslinePs1, codexSessions, agyConversations, agyHistory, dataDir }`.

Fixture rule (applies to all tasks): fixtures are small hand-trimmed copies of real lines with user text replaced by `"lorem"` and ids replaced by fixed fake uuids. Never copy whole transcripts.

- [ ] **Step 1:** `git init` in `agent-dashboard/`, commit the existing `docs/` and `referans/` as `docs: add design spec and mockup`.
- [ ] **Step 2: Write failing tests**

```ts
test('readNew returns only complete new lines and buffers a partial tail', async () => {
  write(f, '{"a":1}\n{"b":'); expect(await t.readNew()).toEqual([{a:1}]);
  append(f, '2}\n');          expect(await t.readNew()).toEqual([{b:2}]);
});
test('malformed complete line is skipped, next lines still parsed', ...)  // '{bad}\n{"c":3}\n' → [{c:3}]
test('file truncated/replaced (size < offset) restarts from 0', ...)
test('toWorkspace', () => {
  expect(toWorkspace('C:\\Users\\u\\Desktop\\projects\\agent-dashboard','C:\\Users\\u'))
    .toEqual({ project: 'agent-dashboard', workspace: '~\\Desktop\\projects' });
  expect(toWorkspace('D:\\work\\x','C:\\Users\\u')).toEqual({ project: 'x', workspace: 'D:\\work' });
});
```

- [ ] **Step 3:** Run `npx vitest run server/test` → FAIL (modules missing).
- [ ] **Step 4:** Implement. `JsonlTail` reads from `offset` with `fs.promises.open`+`read`, splits on `\n`, keeps the trailing partial in a buffer, handles `\r\n`.
- [ ] **Step 5:** Run tests → PASS. Commit `feat: scaffold, shared types, jsonl tail`.

### Task 2: Protobuf decoder and agy reader

**Files:**
- Create: `server/src/util/protobuf.ts`, `server/src/readers/agy.ts`
- Test: `server/test/protobuf.test.ts`, `server/test/agy.test.ts`, fixture `server/test/fixtures/agy/sample.db` (built by a test helper from synthetic blobs — do not copy a real db)

**Interfaces:**
- Consumes: `TranscriptModel`, `toWorkspace`.
- Produces: `decode(buf: Buffer): PbField[]` where `PbField = { no: number; wire: 0|1|2|5; int?: bigint; bytes?: Buffer; children?: PbField[] }`; `get(fields, path: string): PbField | undefined` (path like `"1.4.2"`); `readAgyConversation(dbFile: string, sinceIdx?: number): AgyConversation | null` with `AgyConversation = { cascadeId: string; cwd: string | null; model: TranscriptModel; maxIdx: number; mtime: number }`.

Known layout (from spec 6.3, verified 2026-11-26): `gen_metadata.data` field `1.19` = model id string, `1.21` = display name, `1.4.{2,3,5}` = token candidates; workspace = first `file:///` URI in `trajectory_metadata_blob.data`. `steps` columns: `idx, step_type, status, metadata, error_details, step_payload`.

- [ ] **Step 0 (discovery, read-only):** Open 3 real conversation dbs read-only and record in a comment at top of `agy.ts`: the distinct `steps.status` / `step_type` values, which status means done/error, where the user prompt text lives (first user step payload), and confirm the token mapping `1.4.2=input, 1.4.3=output, 1.4.5=cache` by comparing with what `agy` showed for that conversation if available. If the mapping can't be confirmed, `tokens()` returns `null` and the comment says why.
- [ ] **Step 1: Write failing tests**

```ts
test('decode nested message and varint > 2^53', ...)       // returns bigint
test('decode returns [] on garbage, never throws', () => expect(decode(Buffer.from([0xff,0xff]))).toEqual([]));
test('readAgyConversation reads model, cwd, tokens, steps', () => {
  const c = readAgyConversation(fixtureDb)!;
  expect(c.model.model()).toBe('gemini-4-hydrogen');
  expect(c.cwd).toBe('C:\\Users\\u\\Desktop\\projects\\demo');
  expect(c.model.tokens()).toEqual({ input: 3520, output: 244, cache: 173649 }); // or null per Step 0
});
test('locked/missing db returns null, no throw', ...)
test('sinceIdx only ingests newer steps', ...)
```

- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement (decoder: varint loop with BigInt, length-delimited tried as nested message only if it fully parses). **Step 4:** Run → PASS. **Step 5:** Commit `feat: agy reader with schema-less protobuf`.

### Task 3: Claude reader

**Files:**
- Create: `server/src/readers/claude.ts`
- Test: `server/test/claude.test.ts`, fixtures `server/test/fixtures/claude/{session.json,main.jsonl,subagent.jsonl,subagent.meta.json}`

**Interfaces:**
- Produces: `readClaudeSessionFile(file): ClaudeLive | null` with `ClaudeLive = { pid; sessionId; cwd; startedAt; status: 'busy'|'idle'; updatedAt }`; `class ClaudeTranscript implements TranscriptModel`; `readSubagentMeta(file): { agentType; description; model; finished: boolean; toolUseId } | null`; `transcriptPath(projectsDir, cwd, sessionId)`; `encodeCwd(cwd): string` (`C:\Users\u\Desktop\projects` → `C--Users-u-Desktop-projects`); `findCliCalls(t: ClaudeTranscript): CliCall[]` with `CliCall = { provider: 'codex'|'agy'; ts: number; command: string; resultSessionId: string | null; toolUseId: string }` (parses Bash tool_use commands containing `codex exec` / `agy`, and `session id: <uuid>` in their tool_result).

- [ ] **Step 0 (discovery):** From one real transcript, confirm field paths: `message.usage.{input_tokens,output_tokens,cache_read_input_tokens,cache_creation_input_tokens}`, `message.model`, tool_use/tool_result block shapes, `Edit`/`Write` inputs (for diffs: `old_string/new_string`, `content`). Write trimmed fixtures.
- [ ] **Step 1: Write failing tests**

```ts
test('tokens sum assistant usage; input excludes cache reads', ...)  // fixture: 2 msgs → exact numbers
test('conv maps user/assistant text/tool_use/tool_result to ConvLine kinds; thinking omitted', ...)
test('tool_result longer than 40 lines is kept whole (UI folds it)', ...)
test('openToolCall true when last tool_use has no tool_result', ...)
test('diffs from Edit and Write produce unified diff with added/removed counts', ...)
test('findCliCalls extracts codex session id from tool_result', () =>
  expect(findCliCalls(t)[0]).toMatchObject({ provider:'codex', resultSessionId:'01a20ff5-6039-76d2-9de9-aa1279ad3cc0' }));
test('subagent meta finished:true → finished() === "done"', ...)
test('encodeCwd', () => expect(encodeCwd('C:\\Users\\u\\Desktop\\projects')).toBe('C--Users-u-Desktop-projects'));
```

- [ ] **Step 2–4:** FAIL → implement → PASS. Use the `diff` npm package only if hand-rolling unified diff exceeds ~40 lines; otherwise a simple line diff.
- [ ] **Step 5:** Commit `feat: claude reader`.

### Task 4: Codex reader

**Files:**
- Create: `server/src/readers/codex.ts`
- Test: `server/test/codex.test.ts`, fixture `server/test/fixtures/codex/rollout.jsonl`

**Interfaces:**
- Produces: `class CodexRollout implements TranscriptModel` plus `meta(): { sessionId; cwd; ts: number; originator: string; source: string } | null` and `limits(): { fiveHour: LimitWindow | null; weekly: LimitWindow | null; at: number } | null`.

- [ ] **Step 0 (discovery):** From real rollouts record the event types for: user message, agent message, tool/shell call + output, `apply_patch`, task complete, error. Note them in a comment.
- [ ] **Step 1: Write failing tests**

```ts
test('meta from session_meta', () => expect(r.meta()).toMatchObject({ originator:'codex_exec', cwd:'C:\\Users\\u\\Desktop\\projects\\x' }));
test('limits from last token_count: primary=5h (300), secondary=weekly (10080)', () =>
  expect(r.limits()).toMatchObject({ fiveHour:{usedPct:22}, weekly:{usedPct:14} }));
test('resets_at seconds → ms epoch', ...)
test('tokens: input = input_tokens - cached_input_tokens; output includes reasoning', ...)
test('unknown event type ignored', ...)
test('apply_patch becomes FileDiff', ...)
test('task complete → finished()==="done"; error event → "err"', ...)
```

- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat: codex reader`.

### Task 5: Statusline bridge and reader

**Files:**
- Create: `server/src/bridge/statusline.ts`, `server/src/readers/statusline.ts`, `scripts/unbridge.ts` (wired to `npm run unbridge`)
- Test: `server/test/bridge.test.ts`, `server/test/statusline.test.ts`

**Interfaces:**
- Produces: `installBridge(ps1: string, outDir: string, backup: string): Promise<void>`; `uninstallBridge(ps1: string, backup: string): Promise<'restored'|'removed-block'|'absent'>`; `readStatusline(file): { sessionId: string; fiveHour: LimitWindow | null; weekly: LimitWindow | null; contextPct: number | null; at: number } | null`.

Block (exact markers; inserted after the line that assigns `$raw`, so stdin is already read):

```powershell
# >>> agent-dashboard (otomatik eklendi, dashboard kapanınca silinir)
try { $__ad = $raw | ConvertFrom-Json; $__d = '<outDir>'; New-Item -ItemType Directory -Force $__d | Out-Null
  [IO.File]::WriteAllText((Join-Path $__d ($__ad.session_id + '.json')), $raw) } catch {}
# <<< agent-dashboard
```

- [ ] **Step 0:** Read `~/.claude/statusline.ps1`; confirm the `$raw` assignment line and that stdin JSON has `session_id` (if the field name differs, use the real one). Record whether a reset-time field exists under `rate_limits`; map it to `resetsAt` if so, else `null`.
- [ ] **Step 1: Write failing tests** (on temp copies, never the real file)

```ts
test('install inserts one block after $raw line and writes backup', ...)
test('install twice does not duplicate the block', ...)
test('uninstall restores byte-identical original (incl. CRLF and BOM)', ...)
test('uninstall when backup missing removes only the marked block', ...)
test('uninstall on clean file → "absent", file untouched', ...)
test('readStatusline maps rate_limits.five_hour/seven_day.used_percentage and context_window.used_percentage', ...)
```

- [ ] **Step 2–4:** FAIL → implement → PASS. Backup is written only if it doesn't already exist or the current file has no block (so a crash never overwrites the good backup with a bridged copy).
- [ ] **Step 5:** Commit `feat: statusline bridge`.

### Task 6: agy usage poller

**Files:**
- Create: `server/src/agyUsage.ts`
- Test: `server/test/agyUsage.test.ts`, fixture `server/test/fixtures/agy/usage.txt`

**Interfaces:**
- Produces: `parseAgyUsage(text: string): Pick<Limits['agy'], 'geminiFiveHour'|'geminiWeekly'|'argonWeekly'>`; `class AgyUsagePoller { constructor(opts: { run: () => Promise<string>; onResult: (l: Limits['agy']) => void; now?: () => number }); configure(intervalMin: number, onlyWhenRunning: boolean): void; setAgyRunning(b: boolean): void; refresh(): Promise<void>; stop(): void }`.

- [ ] **Step 0:** Run `agy -p "/usage"` **once**, save output to the fixture (strip account info). This costs ~0.06% quota; do not run it again in tests.
- [ ] **Step 1: Write failing tests**

```ts
test('parse fixture → gemini 5h, gemini weekly, argon weekly percentages', ...)
test('interval clamps to >= 1 min', ...)
test('onlyWhenRunning: no calls while setAgyRunning(false)', ...)       // fake timers
test('failure/timeout keeps previous values, sets error, keeps updatedAt of last success', ...)
test('refresh() runs immediately regardless of onlyWhenRunning', ...)
```

- [ ] **Step 2–4:** FAIL → implement (real `run` = `execFile('agy', ['-p','/usage'], { timeout: 30000 })`) → PASS. **Step 5:** Commit `feat: agy usage poller`.

### Task 7: Linking

**Files:**
- Create: `server/src/linking.ts`
- Test: `server/test/linking.test.ts`

**Interfaces:**
- Consumes: `CliCall` (Task 3), Codex `meta()` (Task 4), `AgyConversation` (Task 2).
- Produces: `linkAgents(input: { claude: { sessionId: string; cwd: string; calls: CliCall[] }[]; codex: { id: string; sessionId: string; cwd: string; ts: number; originator: string }[]; agy: { id: string; cwd: string | null; ts: number }[] }): Map<string, { sessionId: string | null; link: 'exact'|'heuristic'|'none'; isSubagent: boolean }>`.

Rules: Codex with `resultSessionId` match → exact. Otherwise Codex/agy whose cwd equals a Claude session cwd and whose start ts is within 120 s after an unmatched CliCall of the same provider → heuristic (closest call wins, each call used once). Codex with `originator === 'codex_exec'` and no match → subagent with `sessionId: null` ("Eşleşmeyen"). Everything else → main session (`isSubagent: false`).

- [ ] **Step 1: Tests:** exact match; heuristic within 120 s; outside 120 s → none; two agy in same cwd get two different calls by closeness; interactive codex (originator ≠ codex_exec, no call) → main session.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat: agent linking`.

### Task 8: Store, status machine, stuck detection, events

**Files:**
- Create: `server/src/store.ts`, `server/src/settings.ts`
- Test: `server/test/store.test.ts`, `server/test/settings.test.ts`

**Interfaces:**
- Consumes: all reader outputs, `linkAgents`, `ServerSettings`.
- Produces: `class Store extends EventEmitter` emitting `'msg'(ServerMsg)`; methods `upsertSession(s: Session)`, `removeSession(id)`, `upsertAgent(a: Omit<Agent,'status'|'longToolCall'> & { finished: 'done'|'err'|null; openToolCall: boolean })`, `setLimits(patch: Partial<Limits>)`, `tick(now: number)` (stuck check, called every 5 s), `snapshot(): Extract<ServerMsg,{type:'snapshot'}>`, `applySettings(s)`. `loadSettings(file): ServerSettings` / `saveSettings(file, s)` with `DEFAULT_SETTINGS` fallback on missing/corrupt file.

Status rules: `finished` set → that status. Else if `now - lastEventAt >= stuckMinutes*60000` → `stuck` (`longToolCall = openToolCall`). Else `run`. A stuck agent that gets a new event returns to `run` (no event emitted).
Events (emitted once per transition): run/stuck→done `done`, →err `err`, run→stuck `stuck`; any limit window crossing `limitPct` upward → `limit` (once until it drops below again). `msg` in Turkish, e.g. `"codex · WebSocket sunucusunu yaz bitti"`.
Codex/agy main sessions: `active = now - mtime < 10 min`.

- [ ] **Step 1: Tests:** each transition emits exactly one event; stuck→run on new event; limit event fires once at 80% and again only after dropping below; `snapshot()` contains all; settings fallback on corrupt JSON.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat: store and status machine`.

### Task 9: Daily token totals

**Files:**
- Create: `server/src/daily.ts`
- Test: `server/test/daily.test.ts`

**Interfaces:**
- Produces: `class DailyTokens { constructor(cacheFile: string); update(fileKey: string, mtime: number, perDay: Record<string, number>, provider: Provider): void; isFresh(fileKey: string, mtime: number): boolean; last7(today: string): DailyTokens[]; save(): Promise<void> }`. Readers' per-record timestamps are bucketed into local `YYYY-MM-DD`.

- [ ] **Step 1: Tests:** totals per provider per day; re-update same file replaces (not adds) its contribution; `isFresh` true for unchanged mtime so startup skips re-reading; `last7` returns 7 entries ending today with zeros for missing days; files older than 7 days are pruned from cache.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat: daily token cache`.

### Task 10: Watcher, server, lifecycle

**Files:**
- Create: `server/src/watcher.ts`, `server/src/index.ts`
- Test: `server/test/server.test.ts` (uses a temp HOME with fixtures)

**Interfaces:**
- Consumes: everything above.
- Produces: `startServer(opts: { home: string; port: number; dataDir: string; installBridge: boolean }): Promise<{ close(): Promise<void>; store: Store }>`; HTTP serves `web/dist` at `/`; WS at `/ws`.

Behavior: on start → `installBridge` (if enabled), load settings, scan last 7 days of all sources, build store, start chokidar on the four roots (`awaitWriteFinish: false`, `usePolling: false`; debounce per file 150 ms), start `tick` every 5 s, start agy poller. On WS connect → `snapshot`. `subscribe` → send last 500 `conv` lines + `diff`, then stream new lines; `older` → 500 before `beforeSeq`. On `SIGINT`/`SIGTERM`/normal exit → stop watchers, `uninstallBridge`, save daily cache. `EADDRINUSE` → print `Port 4317 kullanımda` and exit 1 (after uninstalling the bridge).

- [ ] **Step 1: Tests:** client gets snapshot with fixture sessions; appending a line to a fixture transcript produces an `agent` message within 1 s; subscribe returns ≤ 500 lines with `hasMore`; `close()` restores the temp statusline file byte-identical; port in use rejects with the Turkish message.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Manual: `npm run dev:server` against real HOME; confirm real sessions appear in a `wscat`/browser console; stop with Ctrl+C; `git diff --no-index data/statusline.ps1.bak ~/.claude/statusline.ps1` shows no difference.
- [ ] **Step 6:** Commit `feat: watcher, ws server, lifecycle`.

### Task 11: Web shell — layout, sidebar, limits, grids

**Files:**
- Create: `web/index.html`, `web/src/{main.tsx,App.tsx,styles.css,ws.ts,mascots.ts}`, `web/src/components/{Sidebar,LimitCards,SessionGrid,AgentGrid,AgentCard}.tsx`, `vite.config.ts` (dev proxy `/ws` → 4317)
- Test: `web/src/ws.test.ts`, `web/src/components/AgentCard.test.tsx` (vitest + @testing-library/react, jsdom)

**Interfaces:**
- Consumes: `ServerMsg`, `ClientMsg`, types.
- Produces: `useDash(): { sessions; agents; limits; daily; settings; connected: boolean }`, `send(msg: ClientMsg)`; `onEvent(cb: (e: {kind; msg}) => void)`; `MASCOTS: Record<Provider, { c: Record<string,string>; g: string[] }>` and `<Mascot provider />`.

Port from `referans/mockup.html` 1:1: CSS tokens and rules → `styles.css` (keep class names), mascot grids/colors, sidebar (workspace groups collapsible, "Bugün kapanan", ws status pill, Mini/Ayarlar buttons), limit cards (order Claude, Codex, agy; agy has Gemini 5s, Gemini hafta, Argon hafta), "Tüm oturumlar" = `SessionGrid` grouped by workspace (card state = worst of err > stuck > run > done), session page = header + tabs + `AgentGrid`. "Eşleşmeyen" virtual session per workspace for agents with `sessionId === null`. Heuristic link → small `≈ eşleşme` tag on card. `null` values render `—`. Stale limits show `son güncelleme: X dk önce`. ws client reconnects with backoff 0.5 s→5 s.

- [ ] **Step 1: Tests:** reducer applies snapshot then `agent` update; reconnect resets to next snapshot; AgentCard renders `—` for null tokens, status class `err` adds `.card.err`, diff chip shows `± 2 dosya +12 -3`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** `npm run build && npm start`, open `http://127.0.0.1:4317`, compare side by side with `referans/mockup.html`; fix visual differences.
- [ ] **Step 6:** Commit `feat: web shell`.

### Task 12: Web — terminal, diff, settings, usage chart, sounds, mini mode

**Files:**
- Create: `web/src/components/{Terminal,DiffView,Settings,UsageModal,UsageChart,Mini}.tsx`, `web/src/sound.ts`
- Test: `web/src/components/Terminal.test.tsx`, `web/src/sound.test.ts`, `web/src/components/UsageChart.test.tsx`

**Interfaces:**
- Consumes: `useDash`, `send`, `onEvent`.
- Produces: none for later tasks.

From the mockup: terminal modal (dots: red close, yellow reset size, green maximize; CSS `resize: both`, size in `localStorage['ad-term']`; "salt okunur"; tabs `Konuşma | Değişiklikler (N)`; subscribes on open, unsubscribes on close; auto-scroll unless user scrolled up; scroll to top → `older`; tool output > 40 lines folded with `devamını göster`). DiffView = file list + colored unified diff; empty → `değişiklik bilgisi yok`. Settings (`,`): sound master, volume, per-event toggles with ▶, stuck minutes, limit %, agy interval (min 1), only-when-running, "Veri → Token kullanımı ›" opens UsageModal; server-side fields sent as `settings` message, sound fields in `localStorage['ad-cfg']`. UsageChart: stacked bars, order claude→codex→agy, 2 px gaps, rounded top, hover tooltip, table toggle. Sounds: `TONES` from mockup, played on `event` if enabled. Mini (`M`): `documentPictureInPicture.requestWindow({ width: 320, height: 220 })` rendering limits + run/stuck/err counts; fallback to in-page corner panel if API missing. All localStorage access in try/catch.

- [ ] **Step 1: Tests:** Terminal sends `subscribe` on mount and `unsubscribe` on unmount; folded output expands; `beep` not called when master off or event disabled; UsageChart renders 7 groups × 3 segments in claude→codex→agy order and table view shows totals.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Manual in Chrome: open a card, see live lines while a real sub-agent runs; resize/maximize; trigger ▶ for each sound; open mini mode PiP.
- [ ] **Step 6:** Commit `feat: terminal, settings, chart, sounds, mini mode`.

### Task 13: End-to-end check and cleanup

**Files:**
- Create: `README.md` (Turkish: kurulum, `npm install`, `npm run build`, `npm start`, `npm run unbridge`, bridge açıklaması)

- [ ] **Step 1:** Full run: `npm test` all green; `npm run build`; `npm start`; with one Claude session open, spawn one Codex and one agy sub-agent; verify: cards appear within 2 s, tokens move, status ends in `bitti` with sound, Codex link `exact`, agy link `≈ eşleşme`, Claude limit card shows percentages, Codex limits match rollout values.
- [ ] **Step 2:** Stop server (Ctrl+C). Verify `~/.claude/statusline.ps1` is byte-identical to `data/statusline.ps1.bak` (`fc /b`). Then delete the backup only after this check passes. This fulfils Samet's "işin bitince eski haline getir".
- [ ] **Step 3:** Commit `docs: readme`.

---

## Self-review notes

- Spec coverage: limits (5,6,4,11), sessions/sidebar/grouping (3,4,7,8,11), session overview + page (11), agent card (11), terminal + resize (12), stuck (8), diff (3,4,12), 7-day chart (9,12), sounds (8,12), mini mode (12), settings (8,12), bridge lifecycle (5,10,13), unmatched agents (7,11), port/run mode (10).
- Unknown formats are isolated in discovery steps (2.0, 3.0, 4.0, 5.0, 6.0) whose findings are written into code comments, not guessed.
