# agent-dashboard — agent guide

Desktop app (Electron + TypeScript) to run Claude Code, Codex and Antigravity (`agy`) from one window: chat, approvals, sessions, cross-provider subagent tree, limits, layouts, a 2D pixel office. v1 was a read-only web dashboard; **v2 is in progress on branch `v2`**.

## Read first (every session)

1. `CONST.md` — fixed facts: name, stack, versions, contracts. Do not contradict it.
2. `BACKLOG.md` — where work stopped and what is next.
3. The spec and the current phase plan:
   - Spec: `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md`
   - Plan: `docs/superpowers/plans/2026-12-05-v2-phase-9.md` (phase 9: terminal, wizard, notifications, polish; done). Phases 1-8 and the visual design phase are in the same folder, done; phase 10 (distribution) plan: `docs/superpowers/plans/2026-12-05-v2-phase-10-distribution.md`, on hold until Samet's smokes

## Project map

Layout after phase 1 Task 5.

- `core/src/` — headless core
  - `hub.ts` — `CoreHub` + `CoreClient`: transport-agnostic message hub (no sockets)
  - `main.ts` — utilityProcess entry (`--data-dir`, `--home`; parentPort `connect`/`shutdown`)
  - `portClient.ts` — `portClient(port)`: MessagePort → `CoreClient`
  - `db.ts` — `openAppDb`: SQLite `app.db` (settings table, `user_version` migrations)
  - `process/` — `job.ts` (`ProcessJob`, `createProcessJob`), `jobWin32.ts` (koffi kill-on-close Job Object, lazy-loaded)
  - `watcher.ts`, `store.ts`, `linking.ts`, `daily.ts`, `settings.ts` (persists via `AppDb`), `paths.ts`, `agyUsage.ts`
  - `providers/` — `types.ts` (`ProviderAdapter`, `ProviderSession`, `AdapterEvent`, `NeedsRestartError`), `capabilities.ts` (`PROVIDER_CAPABILITIES`, `KNOWN_EFFORTS`), `resolveBinary.ts` (Claude, Codex and agy executable resolution), `ndjson.ts` (UTF-8-safe line reader), `jsonrpc.ts` (bidirectional Codex and agy `RpcPeer`), `claude/protocol.ts` (zod schemas, `parseClaudeOut`, stdin encoders), `claude/adapter.ts` (`createClaudeAdapter`: spawn, approvals, control requests, close/kill)
  - `providers/codex/generated/` — `npm run gen:codex` output (Codex 0.172.0 protocol types); never edit by hand
  - `sessions/` — `repo.ts` (`createSessionRepo`: controlled sessions and chat items in `app.db`)
  - `readers/` — `claude`, `codex`, `agy`, `model`, `statusline`
  - `bridge/statusline.ts` — opt-in Claude statusline bridge (install, uninstall, byte-identical restore)
  - `layouts/` — `repo.ts`, `schema.ts` (named layouts and `layout.current` in `app.db`)
  - `office/` — `repo.ts`, `schema.ts` (per-workspace office layouts in `office_layouts`, `officeLayoutSchema`)
  - `sessions/` — `repo.ts` (controlled sessions + chat items in `app.db`), `manager.ts` (`SessionManager`: status machine, lazy resume, approvals, delta coalescing), `clientMsg.ts` (zod schemas for ctl/chat client messages)
  - `util/` — `jsonlTail`, `protobuf`, `sqlite` (the only `node:sqlite` entry), `workspace`
  - `terminal/` — `pty.ts` (`loadPty`, the only `node-pty` import), `manager.ts` (`createTerminalManager`: open, attach, replay ring, close/closeAll), `shell.ts` (`resolveShell`)
  - `onboarding/` — `cliSetup.ts` (frozen `CLI_SETUP` table: version, status, install, login), `detect.ts` (`detectCli`), `searchPath.ts`
- `core/test/` — Vitest suites and protocol fixtures. `helpers/fakeClaude.mjs` replays `fixtures/claude-stream/`. `helpers/fakeJsonRpc.mjs` replays `fixtures/codex-app-server/` and `fixtures/agy-acp/`. `boundary.test.ts` checks core import boundaries and `acpTypeOnly.test.ts` guards type-only ACP SDK imports.
- `core/scripts/unbridge.ts` — restores the statusline from backup
- `core/scripts/` — also probes (`probe-claude-stream`, `probe-codex-app-server`, `probe-agy-resume`), `redact-fixture.ts <raw> <out> [claude|codex|agy]` (+ `redactStream.ts`), `synth-codex-fixtures.ts` (synthetic Codex turn fixtures); `probe-agy-acp`; fixtures in `core/test/fixtures/{claude-stream,codex-app-server,agy-acp}/`
- `e2e/` — Playwright + Electron smoke tests (`app.spec.ts`, `design.spec.ts` themes/rail/focus/workspace menu, `fixtureHome.ts`); config in `playwright.config.ts`; run by `npm run e2e`, excluded from vitest
  - `AD_E2E=1` enables main-process test hooks (`AD_E2E_HOME`, `AD_E2E_CLAUDE_COMMAND` → core `--claude-command`, `AD_E2E_ONBOARDING=1` keeps the wizard, `globalThis.__corePid`, `__coreSnapshot`, `__adForceBackground`, `__adNotifications`, `__adTray`, `__adClickNotification`)
  - phase 9 specs: `terminal.spec.ts`, `setup.spec.ts`, `notifications.spec.ts` (reuse `e2e/shots/launch.ts` `launchApp`)
- `e2e/shots/` — screenshot scenes, isolated Electron launch, and PNG/index checks; config in `playwright.shots.config.ts`, output in `shots/`
- `ui/src/` — React 18 renderer: `App.tsx`, `coreStore.ts` (state store over `window.core`), `i18n/` (en/tr dictionaries, `useT`), `components/`, `sound.ts`, `mascots`, `styles.css`
  - theme: `theme/` (`tokens.ts` the only token source, generated `tokens.css`, `applyTheme` (`useAppliedTheme`, `cachedTheme`), `useMediaQuery` (`NARROW_QUERY`, `SHORT_QUERY`), `cssAudit` (raw color, font, mono, outline and radius audits)); shared primitives in `components/ui/` (`State.tsx`: `EmptyState`, `ErrorNote`)
  - controlled sessions: `components/NewSession`, `ChatView` (+ `ChatItems`), `Composer`, `BypassConfirm`, `ApprovalCard`; `coreStore` has `controlled`, `chat`, `request()`
  - roles and child agents: `components/RoleSettings`, `RoleLauncher`, `ChildAgentTree`; `coreStore` tracks `roles` and `agentRuns`
  - office: `components/panels/OfficePanel`, `office/` (`atlas` + `assets/`, `furniture`, `floor`, `layout` (`templateLayout`, `buildFloor`, `validateLayout`), `seats`, `sim`, `render`, `actors`, `prefs`, `FloorStrip`; editor: `editModel` (pure reducer, undo/redo), `editorState` (drafts), `OfficeEditor`, `EditorInspector` (+ hidden `FurnitureList`))
  - terminal and setup: `components/term/` (`TermView`, `xtermTheme`), `components/panels/TerminalPanel`, `components/setup/` (`SetupWizard`, `ProviderSetupCard`); `notify.ts` (`planNotifications`, `trayState`)
  - layouts: `layout/` (`DockHost` dockview host with portals, `DockContext`/`usePanelVisible`, `panels`, `templates`, `sanitize`, `persist`), `components/panels/` (Chat, Diff, Agents, Limits, Placeholder), `components/LayoutMenu`, `components/approvalState` (approval drafts above the dock)
- `app/main/` — Electron main: `index.ts` (single instance, quit flow), `coreProcess.ts` (utilityProcess + Job Object, one restart), `window.ts` (sandboxed window, new MessageChannel per load)
- `app/main/pickFolder.ts` — `pick-folder` IPC handler (top-frame check)
- `app/main/notify.ts` (OS notifications: foreground check, repeat and burst limits), `app/main/tray.ts` (tray icon, badge, Show/Quit); icons from `scripts/gen-tray-icons.mjs` (`npm run tray:icons`)
- `app/preload/index.ts` — builds to CJS `out/preload/index.cjs`; exposes `window.core`
- `electron.vite.config.ts` — builds main, `core.js`, preload and renderer into `out/`
- `shared/` — `coreControl.ts` (main↔core control messages), `types.ts` (protocol types: `ServerMsg`, `ClientMsg`, settings), `appInfo.ts` (`APP_NAME`, `APP_DISPLAY_NAME`, `APP_ID`), `notifyIpc.ts` (notify/tray IPC channels and parsers)
- `referans/mockup.html` — visual reference: colors, fonts, mascot style
- `docs/superpowers/` — specs, plans, research (may be Turkish); product docs and the README are English

## Commands

- Test: `npx vitest run` (one file: `npx vitest run <path>`)
- Typecheck: `npx tsc -p tsconfig.json --noEmit`
- E2E: `npm run e2e` (builds, then runs Playwright against `out/`)
- Screenshots: `npm run shots` (builds first) or `npm run shots:only` (uses `out/`); `SHOTS_SCENES` selects scenes and `SHOTS_DIR` sets the output directory. Matrix: 1400x900, 1000x700, 760x500 in en-dark, tr-dark and en-light (light files end in `-light`); `SHOTS_THEMES=dark` (comma list) limits the themes
- Tokens: `npm run tokens` regenerates `ui/src/theme/tokens.css` from `tokens.ts` (never edit the CSS by hand)
- Build: `npm run build` (electron-vite → `out/`); run built app: `npm start`; dev: `npm run dev`
- Smoke profile: set `AGENT_DASHBOARD_USER_DATA=<dir>` to avoid touching the real userData

## Rules

- `core` never imports `electron`, `app/` or `ui/`.
- Electron security: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, typed IPC, no remote content.
- Never write CLI global config files (`~/.claude`, `~/.codex`, `~/.gemini`). The statusline bridge is opt-in and must restore the file byte-identically.
- Never open or print `.env`, tokens, keys or credential files. Test fixtures stay synthetic.
- No personal paths or user-specific defaults in code.
- No AI attribution lines in commits or PRs.
- TDD: write the failing test first, then the code.
- One commit per finished task, then push `v2`.

## After every task (same commit)

- Update `BACKLOG.md`: current phase/task, next step, blockers.
- Append to `BACKLOGLOG.md`: date, task, commit, writer/reviewer, test result, notes worth keeping.
- New fixed fact (version pin, contract, decision)? Add it to `CONST.md`.
