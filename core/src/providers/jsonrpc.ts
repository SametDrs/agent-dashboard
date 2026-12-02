import { setImmediate } from 'node:timers'
import { z } from 'zod'

type Id = string | number
type RequestHandler = (method: string, params: unknown, id: Id) => Promise<unknown> | 'unsupported'
type NotificationHandler = (method: string, params: unknown) => void
/** A server request that was withdrawn while the handler was waiting for an answer. */
export const NO_RPC_REPLY = Symbol('no RPC reply')

export interface RpcPeer {
  /** timeoutMs defaults to 30 s. 0 or Infinity disables the timeout (for calls
   * that span a whole turn). Finite values above 2^31-1 ms are clamped to that
   * limit. Negative or NaN values reject with RangeError without writing. */
  request<T>(method: string, params: unknown, opts?: { timeoutMs?: number }): Promise<T>
  notify(method: string, params: unknown): void
  onRequest(handler: RequestHandler): void
  onNotification(handler: NotificationHandler): void
  /** Stops input and writes immediately. Resolves after already received messages drain. */
  close(reason: Error): Promise<void>
}

export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message)
    this.name = 'RpcError'
  }
}

const envelope = z.object({
  jsonrpc: z.literal('2.0').optional(),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.int(), message: z.string(), data: z.unknown().optional() }).optional(),
})

// The envelope is already validated. Walk JSON tokens iteratively so even deeply
// nested params cannot overflow the stack. Only the top-level id goes back raw.
function replyId(line: string): unknown {
  const tokens = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}\[\]]/g
  const valueAfterKey = /\s*:\s*("[^"\\]*(?:\\.[^"\\]*)*"|-?[\d.eE+-]+)/y
  let depth = 0
  let source: string | undefined
  for (const part of line.matchAll(tokens)) {
    const token = part[0]
    if (token === '{' || token === '[') depth++
    else if (token === '}' || token === ']') depth--
    else if (depth === 1 && JSON.parse(token) === 'id') {
      // A string value named "id" has no following colon. For duplicate keys
      // keep the last token, matching JSON.parse's handling of the envelope.
      valueAfterKey.lastIndex = part.index + token.length
      const match = valueAfterKey.exec(line)
      if (match) source = match[1]
    }
  }
  return (JSON as JSON & { rawJSON(source: string): unknown }).rawJSON(source!)
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  timer?: ReturnType<typeof setTimeout>
}

const MAX_TIMER_MS = 2 ** 31 - 1

type Inbound =
  | { kind: 'notification'; method: string; params: unknown }
  | { kind: 'request'; method: string; params: unknown; id: Id; wireId: unknown }
  | { kind: 'response'; entry: Pending; result?: unknown; error?: { code: number; message: string; data?: unknown } }

/** Feed push to createLineReader on stdout. Each write includes its terminating LF.
 * The transport owner calls close on exit or stream failure.
 *
 * Ordering: inbound messages are dispatched strictly in stream order. After a
 * response settles a pending request, dispatch pauses until the next event loop
 * turn (real setImmediate), so the awaiting caller resumes before any later
 * notification or request from the same stream reaches its handler. Messages
 * that arrive while paused are queued.
 *
 * A response is bound to its pending request when it arrives: the request's
 * timer stops then, and a response for an id that is not pending at arrival is
 * dropped, even if a later request reuses that id before the queue drains.
 *
 * close() stops writes, new input and all request timers at once. Queued
 * responses and notifications still drain in order, then every request without
 * a received response rejects with the close reason. Queued CLI requests are
 * dropped after close because they cannot be answered. */
export function createRpcPeer(
  io: { write(line: string): void },
  opts: { jsonrpcField: boolean; log: (msg: string) => void },
): RpcPeer & { push(line: string): void } {
  const pending = new Map<number, Pending>()
  const warnings = new Set<string>()
  let nextId = 1
  let closed: Error | undefined
  let requestHandler: RequestHandler = () => 'unsupported'
  let notificationHandler: NotificationHandler | undefined
  let finishClose!: () => void
  const closeDone = new Promise<void>(resolve => { finishClose = resolve })

  function warnOnce(message: string): void {
    if (warnings.has(message)) return
    warnings.add(message)
    try {
      opts.log(message)
    } catch {
      // A failing logger must not break dispatch or strand the queue.
    }
  }

  function take(id: Id): Pending | undefined {
    if (typeof id !== 'number') return
    const entry = pending.get(id)
    if (entry) {
      pending.delete(id)
      clearTimeout(entry.timer)
    }
    return entry
  }

  const inbox: (Inbound | undefined)[] = []
  let head = 0
  let draining = false
  let paused = false

  function rejectAll(): void {
    for (const id of [...pending.keys()]) take(id)!.reject(closed)
    finishClose()
  }

  function close(reason: Error): Promise<void> {
    if (closed) return closeDone
    closed = reason
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    if (!draining && !paused) rejectAll()
    return closeDone
  }

  function write(message: object): void {
    if (closed) return
    const line = JSON.stringify(opts.jsonrpcField ? { jsonrpc: '2.0', ...message } : message)
    try {
      if (!closed) io.write(line + '\n')
    } catch (err) {
      close(err instanceof Error ? err : new Error(String(err)))
    }
  }

  function answer(method: string, params: unknown, id: Id, wireId: unknown): void {
    const fail = () => {
      if (closed) return
      warnOnce('RPC request handler failed: ' + method)
      write({ id: wireId, error: { code: -32603, message: 'Internal error' } })
    }
    let outcome: Promise<unknown> | 'unsupported'
    try {
      outcome = requestHandler(method, params, id)
    } catch {
      return fail()
    }
    // Only a synchronous 'unsupported' return means Method not found. A promise
    // resolving to the string 'unsupported' is an ordinary result value.
    if (outcome === 'unsupported') {
      warnOnce('Unsupported RPC request: ' + method)
      return write({ id: wireId, error: { code: -32601, message: 'Method not found' } })
    }
    Promise.resolve(outcome).then(result => {
      try {
        if (result === NO_RPC_REPLY) return
        write({ id: wireId, result: result ?? null })
      } catch {
        fail() // Unserializable handler result.
      }
    }, fail)
  }

  function deliver(method: string, params: unknown): void {
    if (!notificationHandler) return warnOnce('Unhandled RPC notification: ' + method)
    const failed = () => warnOnce('RPC notification handler failed: ' + method)
    try {
      const result: unknown = notificationHandler(method, params)
      // Any thenable, including cross-realm promises, so a rejection is never unhandled.
      if ((typeof result === 'object' || typeof result === 'function') && result !== null
        && typeof (result as { then?: unknown }).then === 'function') {
        Promise.resolve(result).catch(failed)
      }
    } catch {
      failed()
    }
  }

  /** Returns true when a pending request was settled. */
  function dispatch(message: Inbound): boolean {
    if (message.kind === 'response') {
      const { entry, error } = message
      if (error) entry.reject(new RpcError(error.code, error.message, error.data))
      else entry.resolve(message.result)
      return true
    }
    if (message.kind === 'notification') deliver(message.method, message.params)
    else if (!closed) answer(message.method, message.params, message.id, message.wireId)
    return false
  }

  function pause(): void {
    paused = true
    setImmediate(() => {
      paused = false
      drain()
    })
  }

  function drain(): void {
    if (draining || paused) return
    draining = true
    try {
      while (head < inbox.length) {
        const message = inbox[head]!
        inbox[head++] = undefined
        if (head === inbox.length) {
          inbox.length = 0
          head = 0
        } else if (head >= 1024 && head * 2 >= inbox.length) {
          // Under steady traffic the queue may never fully empty; drop consumed slots.
          inbox.splice(0, head)
          head = 0
        }
        if (dispatch(message)) return pause()
      }
    } finally {
      draining = false
      // After an unexpected throw, resume on the next turn instead of stranding the queue.
      if (!paused) {
        if (head < inbox.length) pause()
        else if (closed) rejectAll()
      }
    }
  }

  function parse(line: string): Inbound | undefined {
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      return void warnOnce('Invalid JSON on RPC stream')
    }
    const parsed = envelope.safeParse(raw)
    if (!parsed.success) return void warnOnce('Invalid RPC envelope')
    const { id, method, params, result, error } = parsed.data
    const hasResult = Object.hasOwn(parsed.data, 'result')
    if (method !== undefined && !hasResult && !error) {
      if (id === undefined) return { kind: 'notification', method, params }
      return { kind: 'request', method, params, id, wireId: replyId(line) }
    }
    if (method === undefined && id !== undefined && hasResult !== Boolean(error)) {
      const entry = take(id)
      if (!entry) return void warnOnce('RPC response with unknown id')
      return error ? { kind: 'response', entry, error } : { kind: 'response', entry, result }
    }
    warnOnce('Invalid RPC envelope')
  }

  function push(line: string): void {
    if (closed) return
    const message = parse(line)
    if (!message) return
    inbox.push(message)
    drain()
  }

  return {
    request<T>(method: string, params: unknown, { timeoutMs = 30_000 } = {}) {
      if (closed) return Promise.reject<T>(closed)
      if (Number.isNaN(timeoutMs) || timeoutMs < 0) {
        return Promise.reject<T>(new RangeError('Invalid RPC timeoutMs: ' + timeoutMs))
      }
      const id = nextId++
      return new Promise<T>((resolve, reject) => {
        const timer = timeoutMs === 0 || timeoutMs === Infinity ? undefined
          : setTimeout(() => take(id)?.reject(new Error('RPC timeout: ' + method)), Math.min(timeoutMs, MAX_TIMER_MS))
        pending.set(id, { timer, resolve: value => resolve(value as T), reject })
        try {
          write({ id, method, params })
        } catch (err) {
          take(id)?.reject(err) // Unserializable caller-supplied params.
        }
      })
    },
    notify(method, params) { write({ method, params }) },
    onRequest(handler) { requestHandler = handler },
    onNotification(handler) { notificationHandler = handler },
    close,
    push,
  }
}
