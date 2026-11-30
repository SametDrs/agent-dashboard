# BACKLOGLOG — work log

Newest first. One entry per finished task: date, task, commit, writer/reviewer, tests, notes.

## 2026-11-30 — Repo cleanup and project files

- Removed the v1 handoff (`docs/superpowers/HANDOFF.md`) and the finished v1 plan. Their open items moved to `BACKLOG.md`, and their gotchas to `CONST.md`.
- Added `CLAUDE.md`, `CONST.md`, `BACKLOG.md`, `BACKLOGLOG.md`.
- Verified that the live `~/.claude/statusline.ps1` has no agent-dashboard block and matches the v1 backup byte for byte.

## 2026-11-30 — v2 design and phase 1 plan

- v2 design approved: `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md` (d21ebad, approved in 56504c4).
- Office asset license survey: `docs/superpowers/research/2026-11-30-office-assets.md`. Recommendation: Kenney Roguelike Indoors + 2dpig Pixel Office (CC0); sit/typing animations must be drawn by us.
- Phase 1 plan written: `docs/superpowers/plans/2026-11-30-v2-phase1-skeleton.md` (56504c4).

## 2026-11-26 — v1 shipped (T1–T12)

- Read-only web dashboard: Claude/Codex/agy readers, statusline bridge, agy usage poller, linking, store/status machine, daily tokens, watcher + WS server, web shell, terminal/settings/chart/sounds/mini mode.
- Last v1 commit: 0bfa8f4. 201 tests passed, 1 skipped (symlink privilege), tsc clean.
- Not done in v1: T13 (E2E + README), and the mini mode fallback. Mini mode is dropped in v2; E2E is phase 1 Task 9.
