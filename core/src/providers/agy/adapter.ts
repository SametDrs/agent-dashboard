// agy ACP adapter: drives `agy acp` over JSON-RPC 2.0 NDJSON (probe facts:
// docs/superpowers/research/2026-11-30-agy-acp-probe.md).
//
// Lifecycle: spawn `agy acp` (+ `--dangerously-skip-permissions` for bypass, no shell, cwd as option) ->
// `initialize` -> `session/new` (or `session/resume`, falling back to `session/load` while dropping replay) ->
// apply initial model/effort/mode -> `init` event -> queued single-in-flight `session/prompt` turns -> `exit` once.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { APP_NAME } from '../../../../shared/appInfo'
import { copyCapabilities, KNOWN_EFFORTS, PROVIDER_CAPABILITIES } from '../capabilities'
import { createRpcPeer, RpcError } from '../jsonrpc'
import { createLineReader } from '../ndjson'
import {
  NeedsRestartError,
  PERMISSION_MODES,
  type AdapterEvent,
  type ApprovalAsk,
  type ProviderAdapter,
  type ProviderCapabilities,
  type ProviderSession,
  type StartOptions,
} from '../types'
import {
  AGY_MODE_WIRE,
  extractDiffs,
  extractEfforts,
  extractModels,
  formatToolContent,
  parseInitializeResult,
  parsePromptResult,
  parseRequestPermission,
  parseSessionResult,
  parseSessionUpdate,
  parseSetConfigOptionResult,
  supportsLoad,
  supportsResume,
  type CancelNotification,
  type InitializeRequest,
  type LoadSessionRequest,
  type NewSessionRequest,
  type PromptRequest,
  type RequestPermissionResponse,
  type ResumeSessionRequest,
  type SetSessionConfigOptionRequest,
  type SetSessionModeRequest,
} from './protocol'

export const AGY_EFFORTS = KNOWN_EFFORTS.agy
export const AGY_CAPABILITIES: Readonly<ProviderCapabilities> = PROVIDER_CAPABILITIES.agy
export const CLOSE_KILL_MS = 3000
/** After a delivered kill, force `exit` if the process still has not reported one. */
export const KILL_FALLBACK_MS = 2000
export const CONTROL_TIMEOUT_MS = 10_000
/** Startup (`initialize`, `session/new`, `session/load`) gets a longer budget. */
export const INITIALIZE_TIMEOUT_MS = 30_000
const STDERR_TAIL = 2048
/** After the process exits, wait at most this long for stdout/stderr to close before emitting `exit`. */
const CLOSE_GRACE_MS = 1000

export interface AgyAdapterOptions {
  /** Diagnostics sink (never receives prompt or secret contents). Default: console.warn. */
  log?: (msg: string) => void
  /** Delay between ending stdin and killing in `close()`. Default CLOSE_KILL_MS. */
  killDelayMs?: number
  /** Control request timeout. Default CONTROL_TIMEOUT_MS. */
  controlTimeoutMs?: number
  /** After the kill in `close()`, force `exit` after this long if none came. Default KILL_FALLBACK_MS. */
  killFallbackMs?: number
}

export function buildAgyArgs(opts: StartOptions): string[] {
  return opts.permissionMode === 'bypass' ? ['acp', '--dangerously-skip-permissions'] : ['acp']
}

/** Non-empty, no NUL, and cannot be read as a flag (no leading whitespace or '-'). */
function isSafeArg(v: unknown): v is string {
  return typeof v === 'string' && v !== '' && !/^[\s-]/.test(v) && !v.includes('\0')
}

function validate(opts: StartOptions): void {
  if (!PERMISSION_MODES.includes(opts.permissionMode)) {
    throw new Error('agy adapter: invalid permission mode')
  }
  if (!isSafeArg(opts.cwd)) throw new Error('agy adapter: invalid cwd')
  if (opts.model !== null && !isSafeArg(opts.model)) throw new Error('agy adapter: invalid model')
  if (opts.effort !== null && !(AGY_EFFORTS as readonly string[]).includes(opts.effort)) {
    throw new Error('agy adapter: invalid effort')
  }
  if (opts.resume) {
    if (typeof opts.sessionId !== 'string' || opts.sessionId === '' || opts.sessionId.includes('\0')) {
      throw new Error('agy adapter: resume requires a sessionId')
    }
  } else if (opts.sessionId !== null) {
    throw new Error('agy adapter: new session must have sessionId null')
  }
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase()
    if (upper === 'ELECTRON_RUN_AS_NODE' || upper === 'CODEX_THREAD_ID' || upper.startsWith('CODEX_SANDBOX')) continue
    env[k] = v
  }
  return env
}

interface PendingApproval {
  ask: ApprovalAsk
  allowOnce: string | null
  allowAlways: string | null
  rejectOnce: string | null
  resolve: (res: RequestPermissionResponse) => void
}

interface InterruptWaiter {
  seq: number
  resolve: () => void
  reject: (err: Error) => void
}

export function createAgyAdapter(
  cmd: { command: string; prefixArgs: string[] },
  adapterOpts: AgyAdapterOptions = {},
): ProviderAdapter {
  const log = adapterOpts.log ?? ((m: string) => console.warn(`[agy] ${m}`))
  const killDelayMs = adapterOpts.killDelayMs ?? CLOSE_KILL_MS
  const controlTimeoutMs = adapterOpts.controlTimeoutMs ?? CONTROL_TIMEOUT_MS
  const killFallbackMs = adapterOpts.killFallbackMs ?? KILL_FALLBACK_MS

  return {
    provider: 'agy',
    efforts: AGY_EFFORTS,
    capabilities: copyCapabilities(AGY_CAPABILITIES),
    start(opts, onEvent) {
      validate(opts)
      return startSession(cmd, opts, onEvent, log, killDelayMs, controlTimeoutMs, killFallbackMs)
    },
  }
}

function startSession(
  cmd: { command: string; prefixArgs: string[] },
  opts: StartOptions,
  onEvent: (e: AdapterEvent) => void,
  log: (msg: string) => void,
  killDelayMs: number,
  controlTimeoutMs: number,
  killFallbackMs: number,
): ProviderSession {
  let exited = false
  let exitEmitted = false
  let finishing = false
  let closing: Promise<void> | null = null
  let killTimer: NodeJS.Timeout | null = null
  let fallbackTimer: NodeJS.Timeout | null = null
  let graceTimer: NodeJS.Timeout | null = null
  let exitCode: number | null = null
  let killRequested = false

  let sessionId: string | null = null
  let droppingReplay = false
  let ready = false
  let startupFailed = false
  let readySettled = false
  let resolveReady!: () => void
  let rejectReady!: (err: Error) => void
  const readyPromise = new Promise<void>((res, rej) => {
    resolveReady = res
    rejectReady = rej
  })
  // Never surface as an unhandledRejection if startup fails while no control call awaits readyPromise.
  readyPromise.catch(() => {})

  const settleReadyOk = (): void => {
    if (readySettled) return
    readySettled = true
    ready = true
    resolveReady()
  }
  const settleReadyError = (err: Error): void => {
    if (readySettled) return
    readySettled = true
    startupFailed = true
    rejectReady(err)
  }

  let promptInFlight = false
  let promptSeq = 0
  let textBuf = ''
  const promptQueue: string[] = []
  const interruptWaiters: InterruptWaiter[] = []
  const approvals = new Map<string, PendingApproval>()
  const exitWaiters: (() => void)[] = []
  const droppedUpdates = new Set<string>()
  const droppedNotifs = new Set<string>()

  const emit = (e: AdapterEvent): void => {
    if (exitEmitted) return
    try {
      onEvent(e)
    } catch (err) {
      log(`event listener threw on ${e.type}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const logDroppedUpdate = (kind: string): void => {
    if (droppedUpdates.has(kind)) return
    droppedUpdates.add(kind)
    log(`dropped session/update kind ${kind}`)
  }

  const flushAssistant = (): void => {
    if (textBuf === '') return
    const text = textBuf
    textBuf = ''
    emit({ type: 'assistant', text })
  }

  const cancelPendingApprovals = (emitCancelled: boolean): boolean => {
    if (approvals.size === 0) return false
    const entries = [...approvals.entries()]
    approvals.clear()
    for (const [id, p] of entries) {
      p.resolve({ outcome: { outcome: 'cancelled' } })
      if (emitCancelled) emit({ type: 'approval.cancelled', id })
    }
    return true
  }

  const settleInterruptWaiters = (seq: number): void => {
    for (let i = interruptWaiters.length - 1; i >= 0; i--) {
      if (interruptWaiters[i].seq <= seq) {
        const [w] = interruptWaiters.splice(i, 1)
        w.resolve()
      }
    }
  }

  // ---- spawn ----
  let child: ChildProcessWithoutNullStreams | null = null
  try {
    child = spawn(cmd.command, [...cmd.prefixArgs, ...buildAgyArgs(opts)], {
      cwd: opts.cwd,
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    })
  } catch (err) {
    child = null
    const msg = err instanceof Error ? err.message : String(err)
    queueMicrotask(() => finish(null, msg))
  }

  // ---- JSON-RPC peer & streams ----
  const peer = createRpcPeer(
    {
      write(line) {
        if (exited || !child || child.stdin.destroyed || child.stdin.writableEnded) {
          throw new Error('agy stdin is closed')
        }
        child.stdin.write(line)
      },
    },
    { jsonrpcField: true, log },
  )

  const reader = createLineReader(
    (line) => peer.push(line),
    () => log('dropped oversized stdout line'),
  )
  let readerEnded = false
  let stderrEnded = false
  let stderrTail = ''
  const stderrDec = new StringDecoder('utf8')

  const pushStderr = (s: string): void => {
    if (exitEmitted || s === '') return
    stderrTail += s
    if (stderrTail.length > STDERR_TAIL) {
      stderrTail = stderrTail.slice(stderrTail.length - STDERR_TAIL)
      const c0 = stderrTail.charCodeAt(0)
      if (c0 >= 0xdc00 && c0 <= 0xdfff) stderrTail = stderrTail.slice(1)
    }
  }
  const endReader = (): void => {
    if (readerEnded) return
    readerEnded = true
    reader.end()
  }
  const endStderr = (): void => {
    if (stderrEnded) return
    stderrEnded = true
    pushStderr(stderrDec.end())
  }

  function finish(code: number | null, extraErr?: string): void {
    if (finishing) return
    finishing = true
    exited = true
    if (killTimer) clearTimeout(killTimer)
    if (graceTimer) clearTimeout(graceTimer)
    if (fallbackTimer) clearTimeout(fallbackTimer)
    killTimer = graceTimer = fallbackTimer = null
    endReader()
    endStderr()
    const exitErr = new Error('agy process exited')
    peer.close(exitErr)
    if (child) {
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }
    if (extraErr) pushStderr((stderrTail && !stderrTail.endsWith('\n') ? '\n' : '') + extraErr)
    settleReadyError(exitErr)
    for (const w of interruptWaiters.splice(0)) w.reject(exitErr)
    promptQueue.length = 0
    promptInFlight = false
    textBuf = ''
    cancelPendingApprovals(false)
    const e: AdapterEvent = { type: 'exit', code, stderrTail }
    // Set before the listener runs: anything it triggers re-entrantly is a no-op.
    exitEmitted = true
    try {
      onEvent(e)
    } catch (listenerErr) {
      log(`event listener threw on exit: ${listenerErr instanceof Error ? listenerErr.message : String(listenerErr)}`)
    }
    for (const w of exitWaiters.splice(0)) w()
  }

  function closeSession(): Promise<void> {
    if (closing) return closing
    closing = new Promise<void>((resolve) => {
      if (exitEmitted) return resolve()
      exitWaiters.push(resolve)
      if (child && !exited) {
        try {
          child.stdin.end()
        } catch (err) {
          log(`stdin end failed: ${err instanceof Error ? err.message : String(err)}`)
        }
        const c = child
        killTimer = setTimeout(() => {
          killTimer = null
          if (exited) return
          killRequested = true
          try {
            const delivered = c.kill('SIGKILL')
            if (!delivered) log('kill failed: signal not delivered')
            fallbackTimer = setTimeout(() => {
              fallbackTimer = null
              if (delivered) log('no exit after kill; forcing exit')
              finish(exitCode, delivered ? undefined : 'kill failed')
            }, killFallbackMs)
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code
            log(`kill failed: ${code ?? (err instanceof Error ? err.message : String(err))}`)
            if (code !== 'ESRCH') finish(null, err instanceof Error ? err.message : String(err))
            else {
              fallbackTimer = setTimeout(() => {
                fallbackTimer = null
                log('no exit after kill; forcing exit')
                finish(exitCode)
              }, killFallbackMs)
            }
          }
        }, killDelayMs)
      }
    })
    return closing
  }

  // ---- RPC inbound handlers ----
  peer.onNotification((method, params) => {
    if (exited || exitEmitted) return
    if (method !== 'session/update') {
      if (!droppedNotifs.has(method)) {
        droppedNotifs.add(method)
        log(`dropped unknown notification ${method}`)
      }
      return
    }
    if (droppingReplay || sessionId === null) return
    const parsed = parseSessionUpdate(params)
    if (!parsed.known) {
      logDroppedUpdate(parsed.kind)
      return
    }
    if (parsed.sessionId !== sessionId) {
      logDroppedUpdate('foreign-session')
      return
    }
    const u = parsed.update
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        if (u.content?.type === 'text' && typeof u.content.text === 'string' && u.content.text !== '') {
          textBuf += u.content.text
          emit({ type: 'delta', text: u.content.text })
        }
        return
      }
      case 'tool_call': {
        flushAssistant()
        const name = u.kind || u.title || u.name || 'tool'
        const input = u.rawInput !== undefined ? u.rawInput : (u.args ?? {})
        emit({ type: 'tool.call', toolUseId: u.toolCallId, name, input })
        return
      }
      case 'tool_call_update': {
        if (u.status === 'completed' || u.status === 'failed') {
          emit({
            type: 'tool.result',
            toolUseId: u.toolCallId,
            ok: u.status === 'completed',
            text: formatToolContent(u.content, u.rawOutput),
          })
        }
        return
      }
      case 'usage_update': {
        emit({
          type: 'usage',
          totalTokens: typeof u.used === 'number' ? u.used : null,
          contextWindow: typeof u.size === 'number' ? u.size : null,
        })
        return
      }
      case 'available_commands_update':
      case 'session_info_update':
      case 'agent_thought_chunk':
      case 'plan':
      case 'user_message_chunk':
      case 'config_option_update':
      case 'current_mode_update':
        logDroppedUpdate(u.sessionUpdate)
        return
    }
  })

  peer.onRequest((method, params, id) => {
    if (method !== 'session/request_permission') return 'unsupported'
    if (exited || exitEmitted || droppingReplay || sessionId === null) {
      return Promise.resolve<RequestPermissionResponse>({ outcome: { outcome: 'cancelled' } })
    }
    const parsed = parseRequestPermission(params)
    if (!parsed || parsed.sessionId !== sessionId) {
      if (!parsed) log('invalid session/request_permission params')
      return Promise.resolve<RequestPermissionResponse>({ outcome: { outcome: 'cancelled' } })
    }
    const approvalId = String(id)
    if (approvals.has(approvalId)) {
      log('duplicate session/request_permission id ignored')
      return Promise.resolve<RequestPermissionResponse>({ outcome: { outcome: 'cancelled' } })
    }
    const tc = parsed.toolCall
    const diffs = extractDiffs(tc.content)
    const input: Record<string, unknown> = {
      title: tc.title ?? null,
      rawInput: tc.rawInput !== undefined ? tc.rawInput : (tc.args ?? null),
      ...(diffs.length > 0 ? { diff: diffs } : {}),
    }
    const allowOnce = parsed.options.find((o) => o.kind === 'allow_once')?.optionId ?? null
    const allowAlways = parsed.options.find((o) => o.kind === 'allow_always')?.optionId ?? null
    const rejectOnce = parsed.options.find((o) => o.kind === 'reject_once')?.optionId ?? null
    const ask: ApprovalAsk = {
      id: approvalId,
      tool: tc.kind || tc.title || tc.name || 'tool',
      toolUseId: tc.toolCallId || null,
      kind: 'tool',
      input,
      canAllowSession: AGY_CAPABILITIES.allowSession && allowAlways !== null,
    }
    return new Promise<RequestPermissionResponse>((resolve) => {
      approvals.set(approvalId, { ask, allowOnce, allowAlways, rejectOnce, resolve })
      emit({ type: 'approval.request', ask })
    })
  })

  if (child) {
    const c = child
    c.stdin.on('error', (err) => {
      if (!exitEmitted) log(`stdin error: ${(err as NodeJS.ErrnoException).code ?? err.message}`)
    })
    c.stdout.on('data', (chunk: Buffer) => {
      if (!exitEmitted) reader.push(chunk)
    })
    c.stdout.on('end', endReader)
    c.stdout.on('error', (err) => {
      if (!exitEmitted) log(`stdout error: ${err.message}`)
    })
    c.stderr.on('data', (chunk: Buffer) => pushStderr(stderrDec.write(chunk)))
    c.stderr.on('end', endStderr)
    c.stderr.on('error', (err) => {
      if (!exitEmitted) log(`stderr error: ${err.message}`)
    })
    c.on('error', (err) => {
      if (exitEmitted) return
      log(`process error: ${err.message}`)
      const code = (err as NodeJS.ErrnoException).code
      if (c.pid === undefined) {
        finish(null, err.message)
      } else if (killRequested && code !== 'ESRCH') {
        finish(null, err.message)
      }
    })
    c.on('exit', (code) => {
      if (finishing) return
      exited = true
      exitCode = code
      if (fallbackTimer) clearTimeout(fallbackTimer)
      fallbackTimer = null
      if (!graceTimer) graceTimer = setTimeout(() => finish(exitCode), CLOSE_GRACE_MS)
    })
    c.on('close', (code) => finish(code ?? exitCode))
  }

  // ---- prompt loop (ACP allows one prompt in flight at a time) ----
  function startNextPrompt(): void {
    if (exited || exitEmitted || closing !== null || !ready || promptInFlight || promptQueue.length === 0 || !sessionId) return
    const text = promptQueue.shift()!
    promptInFlight = true
    const seq = ++promptSeq
    textBuf = ''
    const startedAt = Date.now()
    const req: PromptRequest = { sessionId, prompt: [{ type: 'text', text }] }
    peer.request('session/prompt', req, { timeoutMs: 0 }).then(
      (rawResult) => {
        if (exited || exitEmitted) return
        flushAssistant()
        cancelPendingApprovals(false)
        const parsed = parsePromptResult(rawResult)
        const stopReason = parsed?.stopReason ?? 'end_turn'
        const interrupted = stopReason === 'cancelled'
        const ok = stopReason === 'end_turn'
        promptInFlight = false
        emit({
          type: 'turn.end',
          ok,
          interrupted,
          durationMs: Date.now() - startedAt,
          costUsd: null,
        })
        settleInterruptWaiters(seq)
        startNextPrompt()
      },
      (err: unknown) => {
        if (exited || exitEmitted) return
        log(`session/prompt failed: ${err instanceof Error ? err.message : String(err)}`)
        flushAssistant()
        cancelPendingApprovals(false)
        promptInFlight = false
        emit({
          type: 'turn.end',
          ok: false,
          interrupted: false,
          durationMs: Date.now() - startedAt,
          costUsd: null,
        })
        settleInterruptWaiters(seq)
        startNextPrompt()
      },
    )
  }

  // ---- startup handshake ----
  async function startup(): Promise<void> {
    const initParams: InitializeRequest = {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: APP_NAME, version: '0.1.0' },
    }
    const rawInit = await peer.request('initialize', initParams, { timeoutMs: INITIALIZE_TIMEOUT_MS })
    if (exited || exitEmitted) return
    const initRes = parseInitializeResult(rawInit)
    if (!initRes) throw new Error('agy adapter: invalid initialize response')

    let rawSess: unknown
    if (!opts.resume) {
      const req: NewSessionRequest = { cwd: opts.cwd, mcpServers: [] }
      rawSess = await peer.request('session/new', req, { timeoutMs: INITIALIZE_TIMEOUT_MS })
    } else {
      const wantedId = opts.sessionId!
      const canResume = supportsResume(initRes)
      const canLoad = supportsLoad(initRes)
      if (!canResume && !canLoad) {
        const detail = 'agent does not support resuming sessions'
        emit({ type: 'notice', code: 'resumeFailed', detail })
        settleReadyError(new Error(detail))
        void closeSession()
        return
      }
      let resumed = false
      if (canResume) {
        try {
          const req: ResumeSessionRequest = { sessionId: wantedId, cwd: opts.cwd, mcpServers: [] }
          rawSess = await peer.request('session/resume', req, { timeoutMs: INITIALIZE_TIMEOUT_MS })
          resumed = true
        } catch (err) {
          if (exited || exitEmitted) return
          if (!(err instanceof RpcError) || !canLoad) {
            const detail = err instanceof Error ? err.message : String(err)
            emit({ type: 'notice', code: 'resumeFailed', detail })
            settleReadyError(err instanceof Error ? err : new Error(detail))
            void closeSession()
            return
          }
          log(`session/resume failed (${err.code}); falling back to session/load`)
        }
      }
      if (!resumed) {
        droppingReplay = true
        try {
          const req: LoadSessionRequest = { sessionId: wantedId, cwd: opts.cwd, mcpServers: [] }
          rawSess = await peer.request('session/load', req, { timeoutMs: INITIALIZE_TIMEOUT_MS })
        } catch (err) {
          droppingReplay = false
          if (exited || exitEmitted) return
          const detail = err instanceof Error ? err.message : String(err)
          emit({ type: 'notice', code: 'resumeFailed', detail })
          settleReadyError(err instanceof Error ? err : new Error(detail))
          void closeSession()
          return
        }
        // Clear synchronously before any further await (RpcPeer pauses dispatch until next setImmediate).
        droppingReplay = false
      }
    }

    if (exited || exitEmitted) return
    const sessRes = parseSessionResult(rawSess)
    const resolvedId = sessRes?.sessionId || (opts.resume ? opts.sessionId : null)
    if (!resolvedId) throw new Error('agy adapter: session response missing sessionId')
    // Register synchronously right after session/new|resume|load resolves, before any further await.
    sessionId = resolvedId

    const models = sessRes ? extractModels(sessRes) : []
    let resolvedModel: string | null = sessRes?.models?.currentModelId ?? null
    let efforts = sessRes ? extractEfforts(sessRes.configOptions) : undefined

    if (opts.model !== null) {
      try {
        await peer.request('session/set_model', { sessionId, modelId: opts.model }, { timeoutMs: controlTimeoutMs })
        if (exited || exitEmitted) return
        resolvedModel = opts.model
      } catch (err) {
        if (exited || exitEmitted) return
        log(`initial set_model failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (opts.effort !== null) {
      try {
        const req: SetSessionConfigOptionRequest = { sessionId, configId: 'thought_level', value: opts.effort }
        const cfgRaw = await peer.request('session/set_config_option', req, { timeoutMs: controlTimeoutMs })
        if (exited || exitEmitted) return
        const cfg = parseSetConfigOptionResult(cfgRaw)
        const updatedEfforts = cfg ? extractEfforts(cfg.configOptions) : undefined
        if (updatedEfforts) efforts = updatedEfforts
      } catch (err) {
        if (exited || exitEmitted) return
        log(`initial set_config_option thought_level failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (opts.permissionMode !== 'bypass') {
      const wireMode = AGY_MODE_WIRE[opts.permissionMode]
      const currentWire = sessRes?.modes?.currentModeId ?? null
      if (opts.permissionMode !== 'ask' || (currentWire !== null && currentWire !== wireMode)) {
        try {
          const req: SetSessionModeRequest = { sessionId, modeId: wireMode }
          await peer.request('session/set_mode', req, { timeoutMs: controlTimeoutMs })
          if (exited || exitEmitted) return
        } catch (err) {
          if (exited || exitEmitted) return
          log(`initial set_mode failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }

    if (exited || exitEmitted) return
    settleReadyOk()
    emit({
      type: 'init',
      nativeId: sessionId,
      model: resolvedModel,
      models,
      ...(efforts ? { efforts } : {}),
    })
    startNextPrompt()
  }

  if (child) {
    void startup().catch((err: unknown) => {
      if (exited || exitEmitted) return
      const e = err instanceof Error ? err : new Error(String(err))
      log(`startup failed: ${e.message}`)
      settleReadyError(e)
      void closeSession()
    })
  }

  return {
    send(text) {
      if (exited || exitEmitted || closing !== null || startupFailed) return false
      promptQueue.push(text)
      if (ready && !promptInFlight) startNextPrompt()
      return true
    },
    respond(approvalId, answer) {
      if (exited || exitEmitted) return false
      const p = approvals.get(approvalId)
      if (!p) return false
      let optionId: string | null = null
      switch (answer.decision) {
        case 'allow':
          optionId = p.allowOnce
          break
        case 'allowSession':
          optionId = AGY_CAPABILITIES.allowSession ? p.allowAlways : null
          break
        case 'deny':
          optionId = p.rejectOnce
          break
        default:
          optionId = null
      }
      if (!optionId) return false
      approvals.delete(approvalId)
      p.resolve({ outcome: { outcome: 'selected', optionId } })
      return true
    },
    interrupt() {
      if (exited || exitEmitted) return Promise.reject(new Error('agy process exited'))
      promptQueue.length = 0
      if (!promptInFlight || !sessionId) {
        cancelPendingApprovals(true)
        return Promise.resolve()
      }
      const seq = promptSeq
      const sid = sessionId
      const hadPending = cancelPendingApprovals(true)
      if (exited || exitEmitted) return Promise.reject(new Error('agy process exited'))
      if (!promptInFlight || promptSeq !== seq) return Promise.resolve()
      const done = new Promise<void>((resolve, reject) => {
        interruptWaiters.push({ seq, resolve, reject })
      })
      const sendCancel = (): void => {
        if (exited || exitEmitted || !promptInFlight || promptSeq !== seq) return
        const note: CancelNotification = { sessionId: sid }
        peer.notify('session/cancel', note)
      }
      if (hadPending) {
        // RpcPeer writes the permission response in a `.then` microtask queued by p.resolve() above.
        // Defer session/cancel by one microtask so every cancelled permission reply is written first.
        queueMicrotask(sendCancel)
      } else {
        sendCancel()
      }
      return done
    },
    async setModel(model) {
      if (!isSafeArg(model)) throw new Error('agy adapter: invalid model')
      if (exited || exitEmitted || closing !== null) throw new Error('agy process exited')
      if (!ready) await readyPromise
      if (exited || exitEmitted || closing !== null || !sessionId) throw new Error('agy process exited')
      await peer.request('session/set_model', { sessionId, modelId: model }, { timeoutMs: controlTimeoutMs })
    },
    async setPermissionMode(mode) {
      if (!PERMISSION_MODES.includes(mode)) throw new Error('agy adapter: invalid permission mode')
      if (exited || exitEmitted) throw new Error('agy process exited')
      const isBypass = opts.permissionMode === 'bypass'
      if ((mode === 'bypass') !== isBypass) {
        throw new NeedsRestartError('agy bypass permission mode requires a process restart')
      }
      if (closing !== null) throw new Error('agy process exited')
      if (mode === 'bypass') {
        emit({ type: 'mode', permissionMode: 'bypass' })
        return
      }
      if (!ready) await readyPromise
      if (exited || exitEmitted || closing !== null || !sessionId) throw new Error('agy process exited')
      const req: SetSessionModeRequest = { sessionId, modeId: AGY_MODE_WIRE[mode] }
      await peer.request('session/set_mode', req, { timeoutMs: controlTimeoutMs })
      if (exited || exitEmitted) return
      emit({ type: 'mode', permissionMode: mode })
    },
    async setEffort(effort) {
      if (!isSafeArg(effort)) throw new Error('agy adapter: invalid effort')
      if (exited || exitEmitted || closing !== null) throw new Error('agy process exited')
      if (!ready) await readyPromise
      if (exited || exitEmitted || closing !== null || !sessionId) throw new Error('agy process exited')
      const req: SetSessionConfigOptionRequest = { sessionId, configId: 'thought_level', value: effort }
      await peer.request('session/set_config_option', req, { timeoutMs: controlTimeoutMs })
    },
    close() {
      return closeSession()
    },
  }
}
