import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { z, ZodError } from 'zod'
import { APP_NAME } from '../../../../shared/appInfo'
import type { ModelOption } from '../../../../shared/types'
import { version } from '../../../../package.json'
import { isDashboardTool, prepareSessionPrompt, sessionMcpRedactor, validateSessionMcp } from '../../mcp/orchestration'
import { copyCapabilities, KNOWN_EFFORTS, PROVIDER_CAPABILITIES, supportsRoleTools } from '../capabilities'
import { createRpcPeer, NO_RPC_REPLY, RpcError } from '../jsonrpc'
import { createLineReader } from '../ndjson'
import { AssistantOutputBudget, capToolOutput, outputHead, ToolOutputBuffer, TRUNCATION_MARKER } from '../outputLimits'
import { killProcessTree, trackProcessTree } from '../processTree'
import { boundedEditedFiles, NeedsRestartError, type AdapterEvent, type ApprovalAnswer, type ApprovalAsk, type PermissionMode, type ProviderAdapter, type ProviderSession, type Question, type StartOptions } from '../types'
import type { InitializeParams } from './generated/InitializeParams'
import type { RequestId } from './generated/RequestId'
import type { FileChangeApprovalDecision } from './generated/v2/FileChangeApprovalDecision'
import type { FileUpdateChange } from './generated/v2/FileUpdateChange'
import type { GrantedPermissionProfile } from './generated/v2/GrantedPermissionProfile'
import type { McpServerElicitationRequestResponse } from './generated/v2/McpServerElicitationRequestResponse'
import type { ModelListParams } from './generated/v2/ModelListParams'
import type { PermissionsRequestApprovalResponse } from './generated/v2/PermissionsRequestApprovalResponse'
import type { ThreadResumeParams } from './generated/v2/ThreadResumeParams'
import type { ThreadStartParams } from './generated/v2/ThreadStartParams'
import type { ToolRequestUserInputResponse } from './generated/v2/ToolRequestUserInputResponse'
import type { TurnInterruptParams } from './generated/v2/TurnInterruptParams'
import type { TurnStartParams } from './generated/v2/TurnStartParams'
import {
  initializeResult, modelListResult, parseCodexNotification, parseCodexRequest, threadResult, turnStartResult,
} from './protocol'

const PINNED_VERSION = '0.172.0'
const CLOSE_KILL_MS = 3000
const KILL_FALLBACK_MS = 2000
const STDIO_GRACE_MS = 1000
const INTERRUPT_COMPLETION_MS = 10_000
const STDERR_TAIL = 16_000
const capabilities = PROVIDER_CAPABILITIES.codex
const MCP_TOKEN_ENV = 'AD_CODEX_DASHBOARD_MCP_TOKEN'
// The CLI can reuse its request ids after restart. Cards keep a unique id across processes.
let approvalSeq = 0

const policies = {
  ask: {
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: {
      type: 'workspaceWrite', writableRoots: [], networkAccess: false,
      excludeTmpdirEnvVar: false, excludeSlashTmp: false,
    },
  },
  bypass: { approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } },
} satisfies Record<'ask' | 'bypass', Pick<ThreadStartParams, 'approvalPolicy' | 'sandbox'> & Pick<TurnStartParams, 'sandboxPolicy'>>

const decisions = {
  allow: 'accept', allowSession: 'acceptForSession', deny: 'decline',
} as const satisfies Record<Exclude<ApprovalAnswer['decision'], 'answer'>, FileChangeApprovalDecision>

type Command = { command: string; prefixArgs: string[] }
type ApprovalReply = { decision: FileChangeApprovalDecision } | PermissionsRequestApprovalResponse |
  ToolRequestUserInputResponse | McpServerElicitationRequestResponse
type PendingApproval = {
  ask: ApprovalAsk
  answer: (decision: FileChangeApprovalDecision) => ApprovalReply
  resolve: (reply: ApprovalReply | typeof NO_RPC_REPLY) => void
}
type Stop = {
  promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void
  scheduled: boolean; queuedCount: number; timer?: NodeJS.Timeout
}
type Turn = {
  text: string
  handoff?: true
  id?: string
  startSent?: true
  streamedText: AssistantOutputBudget
  completedText: AssistantOutputBudget
  stop?: Stop
  reportedError?: string
}

const mcpElicitation = z.object({
  serverName: z.string().min(1), threadId: z.string(), turnId: z.string().nullish(),
  mode: z.enum(['form', 'openai/form', 'openaiForm', 'url']), message: z.string(),
  url: z.string().optional(), _meta: z.unknown(),
})
const mcpElicitationMeta = z.object({
  codex_approval_kind: z.unknown(), tool_name: z.string().optional(), tool_params: z.unknown(),
})

const ignoredNotifications = new Set([
  'thread/started', 'thread/status/changed', 'thread/goal/cleared', 'thread/settings/updated',
  'mcpServer/startupStatus/updated', 'remoteControl/status/changed',
  'account/updated', 'account/rateLimits/updated', 'item/commandExecution/outputDelta',
])

function* fileChangePaths(changes: FileUpdateChange[]): Iterable<string | null> {
  for (const { path, kind } of changes) {
    yield path
    if (kind.type === 'update') yield kind.move_path
  }
}

function previewFileChanges(changes: FileUpdateChange[], limit: number) {
  const value: FileUpdateChange[] = []
  let size = 0
  for (const change of changes) {
    const movePath = change.kind.type === 'update' ? change.kind.move_path : null
    const metadataLength = 1 + change.path.length + (movePath?.length ?? 0)
    if (metadataLength > limit - size) {
      value.push({ path: '', kind: { type: 'update', move_path: null }, diff: TRUNCATION_MARKER })
      return { value, size, truncated: true }
    }
    const diffLimit = limit - size - metadataLength
    const diff = outputHead(change.diff, diffLimit)
    const truncated = change.diff.length > diffLimit
    const kind = change.kind.type === 'update'
      ? { ...change.kind, move_path: movePath === null ? null : outputHead(movePath, movePath.length) }
      : change.kind
    value.push({
      path: outputHead(change.path, change.path.length),
      kind,
      diff: truncated ? diff + TRUNCATION_MARKER : diff,
    })
    size += metadataLength + diff.length
    if (truncated) return { value, size, truncated }
  }
  return { value, size, truncated: false }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function childEnv(mcp: StartOptions['mcp']): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (upper === 'ELECTRON_RUN_AS_NODE' || upper === 'CODEX_THREAD_ID' || upper.startsWith('CODEX_SANDBOX') ||
        upper === MCP_TOKEN_ENV) delete env[key]
  }
  if (mcp) env[MCP_TOKEN_ENV] = mcp.bearerToken
  return env
}

export function spawnCodex(cmd: Command, cwd: string, mcp?: StartOptions['mcp']) {
  const args = [...cmd.prefixArgs, 'app-server']
  if (mcp) {
    const server = `mcp_servers.${mcp.name}`
    // TODO: Verify the token is excluded from shell child environments on Codex 0.172.0.
    args.push('-c', `${server}.url=${JSON.stringify(mcp.url)}`,
      '-c', `${server}.bearer_token_env_var=${JSON.stringify(MCP_TOKEN_ENV)}`,
      '-c', `shell_environment_policy.exclude=${JSON.stringify([MCP_TOKEN_ENV])}`)
  }
  const child = spawn(cmd.command, args, {
    cwd, env: childEnv(mcp), stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true,
    detached: process.platform !== 'win32',
  })
  trackProcessTree(child)
  return child
}

function isMode(mode: PermissionMode): mode is keyof typeof policies {
  return mode === 'ask' || mode === 'bypass'
}

export function createCodexAdapter(cmd: Command, onEffortsChanged?: () => void): ProviderAdapter {
  let efforts = KNOWN_EFFORTS.codex
  return {
    provider: 'codex',
    get efforts() { return efforts },
    capabilities: copyCapabilities(capabilities),
    start(opts, emit) {
      validateSessionMcp(opts.mcp)
      if (!supportsRoleTools('codex', opts.roleTools)) throw new Error('codex adapter: unsupported role tool policy')
      if (!isMode(opts.permissionMode)) throw new Error('codex adapter: unsupported permission mode')
      if (opts.resume && !opts.sessionId) throw new Error('codex adapter: resume requires a thread id')
      return startSession(cmd, opts, opts.permissionMode, emit, reported => {
        if (reported.length === efforts.length && reported.every((value, i) => value === efforts[i])) return
        efforts = reported
        onEffortsChanged?.()
      })
    },
  }
}

function startSession(
  cmd: Command, opts: StartOptions, initialMode: keyof typeof policies,
  onEvent: (event: AdapterEvent) => void, updateEfforts: (efforts: readonly string[]) => void,
): ProviderSession {
  const { mcp } = opts
  const redactor = sessionMcpRedactor(mcp)
  const prompt = prepareSessionPrompt(opts.resume ? opts.sessionInstructions : undefined)
  let child: ChildProcessWithoutNullStreams | undefined
  let closed: Error | undefined
  let stdinBroken = false
  let processExited = false
  let finished = false
  let exitCode: number | null = null
  let stdinGraceTimer: NodeJS.Timeout | undefined
  let killTimer: NodeJS.Timeout | undefined
  let exitTimer: NodeJS.Timeout | undefined
  let readerEnded = false
  let stderrTail = ''
  const stderr = new StringDecoder('utf8')
  const exited = deferred<void>()
  const warnings = new Set<string>()

  let threadId: string | undefined
  let model = opts.model
  let effort = opts.effort
  let discoveredEfforts: string[] | undefined
  const effortsByModel = new Map<string, string[]>()
  let mode = initialMode
  let turn: Turn | undefined
  let completing = false
  let awaitingCompletion: { turn: Turn; timer: NodeJS.Timeout } | undefined
  let prefixPending = false
  const endedTurnIds = new Set<string>()
  const queue: Pick<Turn, 'text' | 'handoff'>[] = []
  const approvals = new Map<RequestId, PendingApproval>()
  const changes = new ToolOutputBuffer<FileUpdateChange[]>()

  function log(detail: string): void { console.warn(`[codex] ${redactor.text(detail)}`) }

  function warnOnce(detail: string): void {
    if (warnings.has(detail)) return
    warnings.add(detail)
    log(detail)
  }

  function deliver(event: AdapterEvent): void {
    try {
      onEvent(event.type === 'notice' ? { ...event, detail: redactor.text(event.detail) } : event)
    } catch (error) { log(`event listener threw on ${event.type}: ${message(error)}`) }
  }

  function emit(event: AdapterEvent): void {
    if (!closed) deliver(event)
  }

  function warn(detail: string): void {
    log(detail)
    emit({ type: 'notice', code: 'warning', detail })
  }

  function writable(): boolean {
    return Boolean(!closed && !stdinBroken && !processExited && child?.stdin.writable)
  }

  const peer = createRpcPeer({
    write(line) {
      if (!writable()) return
      try { child!.stdin.write(line) } catch (error) { onStdinError(error) }
    },
  }, { jsonrpcField: false, log })
  const reader = createLineReader(line => peer.push(redactor.text(line)), () => warnOnce('overlong app-server output line'))

  function appendStderr(text: string): void {
    stderrTail = (stderrTail + redactor.text(text)).slice(-STDERR_TAIL).replace(/^[\uDC00-\uDFFF]/, '')
  }

  function readStderr(chunk: Buffer): void { appendStderr(redactor.stderr(stderr.write(chunk))) }

  function endReader(): void {
    if (readerEnded) return
    readerEnded = true
    reader.end()
  }

  function endQueuedTurns(count: number): void {
    for (let i = 0; i < count; i++) {
      deliver({ type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null })
    }
  }

  function shutDown(error: Error, interrupted = false): void {
    if (closed) return
    closed = error
    clearTimeout(stdinGraceTimer)
    void peer.close(error)
    const active = turn
    const queued = queue.length
    clearTimeout(active?.stop?.timer)
    clearTimeout(awaitingCompletion?.timer)
    awaitingCompletion = undefined
    active?.stop?.reject(error)
    turn = undefined
    queue.length = 0
    dropApprovals()
    changes.clear()
    if (active) deliver({ type: 'turn.end', ok: false, interrupted, durationMs: null, costUsd: null,
      ...(active.handoff && { handoff: true }) })
    endQueuedTurns(queued)
  }

  function finish(code: number | null, detail?: string): void {
    if (finished) return
    finished = true
    shutDown(new Error(detail ?? 'codex app-server exited'))
    clearTimeout(killTimer)
    clearTimeout(exitTimer)
    endReader()
    appendStderr(redactor.stderr(stderr.end(), true))
    if (detail) appendStderr(`${stderrTail && !stderrTail.endsWith('\n') ? '\n' : ''}${detail}`)
    if (child) {
      const c = child
      c.off('spawn', begin)
      c.off('exit', onExit)
      c.off('close', onClose)
      c.off('error', failTransport)
      c.stdout.off('data', reader.push)
      c.stdout.off('end', endReader)
      c.stderr.off('data', readStderr)
      for (const [stream, onError] of [[c.stdin, onStdinError], [c.stdout, failTransport], [c.stderr, failTransport]] as const) {
        if (stream.closed) stream.off('error', onError)
        else stream.once('close', () => stream.off('error', onError))
        stream.destroy()
      }
    }
    deliver({ type: 'exit', code, stderrTail })
    exited.resolve()
  }

  function onExit(code: number | null): void {
    processExited = true
    exitCode = code
    clearTimeout(stdinGraceTimer)
    clearTimeout(killTimer)
    clearTimeout(exitTimer)
    // A grandchild can keep the pipes open after app-server exits.
    exitTimer = setTimeout(() => onClose(code), STDIO_GRACE_MS)
  }

  function onClose(code: number | null): void {
    processExited = true
    endReader()
    // Natural exit can follow multiple responses in the last read. Drain their
    // notifications before publishing exit. Explicit close suppresses them immediately.
    void peer.close(new Error('codex app-server exited')).then(() => finish(code ?? exitCode))
  }

  function endProcess(error: Error, interrupted = false): void {
    if (closed) return
    shutDown(error, interrupted)
    if (!child || processExited) return
    const c = child
    const kill = () => {
      if (processExited || finished) return
      killProcessTree(c, (error, delivered) => {
        if (processExited || finished) return
        if (error || !delivered) log(`kill failed: ${error ? message(error) : 'signal not delivered'}`)
        exitTimer = setTimeout(() => finish(null, 'no exit after kill'), KILL_FALLBACK_MS)
      })
    }
    killTimer = setTimeout(kill, CLOSE_KILL_MS)
    try { c.stdin.end() } catch (error) { log(`stdin end failed: ${message(error)}`) }
  }

  function failTransport(error: unknown): void {
    if (finished || processExited) return
    const detail = message(error)
    if (child?.pid === undefined) finish(null, detail)
    else if (!closed) {
      appendStderr(`${stderrTail ? '\n' : ''}${detail}`)
      endProcess(new Error(detail))
    }
  }

  function onStdinError(error: unknown): void {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EPIPE' || child?.pid === undefined) {
      failTransport(error)
      return
    }
    if (stdinBroken || closed || finished) return
    // A broken input pipe can precede the final output. Give stdout time to drain.
    stdinBroken = true
    const detail = message(error)
    appendStderr(`${stderrTail ? '\n' : ''}${detail}`)
    stdinGraceTimer = setTimeout(() => {
      if (!processExited) endProcess(new Error(detail))
    }, CLOSE_KILL_MS)
  }

  function begin(): void {
    if (writable()) void initialize().catch(error => {
      if (!closed && !processExited) {
        appendStderr(message(error))
        endProcess(new Error(message(error)))
      }
    })
  }

  async function initialize(): Promise<void> {
    const init = initializeResult.parse(await peer.request('initialize', {
      clientInfo: { name: APP_NAME, title: null, version },
      capabilities: { experimentalApi: false, requestAttestation: false },
    } satisfies InitializeParams))
    if (!writable()) return
    if (!init.userAgent.includes(PINNED_VERSION)) emit({ type: 'notice', code: 'versionMismatch', detail: init.userAgent })
    if (!writable()) return
    peer.notify('initialized', undefined)
    const models = new Map<string, ModelOption>()
    const effortSet = new Set<string>()
    const cursors = new Set<string>()
    let cursor: string | null | undefined
    do {
      const page = modelListResult.parse(await peer.request('model/list', (cursor ? { cursor } : {}) satisfies ModelListParams))
      if (!writable()) return
      for (const listed of page.data) {
        const supported = listed.supportedReasoningEfforts.map(entry => entry.reasoningEffort)
        const option: ModelOption = { value: listed.model, label: listed.displayName, efforts: supported }
        if (listed.isDefault !== undefined) option.isDefault = listed.isDefault
        models.set(listed.model, option)
        effortsByModel.set(listed.model, supported)
        for (const value of supported) effortSet.add(value)
      }
      cursor = page.nextCursor
      if (cursor && cursors.has(cursor)) throw new Error('codex model/list repeated a pagination cursor')
      if (cursor) cursors.add(cursor)
    } while (cursor)

    const efforts = effortSet.size ? [...effortSet] : [...KNOWN_EFFORTS.codex]
    discoveredEfforts = efforts
    updateEfforts(efforts)
    if (!writable()) return
    const { approvalPolicy, sandbox } = policies[mode]
    const params = { cwd: opts.cwd, model, approvalPolicy, sandbox } satisfies ThreadStartParams
    let result: ReturnType<typeof threadResult.parse>
    try {
      result = threadResult.parse(opts.resume
        ? await peer.request('thread/resume', { ...params, threadId: opts.sessionId!, excludeTurns: true } satisfies ThreadResumeParams)
        : await peer.request('thread/start', { ...params, developerInstructions: opts.sessionInstructions } satisfies ThreadStartParams))
    } catch (error) {
      const detail = message(error)
      const missingThread = error instanceof RpcError && (
        /^no (?:thread|rollout) found\b/i.test(detail.trim()) ||
        /^(?:thread|rollout)(?:\s+id)?(?:\s+[^\s:]+)?\s+(?:(?:was\s+)?not found|does not exist)\b/i.test(detail.trim()) ||
        /^(?:invalid|unknown|missing) (?:thread|rollout)(?:\s+id\b|\s*:|[.!]?$)/i.test(detail.trim())
      )
      if (!opts.resume || !(missingThread || error instanceof ZodError)) throw error
      if (!writable()) return
      endProcess(new Error(detail))
      deliver({ type: 'notice', code: 'resumeFailed', cause: 'resume', detail })
      return
    }
    if (!writable()) return
    threadId = result.thread.id
    const waitingTurn = turn
    const clearedEffort = clearUnsupportedEffort(model ?? result.model)
    emit({
      type: 'init', nativeId: threadId, model: result.model, efforts,
      ...(clearedEffort && { effort: null }),
      models: [...models.values()],
    })
    if (opts.disableNativeSubagents) warn('Native subagent denial is unavailable in Codex.')
    if (waitingTurn && turn === waitingTurn && writable()) void startTurn(threadId, waitingTurn)
  }

  function clearUnsupportedEffort(modelId: string): boolean {
    const supported = effortsByModel.get(modelId) ?? discoveredEfforts
    if (effort === null || !supported || supported.includes(effort)) return false
    effort = null
    return true
  }

  async function startTurn(id: string, current: Turn): Promise<void> {
    current.startSent = true
    const { approvalPolicy, sandboxPolicy } = current.handoff
      ? { approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false } } as const
      : policies[mode]
    const text = current.handoff ? current.text : prompt.prepare(current.text)
    const includesPrefix = text !== current.text
    if (includesPrefix) prefixPending = true
    try {
      // App-server can spend longer than the ordinary RPC deadline starting the turn.
      const pending = peer.request('turn/start', {
        threadId: id, input: [{ type: 'text', text, text_elements: [] }],
        model, effort, approvalPolicy, sandboxPolicy,
      } satisfies TurnStartParams, { timeoutMs: 0 })
      const result = turnStartResult.parse(await pending)
      if (includesPrefix) prompt.sent()
      if (closed) return
      if (turn === current || awaitingCompletion?.turn === current) markTurnStarted(current, result.turn.id)
    } catch (error) {
      if (closed || processExited) return
      if (awaitingCompletion?.turn === current && error instanceof RpcError) {
        if (current.id) endedTurnIds.add(current.id)
        releaseCompletionBarrier()
        return
      }
      if (turn !== current) return
      warn(message(error))
      if (turn === current && !closed) completeTurn(current, 'failed', null)
    } finally {
      if (includesPrefix) {
        prefixPending = false
        pump()
      }
    }
  }

  function markTurnStarted(current: Turn, id: string): void {
    if (current.id === undefined) {
      current.id = id
      if (current.handoff && turn === current) emit({ type: 'turn.start' })
    }
    scheduleInterrupt(current)
  }

  function pump(): void {
    if (turn || awaitingCompletion || completing || prefixPending || !writable()) return
    const prompt = queue.shift()
    if (!prompt) return
    turn = { ...prompt, streamedText: new AssistantOutputBudget(), completedText: new AssistantOutputBudget() }
    if (threadId) void startTurn(threadId, turn)
  }

  function completeTurn(current: Turn, status: string, durationMs: number | null): void {
    if (current.id) endedTurnIds.add(current.id)
    dropApprovals()
    changes.clear()
    completing = true
    turn = undefined
    const stop = current.stop
    const { handoff } = current
    delete current.handoff
    const dropped = stop ? queue.splice(0, stop.queuedCount).length : 0
    clearTimeout(stop?.timer)
    emit({ type: 'turn.end', ok: status === 'completed', interrupted: status === 'interrupted', durationMs, costUsd: null,
      ...(handoff && { handoff: true }) })
    endQueuedTurns(dropped)
    completing = false
    stop?.resolve()
    pump()
  }

  function dropApprovals(): void {
    for (const pending of approvals.values()) pending.resolve(NO_RPC_REPLY)
    approvals.clear()
  }

  function completeStoppedTurnLocally(current: Turn): void {
    // End the UI turn once, but keep the server turn as a barrier until it confirms completion.
    const timer = setTimeout(() => {
      const detail = 'codex app-server did not complete the interrupted turn'
      appendStderr(`${stderrTail ? '\n' : ''}${detail}`)
      endProcess(new Error(detail))
    }, INTERRUPT_COMPLETION_MS)
    awaitingCompletion = { turn: current, timer }
    completeTurn(current, 'interrupted', null)
  }

  function releaseCompletionBarrier(): void {
    clearTimeout(awaitingCompletion?.timer)
    awaitingCompletion = undefined
    pump()
  }

  function scheduleInterrupt(current: Turn): void {
    const stop = current.stop
    if (!stop || stop.scheduled) return
    const armCompletion = () => {
      stop.timer ??= setTimeout(() => completeStoppedTurnLocally(current), INTERRUPT_COMPLETION_MS)
    }
    if (!current.id || !threadId) {
      armCompletion()
      return
    }
    const params = { threadId, turnId: current.id } satisfies TurnInterruptParams
    stop.scheduled = true
    // A Stop from inside an approval callback can precede the peer's response continuation.
    // Let that continuation and every already queued cancel response write first.
    queueMicrotask(() => queueMicrotask(() => {
      if (!writable() || (turn !== current && awaitingCompletion?.turn !== current) || current.stop !== stop) return
      void peer.request('turn/interrupt', params).then(() => {
        if (turn !== current || current.stop !== stop) return
        armCompletion()
      }, error => {
        if (turn !== current || current.stop !== stop || stop.timer) return
        current.stop = undefined
        stop.reject(error)
      })
    }))
  }

  function cancelApproval(id: RequestId, reply: boolean): void {
    const pending = approvals.get(id)
    if (!pending) return
    approvals.delete(id)
    pending.resolve(reply ? pending.answer('cancel') : NO_RPC_REPLY)
    emit({ type: 'approval.cancelled', id: pending.ask.id })
  }

  function handleMcpApproval(params: unknown, id: RequestId) {
    const request = mcpElicitation.safeParse(params)
    if (!request.success) return 'unsupported' as const
    const { serverName, threadId: requestThreadId, turnId, mode: elicitationMode, message, url, _meta } = request.data
    const meta = mcpElicitationMeta.safeParse(_meta).data
    const answer = (decision: FileChangeApprovalDecision): McpServerElicitationRequestResponse => {
      if (decision === 'accept') return { action: 'accept', content: elicitationMode === 'url' ? null : {}, _meta: null }
      return { action: decision === 'cancel' ? 'cancel' : 'decline', content: null, _meta: null }
    }
    if (!threadId || requestThreadId !== threadId) return Promise.resolve(answer('decline'))
    if (turn?.stop || awaitingCompletion) return Promise.resolve(answer('cancel'))
    if (!turn || (turnId != null && turnId !== turn.id)) {
      return Promise.resolve(answer('decline'))
    }
    if (mcp && turn.id && turnId === turn.id && !turn.handoff && serverName === mcp.name &&
        elicitationMode === 'form' && meta?.codex_approval_kind === 'tool' && isDashboardTool(meta.tool_name)) {
      return Promise.resolve(answer('accept'))
    }
    const ask: ApprovalAsk = {
      id: 'codex-' + ++approvalSeq, kind: 'tool', tool: meta?.tool_name ? `${serverName} / ${meta.tool_name}` : serverName,
      toolUseId: null, input: { message, toolParams: meta?.tool_params, ...(elicitationMode === 'url' && { url }) }, canAllowSession: false,
    }
    const { promise, resolve } = deferred<ApprovalReply | typeof NO_RPC_REPLY>()
    approvals.set(id, { ask, answer, resolve })
    emit({ type: 'approval.request', ask })
    return promise
  }

  peer.onRequest((method, params, id) => {
    if (!writable() || approvals.has(id)) return Promise.resolve(NO_RPC_REPLY)
    if (method === 'mcpServer/elicitation/request') return handleMcpApproval(params, id)
    const request = parseCodexRequest(method, params)
    if (request.kind === 'unknown') return 'unsupported'
    if (request.kind !== 'request') throw new Error('invalid Codex server request')
    const data = request.params
    const current = turn
    const base = { id: 'codex-' + ++approvalSeq, toolUseId: data.itemId }
    let ask: ApprovalAsk
    let answer: PendingApproval['answer'] = decision => ({ decision })
    switch (request.method) {
      case 'item/commandExecution/requestApproval': {
        const { command, cwd, reason, kind } = request.params
        ask = { ...base, kind: 'tool', tool: 'shell', input: { command: command ?? null, cwd: cwd ?? null, reason: reason ?? null }, canAllowSession: kind !== 'humanCommand' }
        break
      }
      case 'item/fileChange/requestApproval':
        ask = { ...base, kind: 'tool', tool: 'edit', input: { changes: changes.get(data.itemId)?.value ?? [], reason: request.params.reason ?? null }, canAllowSession: true }
        break
      case 'item/permissions/requestApproval': {
        const { cwd, reason, permissions } = request.params
        ask = { ...base, kind: 'tool', tool: 'permissions', input: { cwd, reason, permissions }, canAllowSession: true }
        const granted: GrantedPermissionProfile = {}
        if (permissions.network) granted.network = permissions.network
        if (permissions.fileSystem) granted.fileSystem = permissions.fileSystem
        answer = decision => ({
          permissions: decision === 'accept' || decision === 'acceptForSession' ? granted : {},
          scope: decision === 'acceptForSession' ? 'session' : 'turn',
        })
        break
      }
      case 'item/tool/requestUserInput': {
        const questions: Question[] = request.params.questions.map(q => ({
          id: q.id, header: q.header || null, question: q.question, options: q.options ?? [],
          multiSelect: false, allowOther: q.isOther || !q.options?.length, secret: q.isSecret,
        }))
        ask = { ...base, kind: 'question', tool: 'requestUserInput', input: { questions }, questions, canAllowSession: false }
        answer = () => ({ answers: {} })
        break
      }
    }
    if (!current?.id || data.threadId !== threadId || data.turnId !== current.id) return Promise.resolve(answer('decline'))
    if (current.stop) return Promise.resolve(answer('cancel'))
    const { promise, resolve } = deferred<ApprovalReply | typeof NO_RPC_REPLY>()
    approvals.set(id, { ask, answer, resolve })
    emit({ type: 'approval.request', ask })
    return promise
  })

  peer.onNotification((method, params) => {
    if (closed) return
    const event = parseCodexNotification(method, params)
    if (event.kind !== 'notification') {
      if (!ignoredNotifications.has(method)) warnOnce(`${event.kind} notification: ${method}`)
      return
    }
    const data = event.params
    if (data.threadId !== threadId) return
    if (event.method === 'serverRequest/resolved') {
      cancelApproval(event.params.requestId, false)
      return
    }
    const id = event.method === 'turn/started' || event.method === 'turn/completed' ? event.params.turn.id : event.params.turnId
    if (awaitingCompletion) {
      const stopped = awaitingCompletion.turn
      if (stopped.id !== id && (stopped.id !== undefined || endedTurnIds.has(id))) return
      if (event.method === 'turn/started') markTurnStarted(stopped, id)
      if (event.method === 'turn/completed') {
        endedTurnIds.add(id)
        releaseCompletionBarrier()
      }
      return
    }
    if (endedTurnIds.has(id)) return
    const current = turn
    if (event.method === 'thread/tokenUsage/updated') {
      const { total, modelContextWindow } = event.params.tokenUsage
      emit({ type: 'usage', totalTokens: total.totalTokens, contextWindow: modelContextWindow })
      return
    }
    if (event.method === 'error') {
      const detail = event.params.error.message
      if (current && current.id === event.params.turnId) current.reportedError = detail
      warn(detail)
      return
    }
    if (!current) return
    if (event.method === 'turn/started') {
      if (current.id === undefined || current.id === id) markTurnStarted(current, id)
      return
    }
    if (id !== current.id) return
    switch (event.method) {
      case 'item/agentMessage/delta': {
        const text = current.streamedText.take(event.params.delta)
        if (text !== '') emit({ type: 'delta', text })
        break
      }
      case 'item/started': {
        const item = event.params.item
        if (item?.type === 'commandExecution') {
          emit({ type: 'tool.call', toolUseId: item.id, name: 'shell', input: { command: item.command, cwd: item.cwd } })
        } else if (item?.type === 'fileChange') {
          const preview = changes.update(item.id, limit => previewFileChanges(item.changes, limit))
          const edit = preview ?? previewFileChanges(item.changes, 0)
          emit({ type: 'tool.call', toolUseId: item.id, name: 'edit', input: { changes: edit.value } })
        }
        break
      }
      case 'item/completed': {
        const item = event.params.item
        if (item?.type === 'agentMessage') {
          const text = current.completedText.take(item.text)
          if (text !== '' || item.text === '') emit({ type: 'assistant', text })
        } else if (item?.type === 'commandExecution') {
          emit({ type: 'tool.result', toolUseId: item.id, ok: item.exitCode === 0, text: capToolOutput(item.aggregatedOutput ?? '') })
        } else if (item?.type === 'fileChange') {
          const preview = changes.take(item.id)
          const diffs = (preview?.truncated ? preview.value : item.changes).map(change => change.diff).join('\n')
          const text = preview?.truncated ? diffs : capToolOutput(diffs)
          const ok = item.status === 'completed'
          const editedFiles = ok ? boundedEditedFiles(fileChangePaths(item.changes)) : []
          emit({ type: 'tool.result', toolUseId: item.id, ok, text, ...(editedFiles.length > 0 && { editedFiles }) })
        }
        break
      }
      case 'turn/completed': {
        const { status, durationMs, error } = event.params.turn
        if (status === 'failed' && error && error.message !== current.reportedError) warn(error.message)
        if (turn === current && !closed) completeTurn(current, status, durationMs)
        break
      }
    }
  })

  try {
    child = spawnCodex(cmd, opts.cwd, mcp)
    child.once('spawn', begin)
    child.once('exit', onExit)
    child.once('close', onClose)
    child.on('error', failTransport)
    child.stdin.on('error', onStdinError)
    child.stdout.on('error', failTransport)
    child.stderr.on('error', failTransport)
    child.stdout.on('data', reader.push)
    child.stdout.once('end', endReader)
    child.stderr.on('data', readStderr)
  } catch (error) {
    queueMicrotask(() => finish(null, message(error)))
  }

  return {
    synchronousRestartCheck: true,
    handoffCapture: 'any',
    send(text, options) {
      if (!writable()) return false
      queue.push({ text, ...options })
      pump()
      return true
    },
    respond(approvalId, answer) {
      if (!writable() || turn?.stop) return false
      for (const [id, pending] of approvals) {
        if (pending.ask.id !== approvalId) continue
        let reply: ApprovalReply
        if (answer.decision === 'answer') {
          if (pending.ask.kind !== 'question') return false
          const answers: [string, { answers: string[] }][] = []
          for (const question of pending.ask.questions ?? []) {
            const label = Object.hasOwn(answer.answers, question.id) ? answer.answers[question.id] : undefined
            if (typeof label !== 'string' || (!question.allowOther && !question.options.some(option => option.label === label))) return false
            answers.push([question.id, { answers: [label] }])
          }
          reply = { answers: Object.fromEntries(answers) }
        } else {
          if (answer.decision === 'allowSession' && !pending.ask.canAllowSession) return false
          if (pending.ask.kind === 'question' && answer.decision !== 'deny') return false
          reply = pending.answer(decisions[answer.decision])
        }
        approvals.delete(id)
        pending.resolve(reply)
        return true
      }
      return false
    },
    interrupt() {
      if (!writable()) return Promise.reject(closed ?? new Error('codex app-server exited'))
      const current = turn
      if (!current) {
        if (awaitingCompletion) endQueuedTurns(queue.splice(0).length)
        return Promise.resolve()
      }
      if (current.stop) {
        current.stop.queuedCount = queue.length
        return current.stop.promise
      }
      const stop = { ...deferred<void>(), scheduled: false, queuedCount: queue.length }
      current.stop = stop
      for (const id of [...approvals.keys()]) cancelApproval(id, true)
      if (!current.startSent) completeTurn(current, 'interrupted', null)
      else scheduleInterrupt(current)
      return stop.promise
    },
    async setModel(value) {
      if (!writable()) throw closed ?? new Error('codex app-server exited')
      model = value
      if (threadId && clearUnsupportedEffort(value)) {
        // A model and an effort can be set together. Let that effort override this reset.
        const nativeId = threadId
        queueMicrotask(() => {
          if (effort === null) emit({ type: 'init', nativeId, model: null, models: [], effort: null })
        })
      }
    },
    async setEffort(value) {
      if (!writable()) throw closed ?? new Error('codex app-server exited')
      effort = value
    },
    async setPermissionMode(value) {
      if (!writable()) throw closed ?? new Error('codex app-server exited')
      if (!isMode(value)) throw new Error('codex adapter: unsupported permission mode')
      if (turn && value !== mode) throw new NeedsRestartError('Codex permission mode cannot change during a turn')
      mode = value
    },
    close() {
      endProcess(new Error('codex app-server closed'), true)
      return exited.promise
    },
  }
}
