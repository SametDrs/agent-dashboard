# BACKLOG — where we are

## Now

- Phase 1 (skeleton) has not started. Next: Task 1 in `docs/superpowers/plans/2026-11-30-v2-phase1-skeleton.md`.
- Task order: 1, 2, 3, 4, 5, 6, 8, 7, 9, 10.
- Blockers: none.

## Phase 1 tasks

- [ ] 1 Restructure into `core/`, `ui/`, `shared/`, `app/`; drop mini mode
- [ ] 2 `CoreHub` + SQLite `app.db` settings (replaces HTTP/WS server)
- [ ] 3 Windows Job Object (kill on close)
- [ ] 4 Core utilityProcess entry + MessagePort client
- [ ] 5 Electron main, sandboxed preload, core lifecycle
- [ ] 6 Renderer transport over `window.core`
- [ ] 8 i18n (English default, Turkish)
- [ ] 7 Opt-in statusline bridge in Settings
- [ ] 9 Electron e2e smoke tests (Playwright)
- [ ] 10 agy resume probe (research doc)

## Later phases (each needs its own plan first)

2 Claude control · 3 Codex + agy control · 4 workspace tabs + hand-off · 5 MCP + roles + approval modes · 6 docking layout · 7 office scene · 8 office editor + assets · 9 terminal, wizard, notifications, polish · 10 distribution.

## Deferred from v1 (revisit while porting)

Statusline bridge edge cases (`server/src/bridge/statusline.ts`), accepted for v1:
- Two checkouts use separate locks for the same `statusline.ps1`, so both can claim ownership.
- The foreign-owner liveness check uses only the PID; Windows PID reuse can block install or recovery.
- A BOM-less script embeds the outDir as raw UTF-8; non-ASCII paths may break under the PowerShell 5.1 legacy code page.
- Marker detection also matches marker lines inside PowerShell here-strings.
- An editor save between the expected-byte check and the rename can be overwritten on uninstall.
- Lock takeover races (stale-lock skip, concurrent release, claim-generation exhaustion, leftover claim file). Option: replace the file lock with single-instance (Electron lock) + an unbridge-only lock.

Obsolete after phase 1 Task 2 (the WS server is removed): WS Origin parsing, port 4317 `EADDRINUSE` handling, two in-process servers calling `process.exit`.

Still relevant for `CoreHub` and the store:
- `older` page requests carry no reset generation; a reset plus many appends between request and handling can skip lines. The client should drop `older` replies that arrive after a reset.
- A same-length agy payload edit is detected only if another signature field changes.
