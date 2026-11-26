# Agent Dashboard — Handoff (2026-11-26)

Plan: `docs/superpowers/plans/2026-11-26-agent-dashboard.md` (13 tasks). Spec: `docs/superpowers/specs/2026-11-26-agent-dashboard-design.md`.
Workflow: duo-orchestration (Claude + Codex, cross-family review, critical swap rule).

## Done (90 tests passed, 1 skipped (symlink privilege), tsc clean)
| Task | Commit | Writer / reviewer |
|---|---|---|
| T1 scaffold | e852f0d | — |
| T2 agy reader | 842c8f9 | review fixes 2f5b4e8 |
| T3 claude reader | b3ef6d4 | review fixes 2f5b4e8 (Codex review → Claude coder fix) |
| T4 codex reader | 19d6811 | Claude review → Codex fix 2cbc9b9 |
| T5 statusline bridge | d176bd3 | Astra xhigh; reviewer-critical found 7 issues → coder-critical (Opus) fix fb1fe7d |
| T6 agy usage poller | 79e05c2 | Sol high |

## Next
0. Status 2026-11-26 19:10: T1–T12 done and pushed (56a5d15; 201 passed, 1 skipped, tsc clean, build ok).
   - UI changes after user review (1ac0b98): ended sessions hidden, no 'Aktif oturumlar' heading, `projectsRoot` setting (default ~/Desktop/projects) filters sessions/agents, themed scrollbars, overflow-safe agent cards.
   - T12 (40e74d2) + Sonnet review fixes (56a5d15): `older` now carries optional `requestId` echoed in `conv`.
   - OPEN: user reported "terminal, mini mod, ayarlar açılmıyor" but has not re-tested with a fresh build + Ctrl+F5. Headless Edge repro with real CDP input on current build: settings (button, `,`, Esc) and terminal (agent card click) WORK; mini mode does NOT open — `documentPictureInPicture.requestWindow` never settles in headless and there is no fallback. Fix: add ~3 s timeout → in-page fallback. Repro script: scratchpad `repro.mts` (starts server with installBridge:false on port 4399, Edge --remote-debugging-port=9333).
   - Next: ask user to rebuild, Ctrl+F5, report browser/console errors; then fix mini timeout; then T13.
   Known agy reader limit: a same-length payload edit is detected only if another signature field changes.
1. T5 closed: Astra review of fb1fe7d → user chose to fix stale-lock race, uninstall lock and reader filter (Opus fix + manager fix for final-attempt 'busy'); rest documented below.
2. T7 linking → T8 store/status machine → T9 daily tokens → T10 watcher/WS/lifecycle (Astra xhigh + reviewer-critical) → T11 web shell (1:1 from referans/mockup.html) → T12 terminal/settings/chart/sounds/mini → T13 E2E + README.
3. Phase-end batched cross-family review.

## Contracts for T10 (must follow)
- Install bridge only AFTER the port bind succeeds. On EADDRINUSE do NOT uninstall (would kill another instance's bridge).
- `installBridge` returns `{installed, owner}`; uninstall only if `owner`. `uninstallBridge` may return `'not-owner'`.
- Read only `*.json` from the statusline outDir (`isStatuslineSnapshot`).

## Statusline restore (T13, user requirement)
- Real `~/.claude/statusline.ps1` currently has NO agent-dashboard block (verified grep count 0 on 2026-11-26).
- At the end: restore and verify byte-identical (`fc /b` vs backup), delete the backup only after that.
- Tests must never touch the real file.

## Known bridge limitations (accepted 2026-11-26, Astra review of fb1fe7d)
Accepted as edge cases for a single-user local tool; revisit only if they bite.
- Two separate checkouts use separate locks for the same `statusline.ps1` → both can claim ownership (statusline.ts ~262).
- Foreign-owner liveness checks PID only; Windows PID reuse can block install/recovery until that process exits (~209).
- BOM-less script embeds the outDir path as raw UTF-8; non-ASCII paths may break under PowerShell 5.1 legacy code page (~35).
- Marker detection also matches marker lines inside PowerShell here-strings (~57).
- An editor save between the expected-byte check and rename can be overwritten on uninstall (~121).

Open findings from the Astra review of the lock-takeover fix (deferred by user to phase-end review; consider replacing the file lock with port-based single-instance + unbridge-only lock):
- removeStaleLock: a claimant paused >5s between `wx` claim create and PID write can be skipped → two contenders may both take over (~243).
- releaseLock: two concurrent uninstalls in one process can both see `self`; the second unlink may delete another process's fresh lock (~281).
- Eight claimants crashing mid-takeover exhaust `maxClaimGenerations` → uninstall returns `not-owner` forever (~236).
- Crash after stale-lock delete but before claim cleanup leaves the claim file on disk (~253).

## T10 notes (2026-11-26)
- WS protocol: `conv` ServerMsg has `reset: boolean` — `true` = replace the client's lines (subscribe or in-place agy rewrite), `older` reply = prepend, otherwise append. T12 client MUST handle it; a reset drops older pages the client loaded.
- WS Origin allowlist is exactly `http://127.0.0.1:<port>` and `http://localhost:<port>`. When T11 adds a Vite dev proxy for `/ws`, add `http://localhost:5173` (dev only).
- Signals SIGINT/SIGTERM/SIGHUP/SIGBREAK shut down; second signal or 8 s timeout forces exit(1). Tests that emit signals must mock `process.exit`.
- Deferred findings (Astra review of the T10 fix; revisit at phase end):
  - startServer calls process.exit after its own cleanup; two in-process instances on different ports could kill each other's cleanup (index.ts ~295). Port is fixed 4317 in practice.
  - `older` requests carry no reset generation; a reset + many appends between client request and server handling can skip lines (index.ts ~206). Handle in T12 client (e.g. drop `older` replies after a reset).
  - Origin parsing accepts allowed origin followed by a path (index.ts ~235).
  - Lowercased realpath entry check can conflate files in case-sensitive Windows dirs (index.ts ~313).

## Gotchas
- `node:sqlite` must be imported via `server/src/util/sqlite.ts` (vitest strips `node:`).
- `codex exec resume` runs read-only → do fixes with a fresh `-s workspace-write` call.
- Call `agy -p "/usage"` via PowerShell/execFile, never Git Bash (path mangling).
- agy usage percentages are REMAINING; 1970 reset → null; no Argon line → null.
- Verify command: `{ npx vitest run server/test && npx tsc --noEmit -p .; }`.
