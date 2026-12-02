// agy ACP adapter: drives `agy acp` over JSON-RPC 2.0 NDJSON (probe facts:
// docs/superpowers/research/2026-11-30-agy-acp-probe.md).
//
// Lifecycle: spawn `agy acp` (+ `--dangerously-skip-permissions` for bypass, no shell, cwd as option) ->
// `initialize` -> `session/new` (or `session/resume`, falling back to `session/load` while dropping replay) ->
// apply initial model/effort/mode -> `init` event -> queued single-in-flight `session/prompt` turns -> `exit` once.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { clearImmediate, setImmediate } from 'node:timers'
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

/** Monotonic generation counter so approval ids are never reused across adapter sessions/restarts. */
let nextSessionGen = 0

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

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/** ACP / LSP request cancellation error code (-32800). */
function isCancelRpcError(err: unknown): boolean {
  return err instanceof RpcError && err.code === -32800
}

interface PendingApproval {
  wireKey: string
  ask: ApprovalAsk
  allowOnce: string | null
  allowAlways: string | null
  rejectOption: string | null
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
  const sessionGen = ++nextSessionGen
  // processExited gates outbound writes; exitEmitted gates inbound events after stdout drains.
  let processExited = false
  let exitEmitted = false
  let finishing = false
  let closing: Promise<void> | null = null
  let killTimer: NodeJS.Timeout | null = null
  let fallbackTimer: NodeJS.Timeout | null = null
  let graceTimer: NodeJS.Timeout | null = null
  let closeImmediate: NodeJS.Immediate | null = null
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

  let currentModel: string | null = null
  let currentModels: { value: string; label: string }[] = []
  let currentEfforts: readonly string[] = AGY_EFFORTS

  let promptInFlight = false
  let promptSeq = 0
  let cancellingPromptSeq: number | null = null
  let cancelledQueuedCount = 0
  let nextApprovalSeq = 0
  let textBuf = ''
  const promptQueue: string[] = []
  const interruptWaiters: InterruptWaiter[] = []
  const approvals = new Map<string, PendingApproval>()
  const pendingWireIds = new Set<string>()
  const toolOutputBuf = new Map<string, string>()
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

  const emitDroppedTurns = (count: number, interrupted: boolean): void => {
    for (let i = 0; i < count; i++) {
      emit({ type: 'turn.end', ok: false, interrupted, durationMs: null, costUsd: null })
    }
  }

  const drainCancelledQueued = (): void => {
    const count = cancelledQueuedCount
    cancelledQueuedCount = 0
    emitDroppedTurns(count, true)
  }

  const drainQueuedPrompts = (interrupted: boolean): void => {
    const count = promptQueue.length
    promptQueue.length = 0
    emitDroppedTurns(count, interrupted)
  }

  const cancelPendingApprovals = (emitCancelled: boolean): boolean => {
    if (approvals.size === 0) return false
    const entries = [...approvals.entries()]
    approvals.clear()
    pendingWireIds.clear()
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

  const rejectInterruptWaiters = (seq: number, err: Error): void => {
    for (let i = interruptWaiters.length - 1; i >= 0; i--) {
      if (interruptWaiters[i].seq <= seq) {
        const [w] = interruptWaiters.splice(i, 1)
        w.reject(err)
      }
    }
  }

  const failStartup = (detail: string, noticeCode?: 'versionMismatch' | 'resumeFailed'): void => {
    if (exitEmitted) return
    settleReadyError(new Error(detail))
    // Emit queued turn completions before notice/detach so SessionManager still records them.
    drainQueuedPrompts(false)
    if (noticeCode && closing === null) emit({ type: 'notice', code: noticeCode, detail })
    void closeSession()
  }

  // ---- spawn ----
  let child: ChildProcessWithoutNullStreams | null = null
  try {
    const prefixArgs = opts.permissionMode === 'bypass'
      ? cmd.prefixArgs
      : cmd.prefixArgs.filter((a) => a !== '--dangerously-skip-permissions')
    child = spawn(cmd.command, [...prefixArgs, ...buildAgyArgs(opts)], {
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
        if (processExited || !child || child.stdin.destroyed || child.stdin.writableEnded) {
          throw new Error('agy process exited')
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
    processExited = true
    if (killTimer) clearTimeout(killTimer)
    if (graceTimer) clearTimeout(graceTimer)
    if (fallbackTimer) clearTimeout(fallbackTimer)
    if (closeImmediate) clearImmediate(closeImmediate)
    killTimer = graceTimer = fallbackTimer = closeImmediate = null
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
    const queuedCount = cancelledQueuedCount + promptQueue.length
    if (promptInFlight && queuedCount > 0) {
      // Running prompt ends first (interrupted:false), then each queued prompt (interrupted:true).
      emit({ type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null })
      cancelledQueuedCount = 0
      promptQueue.length = 0
      emitDroppedTurns(queuedCount, true)
    } else {
      drainCancelledQueued()
      drainQueuedPrompts(false)
    }
    for (const w of interruptWaiters.splice(0)) w.reject(exitErr)
    promptInFlight = false
    cancellingPromptSeq = null
    textBuf = ''
    toolOutputBuf.clear()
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
      if (child && !processExited) {
        try {
          child.stdin.end()
        } catch (err) {
          log(`stdin end failed: ${err instanceof Error ? err.message : String(err)}`)
        }
        const c = child
        killTimer = setTimeout(() => {
          killTimer = null
          if (processExited) return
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
    if (exitEmitted) return
    if (closing !== null && !ready) return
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
        const initialText = formatToolContent(u.content)
        if (initialText !== '') toolOutputBuf.set(u.toolCallId, initialText)
        emit({ type: 'tool.call', toolUseId: u.toolCallId, name, input })
        return
      }
      case 'tool_call_update': {
        const updateText = formatToolContent(u.content, u.rawOutput)
        if (u.status === 'completed' || u.status === 'failed') {
          const prior = toolOutputBuf.get(u.toolCallId) ?? ''
          toolOutputBuf.delete(u.toolCallId)
          emit({
            type: 'tool.result',
            toolUseId: u.toolCallId,
            ok: u.status === 'completed',
            text: updateText !== '' ? updateText : prior,
          })
        } else if (updateText !== '') {
          toolOutputBuf.set(u.toolCallId, updateText)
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
      case 'config_option_update': {
        const nextEfforts = extractEfforts(u.configOptions)
        if (nextEfforts !== undefined && !sameList(nextEfforts, currentEfforts)) {
          currentEfforts = nextEfforts
          if (ready && closing === null) {
            emit({
              type: 'init',
              nativeId: sessionId,
              model: currentModel,
              models: currentModels,
              efforts: [...currentEfforts],
            })
          }
        }
        return
      }
      case 'available_commands_update':
      case 'session_info_update':
      case 'agent_thought_chunk':
      case 'plan':
      case 'user_message_chunk':
      case 'current_mode_update':
        logDroppedUpdate(u.sessionUpdate)
        return
    }
  })

  peer.onRequest((method, params, id) => {
    if (method !== 'session/request_permission') return 'unsupported'
    if (processExited || exitEmitted || closing !== null || droppingReplay || sessionId === null) {
      return Promise.resolve<RequestPermissionResponse>({ outcome: { outcome: 'cancelled' } })
    }
    // Permission arriving after Stop (session/cancel sent, prompt still settling) is answered cancelled immediately.
    if (promptInFlight && cancellingPromptSeq === promptSeq) {
      return Promise.resolve<RequestPermissionResponse>({ outcome: { outcome: 'cancelled' } })
    }
    const parsed = parseRequestPermission(params)
    if (!parsed || parsed.sessionId !== sessionId) {
      if (!parsed) log('invalid session/request_permission params')
      return Promise.resolve<RequestPermissionResponse>({ outcome: { outcome: 'cancelled' } })
    }
    const wireKey = `${typeof id === 'number' ? 'n' : 's'}:${id}`
    if (pendingWireIds.has(wireKey)) {
      log('duplicate session/request_permission id ignored')
      return Promise.resolve<RequestPermissionResponse>({ outcome: { outcome: 'cancelled' } })
    }
    const approvalId = `agy-${sessionGen}-${++nextApprovalSeq}`
    const tc = parsed.toolCall
    const diffs = extractDiffs(tc.content)
    const input: Record<string, unknown> = {
      title: tc.title ?? null,
      rawInput: tc.rawInput !== undefined ? tc.rawInput : (tc.args ?? null),
      ...(diffs.length > 0 ? { diff: diffs } : {}),
    }
    const allowOnce = parsed.options.find((o) => o.kind === 'allow_once')?.optionId ?? null
    const allowAlways = parsed.options.find((o) => o.kind === 'allow_always')?.optionId ?? null
    const rejectOption =
      parsed.options.find((o) => o.kind === 'reject_once')?.optionId ??
      parsed.options.find((o) => o.kind.startsWith('reject_'))?.optionId ??
      null
    const ask: ApprovalAsk = {
      id: approvalId,
      tool: tc.kind || tc.title || tc.name || 'tool',
      toolUseId: tc.toolCallId || null,
      kind: 'tool',
      input,
      canAllowSession: AGY_CAPABILITIES.allowSession && allowAlways !== null,
    }
    return new Promise<RequestPermissionResponse>((resolve) => {
      pendingWireIds.add(wireKey)
      approvals.set(approvalId, { wireKey, ask, allowOnce, allowAlways, rejectOption, resolve })
      emit({ type: 'approval.request', ask })
    })
  })

  if (child) {
    const c = child
    c.stdin.on('error', (err) => {
      if (exitEmitted) return
      log(`stdin error: ${(err as NodeJS.ErrnoException).code ?? err.message}`)
      if (!processExited && !finishing && closing === null && c.pid !== undefined) {
        void closeSession()
      }
    })
    c.stdin.on('close', () => {
      if (exitEmitted) return
      if (!processExited && !finishing && closing === null && c.pid !== undefined) {
        log('stdin closed unexpectedly')
        void closeSession()
      }
    })
    c.stdout.on('data', (chunk: Buffer) => {
      if (!exitEmitted) reader.push(chunk)
    })
    c.stdout.on('end', () => {
      endReader()
      // Stdout closing while the process stays alive is a transport failure: close the child.
      if (!processExited && !finishing && closing === null && c.pid !== undefined) {
        void closeSession()
      }
    })
    c.stdout.on('error', (err) => {
      if (exitEmitted) return
      log(`stdout error: ${err.message}`)
      endReader()
      if (!processExited && !finishing && closing === null && c.pid !== undefined) {
        void closeSession()
      }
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
      processExited = true
      exitCode = code
      if (fallbackTimer) clearTimeout(fallbackTimer)
      fallbackTimer = null
      if (!graceTimer) graceTimer = setTimeout(() => finish(exitCode), CLOSE_GRACE_MS)
    })
    c.on('close', (code) => {
      if (finishing) return
      processExited = true
      exitCode = code ?? exitCode
      endReader()
      endStderr()
      // Allow one setImmediate turn so RpcPeer drains messages queued after a response pause before finish().
      if (!closeImmediate) {
        closeImmediate = setImmediate(() => {
          closeImmediate = null
          finish(exitCode)
        })
      }
    })
  }

  // ---- prompt loop (ACP allows one prompt in flight at a time) ----
  function startNextPrompt(): void {
    if (processExited || exitEmitted || closing !== null || !ready || promptInFlight || promptQueue.length === 0 || !sessionId) return
    // Flush any trailing chunks emitted after the previous prompt response before resetting the buffer.
    flushAssistant()
    // Re-check state after flush: a synchronous listener may have called interrupt() or close().
    if (processExited || exitEmitted || closing !== null || !ready || promptInFlight || promptQueue.length === 0 || !sessionId) return
    const text = promptQueue.shift()!
    promptInFlight = true
    const seq = ++promptSeq
    cancellingPromptSeq = null
    textBuf = ''
    toolOutputBuf.clear()
    const startedAt = Date.now()
    const req: PromptRequest = { sessionId, prompt: [{ type: 'text', text }] }
    peer.request('session/prompt', req, { timeoutMs: 0 }).then(
      (rawResult) => {
        if (exitEmitted) return
        flushAssistant()
        cancelPendingApprovals(false)
        toolOutputBuf.clear()
        cancellingPromptSeq = null
        const parsed = parsePromptResult(rawResult)
        if (!parsed) log('malformed session/prompt response')
        const stopReason = parsed?.stopReason ?? null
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
        drainCancelledQueued()
        settleInterruptWaiters(seq)
        startNextPrompt()
      },
      (err: unknown) => {
        if (exitEmitted) return
        const wasCancelling = cancellingPromptSeq === seq
        cancellingPromptSeq = null
        const isCancel = wasCancelling && isCancelRpcError(err)
        log(`session/prompt failed: ${err instanceof Error ? err.message : String(err)}`)
        flushAssistant()
        cancelPendingApprovals(false)
        toolOutputBuf.clear()
        promptInFlight = false
        emit({
          type: 'turn.end',
          ok: false,
          interrupted: isCancel,
          durationMs: Date.now() - startedAt,
          costUsd: null,
        })
        drainCancelledQueued()
        if (wasCancelling && !isCancel) {
          rejectInterruptWaiters(seq, err instanceof Error ? err : new Error(String(err)))
        } else {
          settleInterruptWaiters(seq)
        }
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
    if (exitEmitted || closing !== null) return
    const initRes = parseInitializeResult(rawInit)
    if (!initRes) throw new Error('agy adapter: invalid initialize response')
    if (initRes.protocolVersion !== 1) {
      failStartup(`unsupported ACP protocolVersion: ${initRes.protocolVersion}`, 'versionMismatch')
      return
    }

    let rawSess: unknown
    if (!opts.resume) {
      const req: NewSessionRequest = { cwd: opts.cwd, mcpServers: [] }
      rawSess = await peer.request('session/new', req, { timeoutMs: INITIALIZE_TIMEOUT_MS })
    } else {
      const wantedId = opts.sessionId!
      const canResume = supportsResume(initRes)
      const canLoad = supportsLoad(initRes)
      if (!canResume && !canLoad) {
        failStartup('agent does not support resuming sessions', 'resumeFailed')
        return
      }
      let resumed = false
      if (canResume) {
        try {
          const req: ResumeSessionRequest = { sessionId: wantedId, cwd: opts.cwd, mcpServers: [] }
          rawSess = await peer.request('session/resume', req, { timeoutMs: INITIALIZE_TIMEOUT_MS })
          resumed = true
        } catch (err) {
          if (exitEmitted || closing !== null) return
          if (!(err instanceof RpcError) || !canLoad) {
            failStartup(err instanceof Error ? err.message : String(err), 'resumeFailed')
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
          if (exitEmitted || closing !== null) return
          failStartup(err instanceof Error ? err.message : String(err), 'resumeFailed')
          return
        }
        // Clear synchronously before any further await (RpcPeer pauses dispatch until next setImmediate).
        droppingReplay = false
      }
    }

    if (exitEmitted || closing !== null) return
    const sessRes = parseSessionResult(rawSess)
    if (opts.resume) {
      if (!sessRes) {
        failStartup('malformed session resume response', 'resumeFailed')
        return
      }
      if (sessRes.sessionId !== undefined && sessRes.sessionId !== opts.sessionId) {
        failStartup(`session id mismatch: expected ${opts.sessionId}, got ${sessRes.sessionId}`, 'resumeFailed')
        return
      }
      sessionId = opts.sessionId!
    } else {
      if (!sessRes || !sessRes.sessionId) throw new Error('agy adapter: session response missing sessionId')
      // Register synchronously right after session/new resolves, before any further await.
      sessionId = sessRes.sessionId
    }

    currentModels = extractModels(sessRes)
    currentModel = sessRes.models?.currentModelId ?? null
    const initialEfforts = extractEfforts(sessRes.configOptions)
    if (initialEfforts !== undefined) currentEfforts = initialEfforts

    if (opts.model !== null) {
      try {
        await peer.request('session/set_model', { sessionId, modelId: opts.model }, { timeoutMs: controlTimeoutMs })
        if (exitEmitted || closing !== null) return
        currentModel = opts.model
        currentEfforts = AGY_EFFORTS
      } catch (err) {
        if (exitEmitted || closing !== null) return
        const msg = err instanceof Error ? err.message : String(err)
        log(`initial set_model failed: ${msg}`)
        emit({ type: 'notice', code: 'versionMismatch', detail: `initial set_model failed: ${msg}` })
      }
    }
    if (opts.effort !== null) {
      try {
        const req: SetSessionConfigOptionRequest = { sessionId, configId: 'thought_level', value: opts.effort }
        const cfgRaw = await peer.request('session/set_config_option', req, { timeoutMs: controlTimeoutMs })
        if (exitEmitted || closing !== null) return
        const cfg = parseSetConfigOptionResult(cfgRaw)
        const updatedEfforts = cfg ? extractEfforts(cfg.configOptions) : undefined
        if (updatedEfforts !== undefined) currentEfforts = updatedEfforts
      } catch (err) {
        if (exitEmitted || closing !== null) return
        const msg = err instanceof Error ? err.message : String(err)
        log(`initial set_config_option thought_level failed: ${msg}`)
        emit({ type: 'notice', code: 'versionMismatch', detail: `initial set_effort failed: ${msg}` })
      }
    }
    if (opts.permissionMode !== 'bypass') {
      const wireMode = AGY_MODE_WIRE[opts.permissionMode]
      const currentWire = sessRes.modes?.currentModeId ?? null
      if (opts.permissionMode !== 'ask' || (currentWire !== null && currentWire !== wireMode)) {
        try {
          const req: SetSessionModeRequest = { sessionId, modeId: wireMode }
          await peer.request('session/set_mode', req, { timeoutMs: controlTimeoutMs })
          if (exitEmitted || closing !== null) return
        } catch (err) {
          if (exitEmitted || closing !== null) return
          const msg = err instanceof Error ? err.message : String(err)
          log(`initial set_mode failed: ${msg}`)
          failStartup(`initial set_mode failed: ${msg}`, 'resumeFailed')
          return
        }
      }
    }

    if (exitEmitted || closing !== null) return
    settleReadyOk()
    emit({
      type: 'init',
      nativeId: sessionId,
      model: currentModel,
      models: currentModels,
      efforts: [...currentEfforts],
    })
    startNextPrompt()
  }

  if (child) {
    void startup().catch((err: unknown) => {
      if (exitEmitted || closing !== null) return
      const msg = err instanceof Error ? err.message : String(err)
      log(`startup failed: ${msg}`)
      failStartup(msg)
    })
  }

  return {
    send(text) {
      if (processExited || exitEmitted || closing !== null || startupFailed) return false
      promptQueue.push(text)
      if (ready && !promptInFlight) startNextPrompt()
      return true
    },
    respond(approvalId, answer) {
      if (processExited || exitEmitted || closing !== null) return false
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
          optionId = p.rejectOption
          break
        default:
          optionId = null
      }
      if (!optionId) return false
      approvals.delete(approvalId)
      pendingWireIds.delete(p.wireKey)
      p.resolve({ outcome: { outcome: 'selected', optionId } })
      return true
    },
    interrupt() {
      if (processExited || exitEmitted || closing !== null) return Promise.reject(new Error('agy process exited'))
      if (!promptInFlight || !sessionId) {
        cancelPendingApprovals(true)
        drainQueuedPrompts(true)
        return Promise.resolve()
      }
      const seq = promptSeq
      const sid = sessionId
      const alreadyCancelling = cancellingPromptSeq === seq
      cancellingPromptSeq = seq
      // Queued prompts behind the active turn emit their cancelled turn.end right after the active prompt ends.
      cancelledQueuedCount += promptQueue.length
      promptQueue.length = 0
      const hadPending = cancelPendingApprovals(true)
      if (processExited || exitEmitted || closing !== null) return Promise.reject(new Error('agy process exited'))
      if (!promptInFlight || promptSeq !== seq) return Promise.resolve()
      const done = new Promise<void>((resolve, reject) => {
        interruptWaiters.push({ seq, resolve, reject })
      })
      if (!alreadyCancelling) {
        const sendCancel = (): void => {
          if (processExited || exitEmitted || closing !== null || !promptInFlight || promptSeq !== seq) return
          const note: CancelNotification = { sessionId: sid }
          peer.notify('session/cancel', note)
        }
        if (hadPending) {
          // Two microtask hops guarantee RpcPeer writes every cancelled permission reply before session/cancel,
          // even when interrupt() is called synchronously inside an approval.request callback.
          queueMicrotask(() => queueMicrotask(sendCancel))
        } else {
          sendCancel()
        }
      }
      return done
    },
    async setModel(model) {
      if (!isSafeArg(model)) throw new Error('agy adapter: invalid model')
      if (processExited || exitEmitted || closing !== null) throw new Error('agy process exited')
      if (!ready) await readyPromise
      if (processExited || exitEmitted || closing !== null || !sessionId) throw new Error('agy process exited')
      await peer.request('session/set_model', { sessionId, modelId: model }, { timeoutMs: controlTimeoutMs })
      if (exitEmitted || closing !== null) return
      currentModel = model
      if (!sameList(AGY_EFFORTS, currentEfforts)) {
        currentEfforts = AGY_EFFORTS
        emit({
          type: 'init',
          nativeId: sessionId,
          model: currentModel,
          models: currentModels,
          efforts: [...currentEfforts],
        })
      }
    },
    async setPermissionMode(mode) {
      if (!PERMISSION_MODES.includes(mode)) throw new Error('agy adapter: invalid permission mode')
      if (processExited || exitEmitted) throw new Error('agy process exited')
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
      if (processExited || exitEmitted || closing !== null || !sessionId) throw new Error('agy process exited')
      const req: SetSessionModeRequest = { sessionId, modeId: AGY_MODE_WIRE[mode] }
      await peer.request('session/set_mode', req, { timeoutMs: controlTimeoutMs })
      if (exitEmitted || closing !== null) return
      emit({ type: 'mode', permissionMode: mode })
    },
    async setEffort(effort) {
      if (!isSafeArg(effort)) throw new Error('agy adapter: invalid effort')
      if (processExited || exitEmitted || closing !== null) throw new Error('agy process exited')
      if (!ready) await readyPromise
      if (processExited || exitEmitted || closing !== null || !sessionId) throw new Error('agy process exited')
      if (!currentEfforts.includes(effort)) throw new Error(`agy adapter: unsupported effort "${effort}"`)
      const req: SetSessionConfigOptionRequest = { sessionId, configId: 'thought_level', value: effort }
      const cfgRaw = await peer.request('session/set_config_option', req, { timeoutMs: controlTimeoutMs })
      if (exitEmitted || closing !== null) return
      const cfg = parseSetConfigOptionResult(cfgRaw)
      const updatedEfforts = cfg ? extractEfforts(cfg.configOptions) : undefined
      if (updatedEfforts !== undefined && !sameList(updatedEfforts, currentEfforts)) {
        currentEfforts = updatedEfforts
        emit({
          type: 'init',
          nativeId: sessionId,
          model: currentModel,
          models: currentModels,
          efforts: [...currentEfforts],
        })
      }
    },
    close() {
      return closeSession()
    },
  }
}
