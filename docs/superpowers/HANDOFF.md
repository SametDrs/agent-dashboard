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
1. **Astra high (ro) review of fb1fe7d** (critical swap rule; one swap used — if still failing, tell the user).
   Files: server/src/bridge/statusline.ts, scripts/unbridge.ts, server/test/bridge.test.ts.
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

## Gotchas
- `node:sqlite` must be imported via `server/src/util/sqlite.ts` (vitest strips `node:`).
- `codex exec resume` runs read-only → do fixes with a fresh `-s workspace-write` call.
- Call `agy -p "/usage"` via PowerShell/execFile, never Git Bash (path mangling).
- agy usage percentages are REMAINING; 1970 reset → null; no Argon line → null.
- Verify command: `{ npx vitest run server/test && npx tsc --noEmit -p .; }`.
