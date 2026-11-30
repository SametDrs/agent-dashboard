# agent-dashboard v2 — Phase 1 (Skeleton) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the v1 read-only web dashboard into an Electron desktop app (main + utilityProcess "core" + sandboxed React renderer) with read-only feature parity, CLI children contained in a Windows Job Object, EN/TR i18n, and the agy resume question answered.

**Architecture:** v1 `server/src` becomes the Electron-free `core/` package; its WebSocket/HTTP server is replaced by a transport-agnostic `CoreHub` that talks to any number of `CoreClient`s. Electron main owns a kill-on-close Job Object, forks `core` as a utilityProcess, and hands each renderer load a fresh `MessageChannelMain` port pair (one end to core, one to the preload). The renderer keeps v1's `ServerMsg`/`ClientMsg` protocol unchanged; only its transport changes.

**Tech Stack:** Electron 45.5.0, electron-vite 6.0.0, TypeScript 5.9, React 18, vitest 2, koffi 3.3.8 (kernel32 Job Object), @playwright/test 1.65.1 (`_electron`), `node:sqlite` (via `core/src/util/sqlite.ts`). Pin exact versions in `package.json` (no `^`) for every dependency added by this plan.

**Spec:** `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md` (phase 1 of §8; §6.1, §6.2, §6.10, §6.11, §6.12, §7, §9a.3, §9a.9, §9a.15–17). Later phases get their own plans.

## Global Constraints

- Branch: `v2`. Commit after every task and push `v2` to `origin`. No AI attribution lines in commit messages. Execution order: Tasks 1–6, 8, 7, 9, 10 (Task 7 uses the i18n dictionaries from Task 8).
- Project files (see `CLAUDE.md`): after every task update `BACKLOG.md` (current position) and append an entry to `BACKLOGLOG.md`, in the same commit. Add any new invariant (version pin, contract) to `CONST.md`. Keep the `CLAUDE.md` map accurate when files move.
- `core/` must not import `electron`, `app/`, or `ui/` (spec §6.2: "Electron'a bağımlı olmayan headless TS paketi"). Enforced by a test in Task 1.
- Electron security (spec §7): `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, typed IPC, no remote content, navigation and `window.open` denied.
- Sandboxed preload cannot be ESM: build preload as CommonJS (`out/preload/index.cjs`).
- All local servers bind `127.0.0.1` only; this phase removes v1's HTTP/WS server entirely (no listening port at all in phase 1).
- The app never makes network requests to providers itself (spec §7).
- Never write CLI global config files. The Claude statusline bridge is **off by default**, installed only after explicit user confirmation, and restored byte-identically on disable/shutdown (spec §6.12, v1 contract).
- No personal assumptions in code (spec §6.12): no `~/Desktop/projects` default, no Samet-specific paths. `projectsRoot: ''` means "no filter".
- App name comes from one constant: `shared/appInfo.ts` → `export const APP_NAME = 'agent-dashboard'` (placeholder, spec §9a.17). userData = `%APPDATA%/${APP_NAME}` (spec §9a.15).
- UI language: English default, Turkish available; no user-visible string literals in `ui/src/components` outside the i18n dictionaries (spec §9a.9).
- v1 mini mode is dropped (spec §9a.16): delete `Mini.tsx` and its wiring.
- Never print or open `.env`, tokens, keys or credential files; test fixtures stay synthetic.
- Test runner: `npx vitest run <path>`; typecheck: `npx tsc -p tsconfig.json --noEmit`. Windows-only tests use `it.runIf(process.platform === 'win32')`.

## Review Focus

1. **Fresh machine (no `~/.claude`, `~/.codex`, `~/.gemini`):** core starts, renderer shows the layout with every limit as "—"; nothing throws. → test in Task 2.
2. **Malformed message from the renderer** (unknown `type`, invalid settings such as `stuckMinutes: -1`, non-object): core ignores it and keeps serving other clients; it must not crash. → test in Task 2.
3. **Renderer reload / window recreated:** core process keeps running (same pid), the old client's subscriptions are released, the new port receives a fresh `snapshot`. → hub test in Task 2, e2e in Task 9.
4. **Core crash:** all CLI children die with it (job terminated), core is restarted once, the window reconnects and shows a snapshot again. → e2e in Task 9.
5. **Non-ASCII / spaced paths** (e.g. userData `C:\Users\Şükrü Öz\AppData\...`): settings, daily-tokens and sqlite reads work. → test in Task 2.

---

### Task 1: Restructure repo into `core/`, `ui/`, `shared/`, `app/`

**Files:**
- Move (git mv): `server/src/**` → `core/src/**`, `server/test/**` → `core/test/**`, `web/**` → `ui/**`, `scripts/unbridge.ts` → `core/scripts/unbridge.ts`
- Delete: `ui/src/components/Mini.tsx` and its imports/usages in `ui/src/App.tsx` (`useMiniPanel`, `toggleMini`, `onMini` prop in `Sidebar`)
- Create: `shared/appInfo.ts`, `core/test/boundary.test.ts`
- Modify: `tsconfig.json`, `vite.config.ts` (root `ui`), `vitest.config.ts` (jsdom glob `ui/**/*.test.tsx`), `package.json` scripts, `.gitignore` (`out/`, `dist/`), `CLAUDE.md` (project map → new layout)

**Interfaces:**
- Produces: `shared/appInfo.ts` → `export const APP_NAME: string` (`'agent-dashboard'`).
- Produces: folder layout every later task uses: `core/src`, `core/test`, `ui/src`, `app/main`, `app/preload`, `shared`.

- [ ] **Step 1: Check the live statusline before moving anything.** Run `grep -c "agent-dashboard" ~/.claude/statusline.ps1`. If 0 (verified 0 on 2026-11-30), continue. If >0, the v1 bridge block is installed: run `npm run unbridge` (Samet pre-approved this on 2026-11-30), then verify the count is 0; if unbridge fails, stop and record the blocker in `BACKLOG.md`. Never edit the file by hand.
- [ ] **Step 2: Move files** with `git mv` as listed; fix relative imports (`../../shared/types` depth stays the same for `core/src/*`). Delete Mini mode.
- [ ] **Step 3: Write `core/test/boundary.test.ts`** — reads every `core/src/**/*.ts` file and asserts none matches `/from ['"](electron|.*\/(app|ui)\/)/`. Test name: `core does not import electron, app or ui`.
- [ ] **Step 4: Run** `npx vitest run` — Expected: all existing tests (≈166 cases, minus any Mini tests) PASS plus the boundary test. Run `npx tsc -p tsconfig.json --noEmit` — Expected: no errors.
- [ ] **Step 5: Commit** `refactor: move v1 into core/ui/shared layout and drop mini mode`.

### Task 2: Transport-agnostic `CoreHub` (replace HTTP/WS server)

**Files:**
- Create: `core/src/hub.ts`, `core/src/db.ts`, `core/test/hub.test.ts`, `core/test/db.test.ts`, `core/test/helpers/memoryClient.ts`
- Delete: `core/src/index.ts` (after extracting), `core/test/server.test.ts` (its cases move to `hub.test.ts`); remove `ws` and `@types/ws` from `package.json`
- Modify: `core/src/settings.ts` (persist via `AppDb` instead of `settings.json`), `core/src/paths.ts`, `shared/types.ts`

**Interfaces:**
- Produces:
  ```ts
  // core/src/hub.ts
  export interface CoreClient {
    send(msg: ServerMsg): void;
    onMessage(cb: (msg: unknown) => void): void;
    onClose(cb: () => void): void;
  }
  export interface HubOptions { home: string; dataDir: string }
  export class CoreHub {
    constructor(opts: HubOptions);
    start(signal?: AbortSignal): Promise<void>;   // loads settings, starts watcher + agy poller + 5 s tick
    attach(client: CoreClient): void;             // sends 'snapshot' immediately (after start resolves)
    stop(): Promise<void>;                        // stops watcher/poller/tick, uninstalls bridge if owner
  }
  ```
- Produces: `paths(home)` no longer contains `dataDir` (dataDir always comes from `HubOptions`).
- Produces (spec §6.10: settings live in SQLite; later phases add roles, layouts, office and session tables to the same file):
  ```ts
  // core/src/db.ts — uses openDatabase from core/src/util/sqlite.ts, file `${dataDir}/app.db`
  export interface AppDb {
    getSetting(key: string): string | undefined;   // raw JSON text
    setSetting(key: string, json: string): void;
    close(): void;
  }
  export function openAppDb(dataDir: string): AppDb; // creates dataDir, WAL mode, runs migrations keyed by PRAGMA user_version
  // migration 1: CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)
  ```
  `loadSettings(db)` reads key `'server'` and runs v1 `parseSettings` (invalid/missing → defaults); `saveSettings(db, s)` writes it. v1 `data/settings.json` is not migrated (v2 uses a new data dir).
- Produces: `ServerSettings` gains `language: 'en' | 'tr'` (default `'en'`) and `statuslineBridge: boolean` (default `false`); `projectsRoot` default `''` and `''` is valid (= no filter).
- Consumes: v1 `Store`, `DashboardWatcher`, `AgyUsagePoller`, `DailyTokens`, `loadSettings/parseSettings/saveSettings` unchanged in behaviour.

- [ ] **Step 1: Write `core/test/helpers/memoryClient.ts`** — `memoryClient(): { client: CoreClient; received: ServerMsg[]; push(msg: unknown): void; close(): void }`. Write `core/test/db.test.ts`: `openAppDb creates app.db and user_version is 1`; `setSetting/getSetting round-trip`; `reopening keeps values`; `opening twice on the same dir runs migrations once`.
- [ ] **Step 2: Port v1 `server.test.ts` cases** that test message behaviour (snapshot, subscribe/conv paging with `pageSize` 500, `older`, settings save, 64-subscription cap) to `hub.test.ts` using `memoryClient`. Add the Review Focus tests:
  - `fresh home: start() resolves and snapshot has empty sessions and all limit windows null` (temp empty home dir).
  - `malformed client messages are ignored` — push `42`, `{}`, `{type:'nope'}`, `{type:'settings', settings:{stuckMinutes:-1}}`; assert no throw, stored settings unchanged, a second client still gets `snapshot`.
  - `closing a client releases its subscriptions` — subscribe, close, then trigger a transcript change; assert nothing is sent to the closed client and the internal subscription map size is 0 (expose `hub.clientCount()` for the test).
  - `data dir with non-ASCII and spaces works` — dataDir `path.join(tmp, 'Şükrü Öz')`; settings save + reload round-trips through `app.db`, daily-tokens file created.
  - `default settings: language 'en', statuslineBridge false, projectsRoot ''`.
- [ ] **Step 3: Run** `npx vitest run core/test/hub.test.ts core/test/db.test.ts` — Expected: FAIL (`CoreHub` / `openAppDb` not defined).
- [ ] **Step 4: Implement `openAppDb`, switch settings persistence to it, then implement `CoreHub`** by extracting the non-HTTP parts of v1 `startServer` (`broadcast`, `stream`, `page`, `lowerBound`, `receive`, tick, poller wiring). Wrap the whole message handler in try/catch (log, never rethrow). Bridge: install only when `settings.statuslineBridge` becomes `true` and `start()` has resolved; uninstall when it becomes `false` and in `stop()` when owner (reuse `installBridge/uninstallBridge`). Remove v1 static file serving, port 4317 and `EADDRINUSE` handling. The 4 MiB `bufferedAmount` guard is dropped (MessagePort has none).
- [ ] **Step 5: Run** `npx vitest run` and `npx tsc -p tsconfig.json --noEmit` — Expected: PASS, no errors.
- [ ] **Step 6: Commit** `feat(core): transport-agnostic CoreHub replaces HTTP/WS server`.

### Task 3: Windows Job Object (kill on close)

**Files:**
- Create: `core/src/process/job.ts`, `core/src/process/jobWin32.ts`, `core/test/job.test.ts`
- Modify: `package.json` (add `koffi@3.3.8`)

**Interfaces:**
- Produces:
  ```ts
  // core/src/process/job.ts
  export interface ProcessJob {
    assign(pid: number): void;   // throws on failure with the Win32 error code in the message
    terminate(): void;           // kills every process in the job, then closes the handle (job is unusable afterwards)
    close(): void;               // closing the last handle kills all members (KILL_ON_JOB_CLOSE)
  }
  export function createProcessJob(): ProcessJob; // win32 → jobWin32; other platforms → no-op object
  ```
- Win32 values: `CreateJobObjectW(NULL, NULL)`; `SetInformationJobObject(h, 9 /*JobObjectExtendedLimitInformation*/, &info, sizeof)` with `BasicLimitInformation.LimitFlags = 0x2000 /*JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE*/`; `OpenProcess(0x0101 /*PROCESS_SET_QUOTA|PROCESS_TERMINATE*/, false, pid)` + `AssignProcessToJobObject`; `TerminateJobObject(h, 1)`; `CloseHandle`. Define `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` with koffi structs for x64 layout.
- Design: main assigns the **core utilityProcess** to the job; every CLI core spawns later inherits the job automatically (nested jobs, Windows 8+), so there is no spawn-then-assign race for CLI children.

- [ ] **Step 1: Write tests** (all `it.runIf(win32)`):
  - `closing the job kills an assigned child` — spawn `node -e "setInterval(()=>{},1e3)"`, assign, `close()`, assert child `exit` within 3000 ms.
  - `grandchildren spawned after assignment die too` — child script spawns a grandchild and prints its pid; assign child before it spawns (child waits for a stdin line), close, assert grandchild pid no longer exists (`process.kill(pid, 0)` throws `ESRCH`).
  - `terminate kills members` — same as first, with `terminate()`.
  - `assign to a dead pid throws with an error code`.
  - `non-win32 returns a no-op job` — `it.runIf(process.platform !== 'win32')`.
- [ ] **Step 2: Run** `npx vitest run core/test/job.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `job.ts` + `jobWin32.ts` (koffi, lazy-loaded so non-win32 never loads kernel32).
- [ ] **Step 4: Run** the test again — Expected: PASS. Then `npx vitest run` — all PASS.
- [ ] **Step 5: Commit** `feat(core): kill-on-close Windows Job Object`.

### Task 4: Core utilityProcess entry

**Files:**
- Create: `core/src/main.ts`, `core/src/portClient.ts`, `core/test/portClient.test.ts`, `shared/coreControl.ts`

**Interfaces:**
- Produces:
  ```ts
  // shared/coreControl.ts — main → core control messages over process.parentPort
  export type CoreControl = { type: 'connect' } | { type: 'shutdown' };
  export type CoreStatus = { type: 'ready' } | { type: 'stopped' };   // core → main
  // core/src/portClient.ts
  export interface PortLike {               // structural subset of Electron MessagePortMain
    postMessage(msg: unknown): void;
    on(ev: 'message', cb: (e: { data: unknown }) => void): void;
    on(ev: 'close', cb: () => void): void;
    start(): void;
  }
  export function portClient(port: PortLike): CoreClient;
  ```
- `core/src/main.ts`: reads `--data-dir=<path>` and optional `--home=<path>` (default `os.homedir()`) from `process.argv`; uses the global `process.parentPort` (typed locally with a minimal interface, no `electron` import); creates `CoreHub`, `await start()`, posts `{type:'ready'}`; on `{type:'connect'}` with `e.ports[0]` → `hub.attach(portClient(port))`; on `{type:'shutdown'}` → `await hub.stop()`, post `{type:'stopped'}`, `process.exit(0)`.

- [ ] **Step 1: Write `portClient.test.ts`** with a fake `PortLike` (EventEmitter): `send posts the message`, `incoming data reaches onMessage`, `port close fires onClose`, `start() is called once`.
- [ ] **Step 2: Run** — Expected: FAIL. **Step 3: Implement** `portClient.ts`, `main.ts`, `shared/coreControl.ts`. **Step 4: Run** `npx vitest run` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): utilityProcess entry and MessagePort client`.

### Task 5: Electron main, preload and build

**Files:**
- Create: `electron.vite.config.ts`, `app/main/index.ts`, `app/main/coreProcess.ts`, `app/main/window.ts`, `app/preload/index.ts`, `ui/src/env.d.ts`
- Modify: `package.json` (add `electron@45.5.0`, `electron-vite@6.0.0`; `"main": "out/main/index.js"`; scripts `dev: electron-vite dev`, `build: electron-vite build`, `start: electron-vite preview`), `ui/index.html` (CSP), remove `vite.config.ts` if fully replaced

**Interfaces:**
- Consumes: `createProcessJob()` (Task 3), `CoreControl`/`CoreStatus` (Task 4), `APP_NAME` (Task 1).
- Produces (preload → renderer, `contextBridge.exposeInMainWorld('core', …)`):
  ```ts
  // ui/src/env.d.ts
  interface CoreBridge {
    send(msg: ClientMsg): void;
    onMessage(cb: (msg: ServerMsg) => void): () => void;   // returns unsubscribe
    onConnection(cb: (connected: boolean) => void): () => void;
  }
  interface Window { core: CoreBridge }
  ```
- Build: electron-vite main config with two inputs `index: app/main/index.ts` and `core: core/src/main.ts` (→ `out/main/core.js`); preload output format `cjs` (`out/preload/index.cjs`); renderer root `ui`.
- `coreProcess.ts`: `startCore(dataDir): CoreHandle` → forks `utilityProcess.fork(path.join(__dirname, 'core.js'), ['--data-dir=' + dataDir], { serviceName: 'core' })`, assigns `child.pid` to the job right after spawn, resolves when `{type:'ready'}` arrives. `CoreHandle.connect(port)`, `CoreHandle.shutdown(timeoutMs = 8000)`: post `shutdown`, wait for `exit`, else `job.terminate()`. On unexpected `exit`: `job.terminate()` (kills orphaned CLIs), create a new job, restart core **once**; a second crash within 60 s shows an error dialog and stops retrying.
- `window.ts`: `BrowserWindow` with `webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true }`; `setWindowOpenHandler(() => ({ action: 'deny' }))`; `will-navigate` → `preventDefault()`. On every `did-finish-load`: new `MessageChannelMain`, `port1` → core (`connect`), `port2` → `webContents.postMessage('core-port', null, [port2])`.
- `index.ts`: `app.setName(APP_NAME)`; `app.requestSingleInstanceLock()` (second instance focuses the first window and quits); `before-quit` → `preventDefault()` once, `await core.shutdown()`, then `app.exit(0)`.
- `ui/index.html` CSP: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'`.

- [ ] **Step 1: Implement** the files above (no unit tests here; Electron wiring is covered by Task 9 e2e).
- [ ] **Step 2: Verify the build:** `npm run build` — Expected: `out/main/index.js`, `out/main/core.js`, `out/preload/index.cjs`, `out/renderer/index.html` exist.
- [ ] **Step 3: Verify `node:sqlite` inside the utilityProcess:** `npm run start` — Expected: window opens and shows sessions; core stderr has no `ERR_UNKNOWN_BUILTIN_MODULE` (core opens `app.db` at startup, so a missing `node:sqlite` fails here). If `node:sqlite` is unavailable in Electron 45's Node, the implementer stops and reports; the manager picks the alternative (spec §6.10: e.g. `better-sqlite3` rebuilt for Electron behind the same `core/src/util/sqlite.ts` API), records the choice in `CONST.md`, and re-runs this step.
- [ ] **Step 4: Commit** `feat(app): Electron main, sandboxed preload and core lifecycle`.

### Task 6: Renderer transport over `window.core`

**Files:**
- Rename/modify: `ui/src/ws.ts` → `ui/src/coreStore.ts`, `ui/src/ws.test.ts` → `ui/src/coreStore.test.ts`
- Modify: every importer of `./ws` (`App.tsx`, `Terminal.tsx`, components)

**Interfaces:**
- Produces:
  ```ts
  export interface Transport {
    send(msg: ClientMsg): void;
    onMessage(cb: (msg: ServerMsg) => void): () => void;
    onConnection(cb: (connected: boolean) => void): () => void;
  }
  export function createCoreStore(transport: Transport): CoreStore; // same state shape and reducers as v1 DashState minus latencyMs
  export function useCore(): DashState;                             // binds to window.core in the app
  ```
- `latencyMs` is removed from `DashState` and from `Sidebar` props (it measured WS round-trip; no meaning over MessagePort). Reconnect/backoff logic is removed; connection state comes from `onConnection`.

- [ ] **Step 1: Port `ws.test.ts` to `coreStore.test.ts`** with a fake `Transport`; keep every reducer case (snapshot, upsert session/agent, sessionRemoved, limits, conv reset/older/append, diff, daily, settings). Add `connection false keeps last snapshot data but marks connected=false`.
- [ ] **Step 2: Run** — Expected: FAIL. **Step 3: Implement**. **Step 4: Run** `npx vitest run ui` and `npx tsc -p tsconfig.json --noEmit` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): core store over preload transport`.

### Task 7: Opt-in statusline bridge in Settings

**Files:**
- Modify: `ui/src/components/Settings.tsx`, `ui/src/components/Settings.test.tsx`

**Interfaces:**
- Consumes: `ServerSettings.statuslineBridge` (Task 2); hub install/uninstall behaviour (Task 2).

- [ ] **Step 1: Write tests:** `bridge toggle is off by default`; `turning it on shows a confirmation naming ~/.claude/statusline.ps1 and the backup location, and sends settings only after confirm`; `cancel leaves it off and sends nothing`; `turning it off sends statuslineBridge:false without confirmation`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** with new keys in `ui/src/i18n/en.ts` and `tr.ts` (Task 8 runs before this task; execution order is 1–6, 8, 7, 9, 10). **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(ui): opt-in Claude statusline bridge with confirmation`.

### Task 8: i18n (English default, Turkish)

**Files:**
- Create: `ui/src/i18n/en.ts`, `ui/src/i18n/tr.ts`, `ui/src/i18n/index.ts`, `ui/src/i18n/i18n.test.ts`
- Modify: every component in `ui/src/components` and `ui/src/App.tsx` (replace v1 Turkish literals), `Settings.tsx` (language select)

**Interfaces:**
- Produces:
  ```ts
  export const en = { /* key: 'English text' */ } as const;   // source of truth for keys
  export type MessageKey = keyof typeof en;
  export const tr: Record<MessageKey, string>;               // missing key = compile error
  export function translate(lang: 'en' | 'tr', key: MessageKey, vars?: Record<string, string | number>): string; // '{name}' placeholders
  export function useT(): (key: MessageKey, vars?: Record<string, string | number>) => string; // reads settings.language, falls back to 'en'
  ```
- No new dependency (own ~40-line module).

- [ ] **Step 1: Write tests:** `translate replaces {placeholders}`; `app renders English when settings.language is missing or 'en'`; `app renders Turkish when 'tr'`; `no hardcoded Turkish text in components` — scans `ui/src/components/*.tsx` and `ui/src/App.tsx` for `/[ğüşıöçĞÜŞİÖÇ]/` outside comments and fails listing file:line.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** and migrate all strings (v1 Turkish text moves into `tr.ts`; write natural English for `en.ts`). Update existing component tests that assert Turkish text to assert the English default. **Step 4: Run** `npx vitest run` — PASS.
- [ ] **Step 5: Commit** `feat(ui): English/Turkish i18n with English default`.

### Task 9: End-to-end smoke tests (Playwright + Electron)

**Files:**
- Create: `e2e/app.spec.ts`, `e2e/fixtureHome.ts`, `playwright.config.ts`
- Modify: `package.json` (add `@playwright/test@1.65.1`; script `e2e: electron-vite build && playwright test`), `app/main/coreProcess.ts` (only when `process.env.AD_E2E === '1'`: pass `--home=${process.env.AD_E2E_HOME}` to core and expose the core pid via `globalThis.__corePid`)

**Interfaces:**
- Consumes: built app (`out/main/index.js`), v1 fixtures in `core/test/fixtures` and `core/test/helpers/agyFixture.ts`.
- `fixtureHome.ts`: `makeFixtureHome(): Promise<string>` — temp dir with one Claude session, one Codex rollout and one agy conversation (reusing the fixture builders), plus a temp userData via `--user-data-dir`.

- [ ] **Step 1: Write tests:**
  - `window opens and shows limits bar plus the three fixture sessions` (agy session visible proves `node:sqlite` works in core).
  - `empty home shows every limit as —` (Review Focus 1).
  - `reload keeps the same core pid and shows a snapshot again` (Review Focus 3) — read core pid via `app.evaluate(({ app }) => …)` exposing it from main only under `AD_E2E`.
  - `killing core restarts it and the window reconnects` (Review Focus 4) — `process.kill(corePid)`, wait for a new pid and the snapshot.
  - `closing the app leaves no core process` — after `app.close()`, `process.kill(corePid, 0)` throws `ESRCH`.
  - `second instance does not start a second core`.
  - `no console errors on startup` (collect `page.on('console')` errors).
- [ ] **Step 2: Run** `npm run e2e` — Expected: all PASS.
- [ ] **Step 3: Commit** `test: electron e2e smoke suite`.

### Task 10: agy resume probe (research, no product code)

**Files:**
- Create: `core/scripts/probe-agy-resume.ts`, `docs/superpowers/research/2026-11-30-agy-resume-probe.md`
- Modify: `package.json` (add `@agentclientprotocol/sdk` at exact current version, devDependency for now)

Answers spec §9a.3 steps 1–2 before phase 3 depends on them.

- [ ] **Step 1: Write the probe:** spawn `agy acp` (stdio), `ClientSideConnection.initialize({ protocolVersion, clientCapabilities: {} })`, record `agentCapabilities` (especially `loadSession`) and `agy --version`. If `loadSession` is true: `session/new` in a temp dir, one tiny prompt ("reply with OK"), close, restart `agy acp`, `session/load` with that id, send "what did I ask before?", record whether history is present. Separately: run `agy --conversation <id> --input-format stream-json --output-format stream-json` with one stream-json user message and record whether it continues the same conversation. Never print auth files or tokens; log only protocol message types and the two answers.
- [ ] **Step 2: Run** `npx tsx core/scripts/probe-agy-resume.ts` (uses a few agy requests of quota).
- [ ] **Step 3: Write the results** to the research doc: agy version, `loadSession` yes/no, `session/load` restores history yes/no, `--conversation` + stream-json works yes/no, raw message type sequence, and which §9a.3 path phase 3 must use.
- [ ] **Step 4: Commit** `docs: agy resume probe results`.

---

## Phase map (later plans)

Phase 2 Claude control · 3 Codex + agy control · 4 workspace tabs + handoff · 5 MCP + roles + spawn approval · 6 docking layout · 7 office scene · 8 office editor + assets · 9 terminal, wizard, notifications, polish · 10 distribution. Each gets its own plan after the previous phase ships, so it can build on real interfaces instead of guesses.
