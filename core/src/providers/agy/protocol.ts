// agy ACP (`agy acp`) protocol schemas and wire helpers (probed on agy 1.5.20,
// see docs/superpowers/research/2026-11-30-agy-acp-probe.md).
// @agentclientprotocol/sdk is imported type-only (guarded by core/test/acpTypeOnly.test.ts).
import type {
  CancelNotification,
  InitializeRequest,
  LoadSessionRequest,
  NewSessionRequest,
  PromptRequest,
  RequestPermissionResponse,
  ResumeSessionRequest,
  SetSessionConfigOptionRequest,
  SetSessionModeRequest,
} from '@agentclientprotocol/sdk'
import { z } from 'zod'
import type { PermissionMode } from '../types'

export type {
  CancelNotification,
  InitializeRequest,
  LoadSessionRequest,
  NewSessionRequest,
  PromptRequest,
  RequestPermissionResponse,
  ResumeSessionRequest,
  SetSessionConfigOptionRequest,
  SetSessionModeRequest,
}

const loose = z.looseObject

/** Dashboard mode -> ACP `session/set_mode` modeId. Bypass is a process flag, never a modeId. */
export const AGY_MODE_WIRE: Readonly<Record<Exclude<PermissionMode, 'bypass'>, string>> = {
  ask: 'default',
  acceptEdits: 'accept-edits',
  plan: 'plan',
}

/** ACP modeId -> dashboard mode. `auto` has no dashboard equivalent and is intentionally omitted. */
export const WIRE_AGY_MODE: Readonly<Record<string, PermissionMode>> = {
  default: 'ask',
  'accept-edits': 'acceptEdits',
  plan: 'plan',
}

export const InitializeResultSchema = loose({
  protocolVersion: z.number(),
  agentCapabilities: loose({
    loadSession: z.boolean().optional(),
    load_session: z.boolean().optional(),
    sessionCapabilities: loose({
      resume: z.unknown().optional(),
      load: z.unknown().optional(),
    }).optional(),
    session_capabilities: loose({
      resume: z.unknown().optional(),
      load: z.unknown().optional(),
    }).optional(),
  }).optional(),
  agentInfo: loose({
    name: z.string().optional(),
    version: z.string().optional(),
  }).optional(),
})
export type InitializeResult = z.infer<typeof InitializeResultSchema>

const ConfigChoiceSchema = loose({
  value: z.string(),
  name: z.string().optional(),
  description: z.string().nullable().optional(),
})

const ConfigGroupSchema = loose({
  group: z.string().optional(),
  name: z.string().optional(),
  options: z.array(ConfigChoiceSchema),
})

export const ConfigOptionSchema = loose({
  id: z.string(),
  name: z.string().optional(),
  category: z.string().nullable().optional(),
  type: z.string().optional(),
  currentValue: z.union([z.string(), z.boolean()]).nullable().optional(),
  options: z.array(z.unknown()).optional(),
})
export type ConfigOption = z.infer<typeof ConfigOptionSchema>

export const SessionResultSchema = loose({
  sessionId: z.string().optional(),
  models: loose({
    availableModels: z.array(loose({ modelId: z.string(), name: z.string().optional() })).optional(),
    currentModelId: z.string().nullable().optional(),
  }).nullable().optional(),
  modes: loose({
    currentModeId: z.string().nullable().optional(),
    availableModes: z.array(loose({
      id: z.string(),
      name: z.string().optional(),
      description: z.string().nullable().optional(),
    })).optional(),
  }).nullable().optional(),
  configOptions: z.array(ConfigOptionSchema).nullable().optional(),
})
export type SessionResult = z.infer<typeof SessionResultSchema>

export const PromptResultSchema = loose({
  stopReason: z.string(),
  usage: loose({
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    cachedReadTokens: z.number().optional(),
    cachedWriteTokens: z.number().optional(),
    thoughtTokens: z.number().optional(),
    totalTokens: z.number().optional(),
  }).optional(),
})
export type PromptResult = z.infer<typeof PromptResultSchema>

export const SetConfigOptionResultSchema = loose({
  configOptions: z.array(ConfigOptionSchema).optional(),
})
export type SetConfigOptionResult = z.infer<typeof SetConfigOptionResultSchema>

const ContentWrapperSchema = loose({
  type: z.literal('content'),
  content: loose({
    type: z.string(),
    text: z.string().optional(),
  }),
})
const DiffContentSchema = loose({
  type: z.literal('diff'),
  path: z.string(),
  newText: z.string(),
  oldText: z.string().nullable().optional(),
})
const TerminalContentSchema = loose({
  type: z.literal('terminal'),
  terminalId: z.string(),
})

export const ToolContentItemSchema = z.discriminatedUnion('type', [
  ContentWrapperSchema,
  DiffContentSchema,
  TerminalContentSchema,
])
export type ToolContentItem = z.infer<typeof ToolContentItemSchema>

/** Tolerant content list: unknown content variants are skipped without failing the whole update. */
const ToolContentsSchema = z.array(z.unknown()).transform((arr) => {
  const out: ToolContentItem[] = []
  for (const item of arr) {
    const r = ToolContentItemSchema.safeParse(item)
    if (r.success) out.push(r.data)
  }
  return out
})

const ChunkContentSchema = loose({
  type: z.string(),
  text: z.string().optional(),
})

const AgentMessageChunk = loose({
  sessionUpdate: z.literal('agent_message_chunk'),
  content: ChunkContentSchema.optional(),
})
const UserMessageChunk = loose({
  sessionUpdate: z.literal('user_message_chunk'),
  content: ChunkContentSchema.optional(),
})
const AgentThoughtChunk = loose({
  sessionUpdate: z.literal('agent_thought_chunk'),
  content: ChunkContentSchema.optional(),
})
const ToolCallUpdateBase = {
  toolCallId: z.string(),
  kind: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  args: z.unknown().optional(),
  content: ToolContentsSchema.nullable().optional(),
  locations: z.array(z.unknown()).nullable().optional(),
}
const ToolCallEvent = loose({
  sessionUpdate: z.literal('tool_call'),
  ...ToolCallUpdateBase,
})
const ToolCallUpdateEvent = loose({
  sessionUpdate: z.literal('tool_call_update'),
  ...ToolCallUpdateBase,
})
const UsageUpdateEvent = loose({
  sessionUpdate: z.literal('usage_update'),
  used: z.number().nullable().optional(),
  size: z.number().nullable().optional(),
})
const ConfigOptionUpdateEvent = loose({
  sessionUpdate: z.literal('config_option_update'),
  configOptions: z.array(ConfigOptionSchema).optional(),
})
const CurrentModeUpdateEvent = loose({
  sessionUpdate: z.literal('current_mode_update'),
  currentModeId: z.string(),
})
const AvailableCommandsUpdateEvent = loose({
  sessionUpdate: z.literal('available_commands_update'),
  availableCommands: z.array(z.unknown()).optional(),
})
const SessionInfoUpdateEvent = loose({
  sessionUpdate: z.literal('session_info_update'),
  title: z.string().nullable().optional(),
})
const PlanUpdateEvent = loose({
  sessionUpdate: z.literal('plan'),
  entries: z.array(z.unknown()).optional(),
})

const SessionUpdateBodySchema = z.discriminatedUnion('sessionUpdate', [
  AgentMessageChunk,
  UserMessageChunk,
  AgentThoughtChunk,
  ToolCallEvent,
  ToolCallUpdateEvent,
  UsageUpdateEvent,
  ConfigOptionUpdateEvent,
  CurrentModeUpdateEvent,
  AvailableCommandsUpdateEvent,
  SessionInfoUpdateEvent,
  PlanUpdateEvent,
])
export type AgySessionUpdate = z.infer<typeof SessionUpdateBodySchema>

const SessionUpdateParamsSchema = loose({
  sessionId: z.string(),
  update: SessionUpdateBodySchema,
})

export const PermissionOptionSchema = loose({
  optionId: z.string(),
  name: z.string().optional(),
  kind: z.string(),
})

export const RequestPermissionParamsSchema = loose({
  sessionId: z.string(),
  toolCall: loose({ ...ToolCallUpdateBase }),
  options: z.array(PermissionOptionSchema),
})
export type RequestPermissionParams = z.infer<typeof RequestPermissionParamsSchema>

export interface AgyDiff {
  path: string
  newText: string
  oldText?: string | null
}

export type ParsedSessionUpdate =
  | { known: true; sessionId: string; update: AgySessionUpdate }
  | { known: false; kind: string; raw: unknown }

export function parseInitializeResult(raw: unknown): InitializeResult | null {
  const r = InitializeResultSchema.safeParse(raw)
  return r.success ? r.data : null
}

export function parseSessionResult(raw: unknown): SessionResult | null {
  const r = SessionResultSchema.safeParse(raw)
  return r.success ? r.data : null
}

export function parsePromptResult(raw: unknown): PromptResult | null {
  const r = PromptResultSchema.safeParse(raw)
  return r.success ? r.data : null
}

export function parseSetConfigOptionResult(raw: unknown): SetConfigOptionResult | null {
  const r = SetConfigOptionResultSchema.safeParse(raw)
  return r.success ? r.data : null
}

export function parseRequestPermission(params: unknown): RequestPermissionParams | null {
  const r = RequestPermissionParamsSchema.safeParse(params)
  return r.success ? r.data : null
}

export function parseSessionUpdate(params: unknown): ParsedSessionUpdate {
  const r = SessionUpdateParamsSchema.safeParse(params)
  if (r.success) return { known: true, sessionId: r.data.sessionId, update: r.data.update }
  const update = params && typeof params === 'object' ? (params as { update?: unknown }).update : undefined
  const kind = update && typeof update === 'object' && typeof (update as { sessionUpdate?: unknown }).sessionUpdate === 'string'
    ? (update as { sessionUpdate: string }).sessionUpdate
    : '?'
  return { known: false, kind, raw: params }
}

export function supportsResume(init: InitializeResult): boolean {
  const caps = init.agentCapabilities
  const sc = caps?.sessionCapabilities ?? caps?.session_capabilities
  return sc?.resume !== undefined && sc.resume !== null
}

export function supportsLoad(init: InitializeResult): boolean {
  const caps = init.agentCapabilities
  if (caps?.loadSession === true || caps?.load_session === true) return true
  const sc = caps?.sessionCapabilities ?? caps?.session_capabilities
  return sc?.load !== undefined && sc.load !== null
}

export function extractModels(res: SessionResult): { value: string; label: string }[] {
  const list = res.models?.availableModels
  if (!Array.isArray(list)) return []
  const out: { value: string; label: string }[] = []
  for (const m of list) {
    if (!m.modelId) continue
    out.push({ value: m.modelId, label: m.name && m.name !== '' ? m.name : m.modelId })
  }
  return out
}

export function extractConfigValue(
  configOptions: ConfigOption[] | null | undefined, key: 'model' | 'thought_level',
): string | null | undefined {
  const value = configOptions?.find((c) => c.id === key || c.category === key)?.currentValue
  return typeof value === 'string' || value === null ? value : undefined
}

export function extractEfforts(configOptions: ConfigOption[] | null | undefined): string[] | undefined {
  if (!Array.isArray(configOptions)) return undefined
  const opt = configOptions.find((c) => c.id === 'thought_level' || c.category === 'thought_level')
  if (!opt) return []
  if (!Array.isArray(opt.options)) return []
  const out: string[] = []
  for (const entry of opt.options) {
    const choice = ConfigChoiceSchema.safeParse(entry)
    if (choice.success) {
      if (choice.data.value) out.push(choice.data.value)
      continue
    }
    const group = ConfigGroupSchema.safeParse(entry)
    if (group.success) {
      for (const c of group.data.options) {
        if (c.value) out.push(c.value)
      }
    }
  }
  return out
}

export function extractDiffs(content: ToolContentItem[] | null | undefined): AgyDiff[] {
  if (!Array.isArray(content)) return []
  const out: AgyDiff[] = []
  for (const item of content) {
    if (item.type !== 'diff') continue
    const diff: AgyDiff = { path: item.path, newText: item.newText }
    if (item.oldText !== undefined) diff.oldText = item.oldText
    out.push(diff)
  }
  return out
}

export function formatToolContent(content: ToolContentItem[] | null | undefined, rawOutput?: unknown): string {
  const parts: string[] = []
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item.type === 'content') {
        if (item.content.type === 'text' && typeof item.content.text === 'string') {
          parts.push(item.content.text)
        }
      } else if (item.type === 'diff') {
        if (typeof item.oldText === 'string' && item.oldText !== item.newText) {
          parts.push(`${item.path}\n--- old\n${item.oldText}\n+++ new\n${item.newText}`)
        } else {
          parts.push(`${item.path}\n${item.newText}`)
        }
      } else if (item.type === 'terminal') {
        parts.push(`terminal:${item.terminalId}`)
      }
    }
  }
  if (parts.length > 0) return parts.join('\n')
  if (typeof rawOutput === 'string') return rawOutput
  if (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)) {
    const out = (rawOutput as { output?: unknown }).output
    if (typeof out === 'string') return out
  }
  return ''
}
