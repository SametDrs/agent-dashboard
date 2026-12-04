import { z } from 'zod'
import type { InitializeResponse } from './generated/InitializeResponse'
import type { ServerNotification } from './generated/ServerNotification'
import type { ServerRequest } from './generated/ServerRequest'
import type { FileSystemSandboxEntry } from './generated/v2/FileSystemSandboxEntry'
import type { FileUpdateChange } from './generated/v2/FileUpdateChange'
import type { Model } from './generated/v2/Model'
import type { ModelListResponse } from './generated/v2/ModelListResponse'
import type { RequestPermissionProfile } from './generated/v2/RequestPermissionProfile'
import type { Thread } from './generated/v2/Thread'
import type { ThreadItem } from './generated/v2/ThreadItem'
import type { ThreadStartResponse } from './generated/v2/ThreadStartResponse'
import type { ThreadResumeResponse } from './generated/v2/ThreadResumeResponse'
import type { ToolRequestUserInputQuestion } from './generated/v2/ToolRequestUserInputQuestion'
import type { Turn } from './generated/v2/Turn'
import type { TurnStartResponse } from './generated/v2/TurnStartResponse'

const string = z.string()
const nativeId = z.string().min(1)
const rpcId = z.union([string, z.number()])
const scope = { threadId: nativeId, turnId: nativeId }
const itemScope = { ...scope, itemId: nativeId }
const turnId = z.object({ id: nativeId }) satisfies z.ZodType<Pick<Turn, 'id'>>
const turnError = z.object({ message: string }) satisfies z.ZodType<Pick<NonNullable<Turn['error']>, 'message'>>
const turnEnd = turnId.extend({
  status: z.enum(['completed', 'interrupted', 'failed', 'inProgress']),
  durationMs: z.number().nullable(),
  error: turnError.nullish(),
}) satisfies z.ZodType<Pick<Turn, 'id' | 'status' | 'durationMs'> & { error?: Pick<NonNullable<Turn['error']>, 'message'> | null }>

export const initializeResult = z.object({ userAgent: string }) satisfies z.ZodType<Pick<InitializeResponse, 'userAgent'>>
const model = z.object({
  model: string,
  displayName: string,
  supportedReasoningEfforts: z.array(z.object({ reasoningEffort: string })),
  isDefault: z.boolean().optional(),
}) satisfies z.ZodType<Pick<Model, 'model' | 'displayName'> & Partial<Pick<Model, 'isDefault'>> & {
  supportedReasoningEfforts: Pick<Model['supportedReasoningEfforts'][number], 'reasoningEffort'>[]
}>
export const modelListResult = z.object({
  data: z.array(model),
  nextCursor: string.nullish(),
}) satisfies z.ZodType<{ data: Pick<Model, 'model' | 'displayName'>[] } & Partial<Pick<ModelListResponse, 'nextCursor'>>>

type ThreadResult<T extends ThreadStartResponse | ThreadResumeResponse> = Pick<T, 'model'> & { thread: Pick<Thread, 'id'> }
export const threadResult = z.object({
  thread: z.object({ id: nativeId }),
  model: string,
}) satisfies z.ZodType<ThreadResult<ThreadStartResponse> & ThreadResult<ThreadResumeResponse>>
export const turnStartResult = z.object({
  turn: turnId,
}) satisfies z.ZodType<{ turn: Pick<TurnStartResponse['turn'], 'id'> }>

type ItemFields<T extends ThreadItem['type'], K extends keyof Extract<ThreadItem, { type: T }>> =
  Pick<Extract<ThreadItem, { type: T }>, K>
const agentMessage = z.object({
  type: z.literal('agentMessage'), id: nativeId, text: string,
}) satisfies z.ZodType<ItemFields<'agentMessage', 'type' | 'id' | 'text'>>
const commandExecution = z.object({
  type: z.literal('commandExecution'), id: nativeId, command: string, cwd: string,
  exitCode: z.number().nullable(), aggregatedOutput: string.nullable(),
}) satisfies z.ZodType<ItemFields<'commandExecution', 'type' | 'id' | 'command' | 'cwd' | 'exitCode' | 'aggregatedOutput'>>
const fileChange = z.object({
  type: z.literal('fileChange'), id: nativeId, status: z.enum(['inProgress', 'completed', 'failed', 'declined']),
  changes: z.array(z.object({
    path: string,
    kind: z.discriminatedUnion('type', [
      z.object({ type: z.literal('add') }),
      z.object({ type: z.literal('delete') }),
      z.object({ type: z.literal('update'), move_path: string.nullable() }),
    ]),
    diff: string,
  }) satisfies z.ZodType<FileUpdateChange>),
}) satisfies z.ZodType<ItemFields<'fileChange', 'type' | 'id' | 'status' | 'changes'>>
const item = z.union([
  z.discriminatedUnion('type', [agentMessage, commandExecution, fileChange]),
  z.object({ type: string, id: nativeId })
    .refine(value => !['agentMessage', 'commandExecution', 'fileChange'].includes(value.type))
    .transform(() => null),
])

type NotificationParams<M extends ServerNotification['method']> = Extract<ServerNotification, { method: M }>['params']
type RequestParams<M extends ServerRequest['method']> = Extract<ServerRequest, { method: M }>['params']
type Scoped<M extends ServerNotification['method']> = Pick<NotificationParams<M>, 'threadId' & keyof NotificationParams<M> | 'turnId' & keyof NotificationParams<M>>

const notifications = {
  'turn/started': z.object({ threadId: nativeId, turn: turnId }) satisfies z.ZodType<Scoped<'turn/started'> & { turn: Pick<Turn, 'id'> }>,
  'turn/completed': z.object({ threadId: nativeId, turn: turnEnd }) satisfies z.ZodType<Scoped<'turn/completed'> & { turn: z.output<typeof turnEnd> }>,
  'item/started': z.object({ ...scope, item }) satisfies z.ZodType<Scoped<'item/started'> & { item: Pick<ThreadItem, 'id' | 'type'> | null }>,
  'item/completed': z.object({ ...scope, item }) satisfies z.ZodType<Scoped<'item/completed'> & { item: Pick<ThreadItem, 'id' | 'type'> | null }>,
  'item/agentMessage/delta': z.object({ ...scope, delta: string }) satisfies z.ZodType<Pick<NotificationParams<'item/agentMessage/delta'>, 'threadId' | 'turnId' | 'delta'>>,
  'thread/tokenUsage/updated': z.object({
    ...scope, tokenUsage: z.object({ total: z.object({ totalTokens: z.number() }), modelContextWindow: z.number().nullable() }),
  }) satisfies z.ZodType<Scoped<'thread/tokenUsage/updated'> & { tokenUsage: Pick<NotificationParams<'thread/tokenUsage/updated'>['tokenUsage'], 'modelContextWindow'> & { total: { totalTokens: number } } }>,
  'serverRequest/resolved': z.object({ threadId: nativeId, requestId: rpcId }) satisfies z.ZodType<NotificationParams<'serverRequest/resolved'>>,
  'error': z.object({ ...scope, error: turnError }) satisfies z.ZodType<Scoped<'error'> & { error: Pick<NotificationParams<'error'>['error'], 'message'> }>,
}

const fileSystemEntry = z.object({
  access: z.enum(['read', 'write', 'deny']),
  path: z.discriminatedUnion('type', [
    z.object({ type: z.literal('path'), path: string }),
    z.object({ type: z.literal('glob_pattern'), pattern: string }),
    z.object({ type: z.literal('special'), value: z.discriminatedUnion('kind', [
      z.object({ kind: z.enum(['root', 'minimal', 'tmpdir', 'slash_tmp']) }),
      z.object({ kind: z.literal('project_roots'), subpath: string.nullable() }),
      z.object({ kind: z.literal('unknown'), path: string, subpath: string.nullable() }),
    ]) }),
  ]),
}) satisfies z.ZodType<FileSystemSandboxEntry>
const permissions = z.object({
  network: z.object({ enabled: z.boolean().nullable() }).nullable(),
  fileSystem: z.object({
    read: z.array(string).nullable(), write: z.array(string).nullable(),
    globScanMaxDepth: z.number().optional(), entries: z.array(fileSystemEntry).optional(),
  }).nullable(),
}) satisfies z.ZodType<RequestPermissionProfile>
const question = z.object({
  id: nativeId, header: string, question: string, isOther: z.boolean(), isSecret: z.boolean(),
  options: z.array(z.object({ label: string, description: string })).nullable(),
}) satisfies z.ZodType<ToolRequestUserInputQuestion>

const requests = {
  'item/commandExecution/requestApproval': z.object({
    ...itemScope, kind: z.enum(['command', 'humanCommand', 'writeStdin']).optional(),
    command: string.nullish(), cwd: string.nullish(), reason: string.nullish(),
  }) satisfies z.ZodType<Partial<Pick<RequestParams<'item/commandExecution/requestApproval'>, 'kind'>> &
    Pick<RequestParams<'item/commandExecution/requestApproval'>, 'threadId' | 'turnId' | 'itemId' | 'command' | 'cwd' | 'reason'>>,
  'item/fileChange/requestApproval': z.object({
    ...itemScope, reason: string.nullish(),
  }) satisfies z.ZodType<Pick<RequestParams<'item/fileChange/requestApproval'>, 'threadId' | 'turnId' | 'itemId' | 'reason'>>,
  'item/permissions/requestApproval': z.object({
    ...itemScope, cwd: string, reason: string.nullable(), permissions,
  }) satisfies z.ZodType<Pick<RequestParams<'item/permissions/requestApproval'>, 'threadId' | 'turnId' | 'itemId' | 'cwd' | 'reason' | 'permissions'>>,
  'item/tool/requestUserInput': z.object({
    ...itemScope, questions: z.array(question),
  }) satisfies z.ZodType<Pick<RequestParams<'item/tool/requestUserInput'>, 'threadId' | 'turnId' | 'itemId' | 'questions'>>,
}

type MethodSchemas = Record<string, z.ZodType>
type ParsedMethod<S extends MethodSchemas> = {
  [M in keyof S]: { method: M; params: z.output<S[M]> }
}[keyof S]
type UnknownMethod = { kind: 'unknown' | 'invalid'; method: string }

function parseMethod<S extends MethodSchemas, K extends 'notification' | 'request'>(
  schemas: S, kind: K, method: string, params: unknown,
): ({ kind: K } & ParsedMethod<S>) | UnknownMethod {
  if (!Object.hasOwn(schemas, method)) return { kind: 'unknown', method }
  const parsed = schemas[method].safeParse(params)
  if (!parsed.success) return { kind: 'invalid', method }
  // The same key selects both the runtime schema and its inferred output type.
  return { kind, method, params: parsed.data } as { kind: K } & ParsedMethod<S>
}

export const parseCodexNotification = (method: string, params: unknown) => parseMethod(notifications, 'notification', method, params)
export const parseCodexRequest = (method: string, params: unknown) => parseMethod(requests, 'request', method, params)

const envelope = z.object({
  jsonrpc: z.literal('2.0').optional(), id: rpcId.optional(), method: string.optional(),
  params: z.unknown().optional(), result: z.unknown().optional(),
  error: z.object({ code: z.int(), message: string, data: z.unknown().optional() }).optional(),
})

/** Decode an app-server line. Response results are validated against their originating request by the adapter. */
export function parseCodexOut(line: string) {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return { kind: 'invalid' } as const
  }
  const parsed = envelope.safeParse(raw)
  if (!parsed.success) return { kind: 'invalid' } as const
  const { method, id, params, result, error } = parsed.data
  const hasResult = Object.hasOwn(parsed.data, 'result')
  if (method !== undefined && !hasResult && !error) {
    return id === undefined ? parseCodexNotification(method, params) : { ...parseCodexRequest(method, params), id }
  }
  if (method === undefined && id !== undefined && hasResult !== Boolean(error)) {
    return error ? { kind: 'response', id, error } as const : { kind: 'response', id, result } as const
  }
  return { kind: 'invalid' } as const
}
