# agy resume probe (spec 9a.3 steps 1-2)

Date: 2026-11-30. Probe: `core/scripts/probe-agy-resume.ts` (run `npx tsx core/scripts/probe-agy-resume.ts`). Uses `@agentclientprotocol/sdk` 2.12.0 (`ndJsonStream`, `PROTOCOL_VERSION` = 1) for framing; requests are raw JSON-RPC. Temp working dir, about 4 tiny agy requests per run, no auth files read.

## Answers

| Question | Result |
|---|---|
| agy version | 1.5.20 |
| `initialize` reports `loadSession` | **yes** (`loadSession: true`; also `sessionCapabilities`: `resume`, `close`, `load`, `list`, `additionalDirectories`) |
| `session/load` restores history | **yes**. After a restart of `agy acp`, `session/load` with the old sessionId replays `user_message_chunk` + `agent_message_chunk`; a follow-up "what did I ask before?" was answered "You asked me to reply with OK." |
| `--conversation <id>` + stream-json works | **yes**, with the right input shape (see below). The ACP sessionId is the agy conversation id. Result had `num_turns: 3`, so it continued the same conversation (the model's answer text was vague, but turn count and step indexes show history). |

## Path for phase 3

Use §9a.3 step 1: ACP `session/load` (primary resume path). Step 2 (`--conversation` + stream-json) is a verified fallback, not needed as the primary path. Step 3 (handoff summary) only if both fail at runtime.

## agy `acp` details

- `initialize` `agentCapabilities`: `loadSession`, `load_session` (both true), `promptCapabilities {image:true, audio:false, embeddedContext:true}`, `sessionCapabilities {resume, close, load, list, additionalDirectories}`, `auth {logout}`, `_meta.antigravity {tier, systemPrompt.append}`.
- `session/new` params `{cwd, mcpServers: []}`; `session/prompt` params `{sessionId, prompt: [{type:'text', text}]}`; stopReason `end_turn`.
- Notifications seen: `session/update` kinds `available_commands_update`, `usage_update`, `session_info_update`, `agent_message_chunk`, and on load `user_message_chunk`.
- The agent sent no requests to the client in these runs (no permission or fs calls for trivial prompts).

## `--conversation` + stream-json details

- Command: `agy --conversation <id> --input-format stream-json --output-format stream-json` (do NOT pass `-p`: `flag needs an argument: -p`).
- Messages are keyed by `event`, not `type`. Input that works: `{"event":"user","message":{"role":"user","content":[{"type":"text","text":"..."}]}}`.
- Failures recorded: `{"type":"user",...}` gives `error: stream input message is missing the "event" field`; `{"event":"user_message",...}` gives `warning: ignoring unsupported stream input message event "user_message"` (process exits 0, no turn); `{"event":"user","message":<missing>}` gives `stream input "user" message is missing the "message" field`.
- Unknown conversation id: `error: conversation "x" not found` plus a `result` event with `status: "ERROR"`.
- Output events: `init` (conversation_id, cwd, tools), `step_update` (step_index, state ACTIVE/DONE, step_type `user_input`/`system_message`/`agent_response`, `text_delta`), `result` (`status`, `response`, `num_turns`, `usage`). stdin stays open for more turns; close stdin to end.

## Raw message type sequence (ACP)

```
A -> initialize            A <- response
A -> session/new           A <- response
A -> session/prompt        A <- session/update:available_commands_update
                           A <- session/update:usage_update
                           A <- session/update:session_info_update
                           A <- session/update:agent_message_chunk
                           A <- session/update:usage_update
                           A <- response (end_turn)
-- agy acp killed, restarted --
B -> initialize            B <- response
B -> session/load          B <- session/update:user_message_chunk
                           B <- session/update:agent_message_chunk
                           B <- response
B -> session/prompt        B <- available_commands_update, usage_update, session_info_update,
                              agent_message_chunk (x1-2), usage_update
                           B <- response
```

stream-json sequence: `init, step_update, step_update, step_update, result`.

## SDK note

`@agentclientprotocol/sdk` 2.12.0 has no `ClientSideConnection` at the package root; the stable v1 API is `ndJsonStream` plus `ClientConnection`/`ClientContext` builders (`dist/v1/stable/bindings.d.ts`). Phase 3 should read those typings before choosing; the probe used only `ndJsonStream`.
