# Claude stream-json probe (2026-11-30)

CLI: `claude --version` = `2.1.332 (Claude Code)`, Windows, model `haiku` (resolves to `claude-haiku-5-5`), `--effort low`.
Probe: `core/scripts/probe-claude-stream.ts` (raw logs outside the repo). Redactor: `core/scripts/redact-fixture.ts`. Fixtures: `core/test/fixtures/claude-stream/*.ndjson`, every line `{"dir":"in"|"out","msg":{...}}`. Extra line kinds: `{"dir":"err","raw":"..."}` (stderr), `{"dir":"exit","code":N}`, `{"dir":"note",...}` (probe annotation), `{"dir":"out","raw":"..."}` (non-JSON stdout line; none seen).
Real turns used: 17 (plan cap 15; see Deviations).

## Deviations from plan

1. **`--permission-prompts host` alone does not produce `can_use_tool` requests.** Without `--permission-prompt-tool stdio` the CLI answers an ungranted tool itself: the `tool_result` is `is_error:true`, text `Claude requested permissions to write to <path>, but you haven't granted it yet.`, `tool_result_meta[0].permission_decision = {decision:"reject",source:"config"}`. No control request is sent. Evidence: `approval-allow-no-prompt-tool.ndjson`. Required args: `--permission-prompts host --permission-prompt-tool stdio` (the second is not listed in `claude --help`, but is accepted). Task 3 spawn args must include both.
2. **Effort has no dedicated control subtype.** `set_effort` and `set_effort_level` return `{subtype:"error", error:"Unsupported control request subtype: ...", error_code:"unsupported_request"}`. See Q6.
3. **Read-only Bash is never prompted.** `Bash echo hi` is auto-accepted (`permission_decision.source:"config"`, `reason_type:"subcommandResults"`) even in `manual` mode (user allow rules and read-only classification). Approval fixtures use `Write`. Tests and e2e must not rely on Bash prompting for harmless commands.
4. **`system/init` is emitted only after the first user message**, not after `initialize`. The `initialize` `control_response` arrives first (after `hook_started`/`hook_response` system lines).
5. **`permission_suggestions` is `[{type:"setMode",mode:"acceptEdits",destination:"session"}]` for Write**, not an `addRules` list. Session-scoped allow = echo this suggestion back in `updatedPermissions`. Bash suggestions were not observed (auto-allowed).
6. **Process exits with code 1 after `interrupt`** once stdin is closed (last result was an error). The process stays alive and accepts further user messages until stdin ends (not exercised further).
7. **User SessionStart hooks run in `-p` mode** and are emitted as `system/hook_started` and `system/hook_response` lines (`output` can hold arbitrary user text; the redactor blanks it). Plan mode used `claude-sonnet-5-5` for planning, then `claude-haiku-5-5` after approval.
8. Plan mode writes its plan file under the CLI's global dir (`<home>/.claude/plans/<slug>-<session-id>.md`) through a Write that is not prompted. That is the CLI's own write, not ours.

## Answers

**1. Ask mode.** `--permission-mode manual` is accepted. The CLI reports it as `"default"`: `system/init.permissionMode:"default"`, `initialize` response `current_permission_mode:"default"`, `set_permission_mode {mode:"manual"}` replies `{mode:"default"}`. Other values echo back unchanged (`acceptEdits`, `plan`). Map our "ask" to `--permission-mode manual` at spawn; expect `default` on the wire.

**2. `can_use_tool` request** (CLI -> host, stdout):
```json
{"type":"control_request","request_id":"<uuid>","request":{"subtype":"can_use_tool","tool_name":"Write","display_name":"Write","input":{"file_path":"C:/work/demo/hello.txt","content":"hi"},"description":"hello.txt","permission_suggestions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}],"tool_use_id":"toolu_..."}}
```
`permission_suggestions` is absent for `AskUserQuestion` and `ExitPlanMode`, which carry `"requires_user_interaction":true` instead. It appears at the start of the tool's turn right after the `assistant` message with the `tool_use` block.

**3. Responses** (host -> CLI, stdin):
```json
{"type":"control_response","response":{"subtype":"success","request_id":"<same id>","response":{"behavior":"allow","updatedInput":{...tool input...}}}}
{"type":"control_response","response":{"subtype":"success","request_id":"<same id>","response":{"behavior":"deny","message":"Denied by probe"}}}
```
The outer `subtype` stays `success` for a deny. `updatedInput` is required in practice for allow (echo `input`). A deny yields a `user` message with `tool_result {content:"<message>", is_error:true}` and `tool_result_meta[0].permission_decision {decision:"reject",source:"user_reject"}`. An allow yields `permission_decision {decision:"accept",source:"user_temporary"}`. `interrupt` was not combined with a pending approval (not probed).

**4. Session-scoped allow.** Echo the suggestion in the allow body:
```json
{"behavior":"allow","updatedInput":{...},"updatedPermissions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}]}
```
Verified (`allow-session.ndjson`): the second `Write` in the same turn produced no further `can_use_tool` (1 prompt for 2 writes). The suggestion switches the mode to `acceptEdits` for the session, so it covers all edit tools, not only the one asked about. Nothing is written to settings files (destination `session`).

**5. `initialize` response** (arrives as `control_response`, before `system/init`):
`response` keys: `commands[{name,description,argumentHint}]`, `agents[]`, `output_style`, `available_output_styles[]`, `user_output_styles_dir`, `models[]`, `account{email,organization,subscriptionType,apiProvider}`, `pid`, `claude_code_version`, `current_permission_mode`, `session_state:"idle"`, `capabilities[]`, plus feature flags (`fast_mode_state`, `remote_control_*`, ...). Fixtures redact `commands`/`agents`/`account`.
`models[]` item: `{"value":"haiku","resolvedModel":"claude-haiku-5-5","displayName":"Haiku 5.5","description":"Fastest for quick answers","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"],"supportsAdaptiveThinking":true,"supportsAutoMode":true,"supportsThinkingOff":false}` (also optional `supportsFastMode`). Some entries (e.g. `claude-haiku-4-5-20251001`) have no `supportsEffort`. `value` is what `set_model` and `--model` take; the list also holds aliases (`default`, `opus`, `sonnet`, `fable`, `haiku`) and full ids.

**6. Effort mid-session.** `{"subtype":"apply_flag_settings","settings":{"effortLevel":"medium"}}` returns `{subtype:"success"}` (no `response` body). A following `get_settings` shows `effective.effortLevel:"medium"` with sources `["userSettings","flagSettings"]`. So the setting is accepted and applied at flag level. ? Not verified that the next turn actually runs at that effort (the `result` does not report it; `system/init.per_turn_effort_active:true` hints it is read per turn). `set_max_thinking_tokens {max_thinking_tokens}` also succeeds. `--effort <low|medium|high|xhigh|max>` is a spawn flag. Task 3: use `apply_flag_settings`, and fall back to a restart with `--resume --effort` if the user needs certainty.

**7. `interrupt`.** Request `{"subtype":"interrupt"}` -> `control_response` `response:{"still_queued":[]}`. Then, in order: the partial `assistant` message with the text so far, a `user` message `content:[{"type":"text","text":"[Request interrupted by user]"}]`, and a `result` with `subtype:"error_during_execution"`, `is_error:true`, `terminal_reason:"aborted_streaming"`, `stop_reason:null`, `errors:["[ede_diagnostic] ..."]`, `num_turns:2`. The process keeps running; exit code was 1 when stdin was closed afterwards.

**8. `--resume` replay.** No. `resume.ndjson` has only hook lines, `initialize` response, `system/init`, the new turn and its `result`. The model remembered the earlier reply (`ok`), so context is restored. Resume with `--resume <id>` alone (no `--session-id`).

**9. `session_id` on resume.** Same id as the original session (no fork); every message, `system/init` included, carries it. `hook_name` is `SessionStart:resume` instead of `SessionStart:startup`. Hence `claude:<uuid>` stays stable for the reader.

**10. `rate_limit_event`.** Emitted several times per turn (before and after tool calls and at the end):
```json
{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","resetsAt":1796144400,"rateLimitType":"seven_day","utilization":0.77,"overageStatus":"rejected","overageDisabledReason":"org_level_disabled","isUsingOverage":false,"surpassedThreshold":0.75,"unifiedWindows":{"five_hour":{"utilization":0.1,"resetsAt":1796032200,"status":"allowed"},"seven_day":{"utilization":0.77,"resetsAt":1796144400,"status":"allowed_warning","surpassedThreshold":0.75}},"overageEnabled":false},"uuid":"...","session_id":"..."}
```
`utilization` is a 0-1 fraction (used, not remaining); `resetsAt` is epoch seconds. Usable for the limits display. `result` also has `total_cost_usd`, `usage`, `modelUsage{<model>:{inputTokens,outputTokens,cacheReadInputTokens,cacheCreationInputTokens,costUSD,contextWindow,maxOutputTokens,...}}`.

**11. AskUserQuestion and ExitPlanMode.**
AskUserQuestion request: `can_use_tool` with `tool_name:"AskUserQuestion"`, `requires_user_interaction:true`, `input:{"questions":[{"question":"...","header":"Renk","options":[{"label":"...","description":"..."}],"multiSelect":false}]}`. Response: allow with `updatedInput` = the input plus `answers`, a map `question text -> chosen label`:
```json
{"behavior":"allow","updatedInput":{"questions":[...],"answers":{"<question text>":"<label>"}}}
```
The CLI then emits `tool_result` text `Your questions have been answered: "<q>"="<label>". You can now continue ...`. (Multi-select answer format and a deny were not probed.)
ExitPlanMode request: `can_use_tool` with `tool_name:"ExitPlanMode"`, `requires_user_interaction:true`, `input:{"plan":"<markdown>","planFilePath":"<path>"}`. Response: allow with `updatedInput` = the same input; the tool result is `User has approved your plan. You can now start coding...`. After approval the mode leaves `plan` and the next `Write` prompts normally with the `acceptEdits` suggestion. In `plan` mode the model reaches ExitPlanMode via a `ToolSearch` call (`select:ExitPlanMode`), which is auto-accepted.

## Other protocol facts for Task 2

- Stdout line types seen: `system` (`hook_started`, `hook_response`, `init`, `status{status:"requesting"}`, `thinking_tokens`), `stream_event` (Anthropic raw events: `message_start`, `content_block_start|delta|stop`, `message_delta`, `message_stop`; deltas `text_delta`, `thinking_delta` (text empty, `estimated_tokens`), `signature_delta`, `input_json_delta`), `assistant` (one per content block, same `message.id`, `stop_reason:null`), `user` (tool results, with `tool_use_result` and `tool_result_meta`), `control_request`, `control_response`, `rate_limit_event`, `result`.
- Input `user` message that worked: `{"type":"user","message":{"role":"user","content":"<text>"}}`.
- Control request ids are arbitrary strings (UUIDs used); the response echoes `response.request_id`. Error reply: `{"subtype":"error","request_id","error","error_code":"unsupported_request"}`.
- Control subtypes that succeeded: `initialize`, `interrupt`, `set_model`, `set_permission_mode`, `apply_flag_settings`, `set_max_thinking_tokens`, `get_settings`. `set_model` reply: `{model:"<resolved id>"}`; `set_permission_mode` reply: `{mode:"<wire mode>"}`.
- `system/init` fields: `cwd`, `session_id`, `tools`, `mcp_servers`, `model` (resolved id), `permissionMode`, `slash_commands`, `apiKeySource`, `claude_code_version`, `agents`, `skills`, `plugins`, `capabilities`, `memory_paths`, `fast_mode_state`, `per_turn_effort_active`.
- Streaming tool input arrives as `input_json_delta.partial_json` fragments; redaction of path strings can split across fragments, so concatenated deltas in fixtures are not byte-faithful to the final `input`. Tests must use the complete `assistant` message.
- Fixtures were recorded with `--permission-prompt-tool stdio` except `new-session`, `set-model`, `interrupt`, `resume` (first pass, no prompts needed) and `approval-allow-no-prompt-tool`.
