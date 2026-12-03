// Claude `-p --input-format stream-json --output-format stream-json` protocol (probed on claude 2.1.332,
// see docs/superpowers/research/2026-11-30-claude-stream-probe.md). Every stdout line goes through zod.
//
// Known (parsed into typed objects): system/init, system/status, system/hook_started, system/hook_response,
// assistant, user, stream_event, result, control_request, control_response, rate_limit_event.
// Deliberately mapped to `{kind:'unknown'}`: system/thinking_tokens (estimate noise, one per delta),
// system/permission_denied (duplicate of the tool_result the `user` message already carries), and any
// other system subtype, type or malformed shape. Objects are loose: new fields never fail a parse.
// Non-JSON input throws SyntaxError (the caller logs and drops it).
import { z } from 'zod'

const loose = z.looseObject

export const BlockSchema = z.discriminatedUnion('type', [
  loose({ type: z.literal('text'), text: z.string() }),
  loose({ type: z.literal('thinking'), thinking: z.string().optional() }),
  loose({ type: z.literal('tool_use'), id: z.string(), name: z.string(), input: z.unknown() }),
  loose({ type: z.literal('tool_result'), tool_use_id: z.string(), content: z.unknown(), is_error: z.boolean().optional() }),
])
export type Block = z.infer<typeof BlockSchema>

/** Content array; unknown block types are dropped, not failed. */
const BlocksSchema = z.array(z.unknown()).transform((arr) => {
  const out: Block[] = []
  for (const b of arr) {
    const r = BlockSchema.safeParse(b)
    if (r.success) out.push(r.data)
  }
  return out
})

const SystemInit = loose({
  type: z.literal('system'),
  subtype: z.literal('init'),
  session_id: z.string(),
  model: z.string(),
  permissionMode: z.string(),
  cwd: z.string(),
  tools: z.array(z.string()),
})
const SystemStatus = loose({ type: z.literal('system'), subtype: z.literal('status'), status: z.string().nullable().optional() })
const HookStarted = loose({ type: z.literal('system'), subtype: z.literal('hook_started'), hook_id: z.string() })
const HookResponse = loose({ type: z.literal('system'), subtype: z.literal('hook_response'), hook_id: z.string() })

const Assistant = loose({
  type: z.literal('assistant'),
  message: loose({ id: z.string(), content: BlocksSchema }),
  parent_tool_use_id: z.string().nullable().optional(),
})
const User = loose({
  type: z.literal('user'),
  // tool results are an array of blocks; the interrupt marker is `[{type:'text',...}]`; a plain string is possible too
  message: loose({ role: z.string().optional(), content: z.union([z.string(), BlocksSchema]) }),
  parent_tool_use_id: z.string().nullable().optional(),
})
const StreamEvent = loose({
  type: z.literal('stream_event'),
  event: loose({ type: z.string() }),
  parent_tool_use_id: z.string().nullable().optional(),
})
const ResultFields = {
  type: z.literal('result'),
  subtype: z.string(),
  duration_ms: z.number().optional(),
  total_cost_usd: z.number().optional(),
  usage: z.unknown().optional(),
}
const Result = z.discriminatedUnion('is_error', [
  loose({ ...ResultFields, is_error: z.literal(false), session_id: z.string() }),
  loose({ ...ResultFields, is_error: z.literal(true), session_id: z.string().optional() }),
])
const ControlRequest = loose({
  type: z.literal('control_request'),
  request_id: z.string(),
  request: loose({ subtype: z.string() }),
})
const ControlResponse = loose({
  type: z.literal('control_response'),
  response: loose({
    subtype: z.enum(['success', 'error']),
    request_id: z.string(),
    response: z.unknown().optional(),
    error: z.string().optional(),
  }),
})
const RateLimit = loose({
  type: z.literal('rate_limit_event'),
  rate_limit_info: loose({ status: z.string().optional(), utilization: z.number().optional(), resetsAt: z.number().optional() }),
})

const KnownSchema = z.union([
  SystemInit, SystemStatus, HookStarted, HookResponse, Assistant, User, StreamEvent, Result, ControlRequest, ControlResponse, RateLimit,
])

export type ClaudeKnown = z.infer<typeof KnownSchema>
export type ClaudeUnknown = { kind: 'unknown'; raw: unknown }
export type ClaudeOut = ClaudeKnown | ClaudeUnknown

/** Tagged parse result: a known message keeps every field (even its own `kind`) without being mistaken for unknown. */
export type ClaudeLine = { known: true; msg: ClaudeKnown } | { known: false; raw: unknown }

/** Every known shape has `type`; the unknown wrapper never does (a known message may carry its own `kind`). */
export function isUnknown(m: ClaudeOut): m is ClaudeUnknown {
  return !('type' in m)
}

/** Throws SyntaxError on non-JSON. Anything else that does not match is `{known:false, raw}`. */
export function parseClaudeLine(line: string): ClaudeLine {
  const raw: unknown = JSON.parse(line)
  const r = KnownSchema.safeParse(raw)
  return r.success ? { known: true, msg: r.data } : { known: false, raw }
}

/** Throws SyntaxError on non-JSON. Anything else that does not match becomes `{kind:'unknown'}`. */
export function parseClaudeOut(line: string): ClaudeOut {
  const r = parseClaudeLine(line)
  return r.known ? r.msg : { kind: 'unknown', raw: r.raw }
}

export function encodeUserMessage(text: string): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n'
}

export function encodeControlRequest(requestId: string, request: object): string {
  return JSON.stringify({ type: 'control_request', request_id: requestId, request }) + '\n'
}

/** Answer to a CLI `control_request` (e.g. can_use_tool). The outer subtype is always `success`, even for a deny. */
export function encodeControlResponse(requestId: string, body: object): string {
  return JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: body } }) + '\n'
}
