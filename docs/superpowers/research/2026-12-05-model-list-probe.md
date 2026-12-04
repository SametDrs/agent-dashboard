# Model list sources (probe, 2026-12-05)

Phase 6.5 Task 2. Question: where can New session get a model list for each provider without side effects?

## Method

`npx tsx core/scripts/probe-model-list.ts <claude|codex|agy>` on Windows with the real CLIs (Claude Code, Codex 0.172.0, agy). Each run:

1. Creates a fresh cwd under `os.tmpdir()`.
2. Lists names and mtimes (never contents) of the provider's conversation folders before the probe: `~/.claude/projects/` (all slugs plus the temp-cwd slug), `~/.codex/sessions/<today>/`, `~/.gemini/antigravity-cli/conversations/`.
3. Probes with a 15 s timeout and kills the process tree as soon as the list arrives.
4. Lists the same folders again after 1 s and diffs them.

Call sequences:

- Codex: `codex app-server`, `initialize` → `initialized` → `model/list` (all pages).
- Claude: `claude -p --input-format stream-json --output-format stream-json --verbose`, `initialize` control request, read `models[]` from the control response, close stdin.
- agy: `agy acp`, `initialize` → `session/new { cwd, mcpServers: [] }`. `agy --help` and `agy acp --help` were searched for a model list command.

## Results

| Provider | Time to list | Models | Efforts | Default | Files left behind |
|---|---|---|---|---|---|
| Codex | 146 ms | 8 (`gpt-6.2-sol`, `gpt-6.2-astra`, ...) | per model, `low..ultra` | `gpt-6.2-sol` (`isDefault`) | none |
| Claude | 1200 ms | 14 (`default`, `opus`, `sonnet`, `fable`, `haiku`, ...) | per model, `low..max` | `claude-opus-5-5` | none |
| agy | 3099 ms | 20 (`gemini-4-neon-high`, ...; effort is the id suffix) | `low..xhigh` | `gemini-4-neon-high` | one new conversation: `<id>.db`, `-shm`, `-wal` |

- agy: `--help` and `acp --help` show no model list command. The list exists only in the `session/new` result (`models`, next to `_meta`, `configOptions`, `modes`, `sessionId`), and `session/new` creates a conversation database that the agy reader would list as a session.
- The conversation file the agy probe created was left in place, as the plan requires. Samet decides whether to delete it.

## Decision

Rule (plan Task 2 Step 4): a provider gets a live probe only if it left no new file and the list arrived within 10 s.

| Provider | `probe` | Source order |
|---|---|---|
| Codex | `codex-model-list` | live → cache → none |
| Claude | `claude-initialize` | live → cache → static (`opus`, `sonnet`, `haiku`) |
| agy | `null` | cache (from the last session's `init` models) → none |
