import { z } from 'zod'

type Id = string | number
type RequestHandler = (method: string, params: unknown, id: Id) => Promise<unknown> | 'unsupported'
type NotificationHandler = (method: string, params: unknown) => void

export interface RpcPeer {
  request<T>(method: string, params: unknown, opts?: { timeoutMs?: number }): Promise<T>
  notify(method: string, params: unknown): void
  onRequest(handler: RequestHandler): void
  onNotification(handler: NotificationHandler): void
  close(reason: Error): void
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
  timer: ReturnType<typeof setTimeout>
}

/** Feed push to createLineReader on stdout. Each write includes its terminating LF.
 * The transport owner calls close on exit or stream failure. */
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

  function warnOnce(message: string): void {
    if (warnings.has(message)) return
    warnings.add(message)
    opts.log(message)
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

  function close(reason: Error): void {
    if (closed) return
    closed = reason
    for (const id of pending.keys()) take(id)!.reject(reason)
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

  async function answer(method: string, params: unknown, id: Id, wireId: unknown): Promise<void> {
    try {
      const result = await requestHandler(method, params, id)
      if (result === 'unsupported') {
        warnOnce('Unsupported RPC request: ' + method)
        write({ id: wireId, error: { code: -32601, message: 'Method not found' } })
      } else {
        write({ id: wireId, result: result ?? null })
      }
    } catch {
      write({ id: wireId, error: { code: -32603, message: 'Internal error' } })
    }
  }

  async function deliver(method: string, params: unknown): Promise<void> {
    if (!notificationHandler) return warnOnce('Unhandled RPC notification: ' + method)
    try {
      await notificationHandler(method, params)
    } catch {
      warnOnce('RPC notification handler failed: ' + method)
    }
  }

  function push(line: string): void {
    if (closed) return
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      return warnOnce('Invalid JSON on RPC stream')
    }
    const parsed = envelope.safeParse(raw)
    if (!parsed.success) return warnOnce('Invalid RPC envelope')
    const { id, method, params, result, error } = parsed.data
    const hasResult = Object.hasOwn(parsed.data, 'result')
    if (method !== undefined && !hasResult && !error) {
      if (id === undefined) void deliver(method, params)
      else void answer(method, params, id, replyId(line))
    } else if (method === undefined && id !== undefined && hasResult !== Boolean(error)) {
      const entry = take(id)
      if (!entry) return warnOnce('RPC response with unknown id')
      if (error) entry.reject(new RpcError(error.code, error.message, error.data))
      else entry.resolve(result)
    } else {
      warnOnce('Invalid RPC envelope')
    }
  }

  return {
    request<T>(method: string, params: unknown, { timeoutMs = 30_000 } = {}) {
      if (closed) return Promise.reject<T>(closed)
      const id = nextId++
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => take(id)?.reject(new Error('RPC timeout: ' + method)), timeoutMs)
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
