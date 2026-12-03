# Per-session MCP probe (phase 5 Task 1)

Date: 2026-12-04. Script: `core/scripts/probe-session-mcp.ts`. Windows 11, real CLIs, disposable scratch cwd, no CLI global config written.

Server: SDK `@modelcontextprotocol/sdk` 1.32.2 Streamable HTTP on `127.0.0.1` (OS port), one route per attempt, random 32-byte bearer. Tool: `probe_echo({ value }) -> { value }`. "Verified" = the server logged an authenticated `initialize`, `tools/list` and `tools/call` on that attempt's route and the reply contained `phase5-probe`. Zero unauthenticated requests were seen in any attempt.

## Result matrix

| CLI | Version | Injection | New | Resume | Instruction hook | Marker seen (new / resume) | Tool approval request |
|---|---|---|---|---|---|---|---|
| Claude | 2.1.336 | `--mcp-config <tmp json>` with `{ type: "http", url, headers.Authorization }` | verified | verified (`--resume`, same session id) | `--append-system-prompt` | yes / no | `control_request can_use_tool` with `mcp_server { name, source }`, `tool_name`, `input`, `permission_suggestions` |
| Codex | 0.172.0 | `codex app-server -c mcp_servers.<name>.url="<url>" -c mcp_servers.<name>.bearer_token_env_var="<ENV>"`, token only in the child env | verified | verified (`thread/resume`) | `thread/start.developerInstructions` | yes / no | `mcpServer/elicitation/request` with `_meta.codex_approval_kind`, `tool_name`, `tool_params`, `requestedSchema` |
| agy | 1.5.23 | ACP `session/new.mcpServers: [{ type: "http", name, url, headers: [{ name: "Authorization", value }] }]`; same field on `session/resume` | verified | verified (`session/resume`) | `session/new.systemPrompt { mode: "append" }` (advertised as `agentCapabilities._meta.antigravity.systemPrompt.append`) | no / no | `session/request_permission` (`toolCall.kind`, `rawInput`), two options |

Charged turns: Claude 4 (haiku; strict and default variants, new + resume), Codex 2 (`gpt-6-luna`), agy 4 (default model; first run failed before any turn, see below). All within the cap.

## Findings

- **All three CLIs accept a per-session HTTP MCP server with a bearer header on both new and resumed sessions.** No stdio shim is needed. The plan's unsupported-injection fallback stays as a guard, not as an expected path.
- **Claude `--strict-mcp-config`:** the probe tool works with and without it. With the flag the CLI ignores other MCP servers from user/project config (`otherMcpServerCount: 0` in both runs here, because the scratch cwd had none). Decision for Task 4: do not pass `--strict-mcp-config`, so the user's own MCP servers keep working in controlled sessions.
- **Instructions:** Claude and Codex followed the native hook on a new session; the marker was not echoed after resume, so a resumed process cannot rely on the hook alone. agy accepted `systemPrompt` without error but the model never echoed the marker (default model), so treat the agy hook as unverified. Task 4: use the native hook on new Claude/Codex sessions, and prefix the first prompt of every resumed process and of every agy process (the plan's fallback).
- **The app's own MCP tool calls ask for approval on all three CLIs** in their ask modes (Codex even with `approvalPolicy: on-request` and a read-only sandbox). Tasks 4/6 must decide whether Dashboard tools are pre-approved per provider (Claude `--allowedTools mcp__<name>__*`; Codex/agy mechanism unverified) or shown as normal approval cards. Spawn approval itself stays in core (plan Task 6).
- **agy ACP has no `--model` flag** (`flags provided but not defined: -model`); model changes go through `session/set_model`. The id `gemini-3.8-flash-low` is rejected over ACP (`Unknown model ID`); ACP model ids come from the session's model list (the adapter already does this).
- **agy capabilities (1.5.23):** `loadSession: true`, `sessionCapabilities { resume, close, load, list, additionalDirectories, fork }`, `promptCapabilities.image: true`. `session/resume` worked, so the spec's `--conversation` stream-json fallback is not needed for MCP.
- **Deviation from the plan:** no synthetic startup/resume fixtures were recorded in this task. Task 4 builds its adapter fixtures from the shapes above.
