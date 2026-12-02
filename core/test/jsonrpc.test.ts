import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTick } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRpcPeer, RpcError } from '../src/providers/jsonrpc'
import { createLineReader } from '../src/providers/ndjson'

interface Message {
  method?: string
  id?: number | string
  params?: unknown
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

function harness(jsonrpcField = false) {
  const sent: Message[] = []
  const log = vi.fn()
  const peer = createRpcPeer({ write: line => {
    expect(line.endsWith('\n')).toBe(true)
    sent.push(JSON.parse(line))
  } }, { jsonrpcField, log })
  const receive = (message: Message) => peer.push(JSON.stringify(message))
  return { peer, sent, log, receive }
}

afterEach(() => { vi.useRealTimers() })

describe('JSON-RPC peer', () => {
  it('request resolves by numeric id', async () => {
    vi.useFakeTimers()
    const { peer, sent, receive } = harness()
    const first = peer.request('first', null)
    const second = peer.request('second', { n: 2 })
    expect(sent).toEqual([{ method: 'first', id: 1, params: null }, { method: 'second', id: 2, params: { n: 2 } }])
    receive({ id: 2, result: false })
    receive({ id: 1, result: 0 })
    expect(await Promise.all([first, second])).toEqual([0, false])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('string and numeric incoming ids are echoed exactly', async () => {
    const { peer, sent, receive } = harness()
    const handler = vi.fn(async (_method, params, _id) => params)
    peer.onRequest(handler)
    for (const id of ['0', 0, '001', '']) receive({ id, method: 'ask', params: true })
    await nextTick()
    expect(handler.mock.calls.map(call => call[2])).toEqual(['0', 0, '001', ''])
    expect(sent).toEqual(['0', 0, '001', ''].map(id => ({ id, result: true })))
  })

  it('echoes the original JSON id token even when JavaScript would re-encode it', async () => {
    const write = vi.fn()
    const peer = createRpcPeer({ write }, { jsonrpcField: false, log: vi.fn() })
    peer.onRequest(async () => null)
    const tokens = ['9007199254740993', '-0', '"\\u0031"']
    for (const token of tokens) peer.push(`{"params":{"id":"nested"},"id":${token},"method":"ask"}`)
    await nextTick()
    expect(write.mock.calls.map(([line]) => line.match(/"id":([^,}]+)/)?.[1])).toEqual(tokens)
  })

  it('notifications interleaved with responses keep order', async () => {
    const { peer, receive } = harness()
    const events: unknown[] = []
    peer.onNotification((method, params) => events.push([method, params]))
    const done = peer.request('work', {}).then(result => events.push(result))
    receive({ method: 'delta', params: 'a' })
    receive({ id: 1, result: 'done' })
    receive({ method: 'delta', params: 'b' })
    await done
    await nextTick()
    expect(events).toEqual([['delta', 'a'], 'done', ['delta', 'b']])
  })

  it('a caller awaiting a response resumes before later messages from the same chunk', async () => {
    const { peer, sent } = harness()
    const events: unknown[] = []
    peer.onNotification(method => { events.push(method) })
    peer.onRequest(async method => { events.push(method); return 'ok' })
    const reader = createLineReader(peer.push)
    async function start() {
      const loaded = await peer.request('session/load', {})
      await Promise.resolve()
      events.push(loaded)
      const turn = await peer.request<string>('turn/start', {})
      events.push(turn)
    }
    const started = start()
    reader.push(Buffer.from('{"id":1,"result":"loaded"}\n{"method":"session/update"}\n'))
    await nextTick()
    reader.push(Buffer.from('{"id":2,"result":"turn"}\n{"method":"turn/started"}\n{"id":"q","method":"approve"}\n'))
    await started
    await nextTick()
    expect(events).toEqual(['loaded', 'session/update', 'turn', 'turn/started', 'approve'])
    expect(sent.at(-1)).toEqual({ id: 'q', result: 'ok' })
  })

  it('close after a queued chunk still settles responses in stream order', async () => {
    const { peer } = harness()
    const events: unknown[] = []
    peer.onNotification(method => { events.push(method) })
    const first = peer.request('a', {}).then(value => events.push(value))
    const second = peer.request('b', {}).then(value => events.push(value), () => events.push('rejected b'))
    const third = peer.request('c', {}).catch(() => events.push('rejected c'))
    peer.push('{"id":1,"result":"a"}')
    peer.push('{"method":"between"}')
    peer.push('{"id":2,"result":"b"}')
    peer.close(new Error('exit'))
    peer.push('{"method":"after close"}')
    await Promise.all([first, second, third])
    expect(events).toEqual(['a', 'between', 'b', 'rejected c'])
  })

  it('unknown response id is dropped', async () => {
    const { peer, log, receive } = harness()
    const result = peer.request('work', {})
    receive({ id: '1', result: 'wrong' })
    receive({ id: 77, result: 'wrong' })
    receive({ id: 1, result: 'right' })
    receive({ id: 1, result: 'duplicate' })
    expect(await result).toBe('right')
    await nextTick()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0][0]).toMatch(/unknown.*id/i)
  })

  it('a duplicate response is dropped as soon as it arrives', async () => {
    const { peer, log, receive } = harness()
    const result = peer.request('work', {})
    receive({ id: 1, result: 'right' })
    receive({ id: 1, result: 'duplicate' })
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/unknown.*id/i))
    expect(await result).toBe('right')
    await nextTick()
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('a response is bound to its request on arrival, not when dispatched', async () => {
    const { peer, log, receive } = harness()
    const first = peer.request('first', {})
    receive({ id: 1, result: 'one' })
    receive({ id: 2, result: 'stale' })
    const second = peer.request('second', {})
    expect(await first).toBe('one')
    await nextTick()
    receive({ id: 2, result: 'fresh' })
    expect(await second).toBe('fresh')
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/unknown.*id/i))
  })

  it('a queued response is not lost when its timeout elapses during the pause', async () => {
    vi.useFakeTimers()
    const { peer, receive } = harness()
    const first = peer.request('first', {})
    const second = peer.request('second', {}, { timeoutMs: 5 })
    receive({ id: 1, result: 'one' })
    receive({ id: 2, result: 'two' })
    vi.advanceTimersByTime(10)
    expect(await Promise.all([first, second])).toEqual(['one', 'two'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('close during the pause rejects with the close reason, not a timeout', async () => {
    vi.useFakeTimers()
    const { peer, receive } = harness()
    const reason = new Error('exit')
    const first = peer.request('first', {})
    const second = peer.request('second', {}, { timeoutMs: 5 })
    receive({ id: 1, result: 'one' })
    peer.close(reason)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(10)
    expect(await first).toBe('one')
    await expect(second).rejects.toBe(reason)
  })

  it('a throwing log cannot strand queued messages or pending requests', async () => {
    const reason = new Error('exit')
    const peer = createRpcPeer({ write: () => {} }, { jsonrpcField: false, log: () => { throw new Error('log broken') } })
    const first = peer.request('first', {})
    const second = peer.request('second', {})
    peer.push('{"id":1,"result":"one"}')
    peer.push('{"method":"unhandled"}')
    peer.push('{"id":99,"result":"unknown"}')
    peer.close(reason)
    expect(await first).toBe('one')
    await expect(second).rejects.toBe(reason)
  })

  it('a rejecting thenable from a notification handler is caught and logged', async () => {
    const { peer, log, receive } = harness()
    const thenable = { then: (_ok: unknown, fail: (e: Error) => void) => fail(new Error('x')) }
    peer.onNotification((() => thenable) as never)
    receive({ method: 'tick' })
    await nextTick()
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/notification handler failed: tick/))
  })

  it('a handler failing after close is not logged', async () => {
    const { peer, log, receive } = harness()
    let cancel!: () => void
    peer.onRequest(() => new Promise((_resolve, reject) => { cancel = () => reject(new Error('exit')) }))
    receive({ id: 'a', method: 'ask' })
    peer.close(new Error('exit'))
    cancel()
    await nextTick()
    expect(log).not.toHaveBeenCalled()
  })

  it('unsupported request gets -32601', async () => {
    const { peer, sent, receive } = harness()
    receive({ id: 0, method: 'missing' })
    peer.onRequest(method => method === 'known' ? Promise.resolve('ok') : 'unsupported')
    receive({ id: 'a', method: 'unknown' })
    receive({ id: 'b', method: 'known' })
    await nextTick()
    const error = { code: -32601, message: 'Method not found' }
    expect(sent).toEqual(expect.arrayContaining([{ id: 0, error }, { id: 'a', error }, { id: 'b', result: 'ok' }]))
    expect(sent).toHaveLength(3)
  })

  it('only a synchronous unsupported return means -32601', async () => {
    const { peer, sent, receive } = harness()
    peer.onRequest(async () => 'unsupported')
    receive({ id: 1, method: 'ask' })
    await nextTick()
    expect(sent).toEqual([{ id: 1, result: 'unsupported' }])
  })

  it('handler throw gets -32603 and is logged', async () => {
    const { peer, sent, log, receive } = harness()
    peer.onRequest(() => { throw new Error('sync failure') })
    receive({ id: 'a', method: 'ask' })
    peer.onRequest(async () => { throw new Error('async failure') })
    receive({ id: 0, method: 'ask' })
    peer.onRequest(async () => 'ok')
    receive({ id: 1, method: 'ask' })
    peer.onRequest(async () => 10n)
    receive({ id: 2, method: 'ask' })
    await nextTick()
    expect(sent).toHaveLength(4)
    expect(sent.find(m => m.id === 2)?.error?.code).toBe(-32603)
    expect(sent.find(m => m.id === 'a')?.error?.code).toBe(-32603)
    expect(sent.find(m => m.id === 0)?.error?.code).toBe(-32603)
    expect(sent.find(m => m.id === 1)?.result).toBe('ok')
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/handler failed: ask/))
  })

  it('surfaces CLI error code, message and data', async () => {
    vi.useFakeTimers()
    const { peer, receive } = harness()
    const failure = peer.request('unknown', {}).catch(error => error)
    const error = { code: -32600, message: 'Invalid request', data: { field: 'method' } }
    receive({ id: 1, error })
    expect(await failure).toBeInstanceOf(RpcError)
    expect(await failure).toMatchObject(error)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('drops malformed envelopes without consuming the pending id', async () => {
    const { peer, log, receive } = harness()
    const handler = vi.fn()
    peer.onNotification(handler)
    const result = peer.request('work', {})
    for (const line of ['garbage', 'null', '[]', '{"id":1}', '{"id":1,"error":{}}',
      '{"method":"bad","id":null}', '{"id":1,"error":{"code":1,"message":"bad"},"result":2}']) {
      peer.push(line)
    }
    receive({ id: 1, result: null })
    expect(await result).toBeNull()
    expect(handler).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalled()
  })

  it('a deeply nested CLI request is answered and cannot break the next message', () => {
    const { peer, sent, receive } = harness()
    const handler = vi.fn()
    peer.onNotification(handler)
    const depth = 200_000
    const line = '{"method":"nested","params":' + '['.repeat(depth) + '{"id":"inner"}' + ']'.repeat(depth) + ',"id":7}'
    expect(() => JSON.parse(line)).not.toThrow()
    peer.push(line)
    receive({ method: 'ready' })
    expect(sent).toEqual([{ id: 7, error: { code: -32601, message: 'Method not found' } }])
    expect(handler).toHaveBeenCalledWith('ready', undefined)
  })

  it('timeout rejects', async () => {
    vi.useFakeTimers()
    const { peer, receive } = harness()
    const fast = expect(peer.request('fast', {}, { timeoutMs: 5 })).rejects.toThrow(/timeout/i)
    const normal = expect(peer.request('normal', {})).rejects.toThrow(/timeout/i)
    await vi.advanceTimersByTimeAsync(5)
    await fast
    receive({ id: 1, result: 'late' })
    await vi.advanceTimersByTimeAsync(29_994)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await normal
    expect(vi.getTimerCount()).toBe(0)
  })

  it('timeoutMs 0 or Infinity disables the timeout', async () => {
    vi.useFakeTimers()
    const { peer, receive } = harness()
    const zero = peer.request('zero', {}, { timeoutMs: 0 })
    const infinite = peer.request('infinite', {}, { timeoutMs: Infinity })
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(10 * 24 * 3600_000)
    receive({ id: 1, result: 'z' })
    receive({ id: 2, result: 'i' })
    expect(await Promise.all([zero, infinite])).toEqual(['z', 'i'])
  })

  it('timeoutMs above the timer limit is clamped, invalid values reject', async () => {
    vi.useFakeTimers()
    const { peer, sent } = harness()
    const huge = expect(peer.request('huge', {}, { timeoutMs: 2 ** 40 })).rejects.toThrow(/timeout/i)
    await vi.advanceTimersByTimeAsync(2 ** 31 - 2)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await huge
    for (const timeoutMs of [-1, NaN]) {
      await expect(peer.request('bad', {}, { timeoutMs })).rejects.toBeInstanceOf(RangeError)
    }
    expect(sent).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('close rejects all pending', async () => {
    vi.useFakeTimers()
    const { peer, sent, receive } = harness()
    const reason = new Error('process exited')
    const pending = Promise.allSettled([peer.request('a', {}), peer.request('b', {})])
    peer.close(reason)
    peer.close(new Error('again'))
    receive({ id: 1, result: true })
    receive({ method: 'ask', id: 'late' })
    peer.notify('late', {})
    await expect(peer.request('late', {})).rejects.toBe(reason)
    for (const entry of await pending) {
      expect(entry.status).toBe('rejected')
      if (entry.status === 'rejected') expect(entry.reason).toBe(reason)
    }
    expect(vi.getTimerCount()).toBe(0)
    expect(sent).toHaveLength(2)
  })

  it('late approval completion or rejection after close writes nothing', async () => {
    const { peer, receive, sent } = harness()
    let allow!: () => void
    let cancel!: () => void
    peer.onRequest(() => new Promise<void>(resolve => { allow = resolve }))
    receive({ id: 'approve', method: 'ask' })
    peer.onRequest(() => new Promise((_resolve, reject) => { cancel = () => reject(new Error('exit')) }))
    receive({ id: 'cancel', method: 'ask' })
    peer.close(new Error('exit'))
    allow()
    cancel()
    await nextTick()
    expect(sent).toEqual([])
  })

  it('registers before writing and clears timers when writing fails', async () => {
    vi.useFakeTimers()
    const reason = new Error('broken pipe')
    const peer = createRpcPeer({ write: line => {
      const { id } = JSON.parse(line)
      if (id === 1) peer.push(JSON.stringify({ id, result: 'immediate' }))
      else throw reason
    } }, { jsonrpcField: true, log: vi.fn() })
    await expect(peer.request('a', {})).resolves.toBe('immediate')
    await expect(peer.request('b', {})).rejects.toBe(reason)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('line split mid-UTF-8 character parses once', () => {
    const { peer } = harness()
    const handler = vi.fn()
    peer.onNotification(handler)
    const reader = createLineReader(peer.push)
    const bytes = Buffer.from('{"method":"delta","params":"雪😀"}\r\n')
    const cut = bytes.indexOf(Buffer.from('😀')) + 2
    reader.push(bytes.subarray(0, cut))
    expect(handler).not.toHaveBeenCalled()
    reader.push(bytes.subarray(cut))
    reader.end()
    expect(handler.mock.calls).toEqual([['delta', '雪😀']])
  })

  it('jsonrpc field present only when configured', async () => {
    for (const enabled of [false, true]) {
      const { peer, sent, receive } = harness(enabled)
      const pending = peer.request('ask', {})
      peer.notify('ready', {})
      peer.onRequest(method => method === 'ok' ? Promise.resolve(null) : 'unsupported')
      receive({ method: 'ok', id: 5 })
      receive({ method: 'bad', id: 7 })
      peer.push('{"jsonrpc":"2.0","id":1,"result":null}')
      await pending
      await nextTick()
      expect(sent).toHaveLength(4)
      for (const message of sent) {
        if (enabled) expect(message).toHaveProperty('jsonrpc', '2.0')
        else expect(message).not.toHaveProperty('jsonrpc')
      }
    }
  })
})

const fake = join(__dirname, 'helpers', 'fakeJsonRpc.mjs')
const fixturePath = (name: string) => join(__dirname, 'fixtures', name + '.ndjson')

describe('fake JSON-RPC CLI', () => {
  it.each(['codex-app-server/command-approval-accept', 'agy-acp/permission-allow', 'codex-app-server/protocol-edge'])(
    'replays %s with live ids and skips notes', name => {
      const file = fixturePath(name)
      const steps: { dir: string; msg: Message }[] = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l))
      const input: Message[] = []
      const output: Message[] = []
      for (const { dir, msg } of steps) {
        if (dir === 'in') input.push(msg.method && msg.id !== undefined ? { ...msg, id: 'live-' + msg.id } : msg)
        if (dir === 'out') output.push(!msg.method && msg.id !== undefined ? { ...msg, id: 'live-' + msg.id } : msg)
      }
      const run = (messages: Message[]) => {
        const args = ['--fixture', file]
        const child = spawnSync(process.execPath, [fake, ...args], {
          input: messages.map(m => JSON.stringify(m) + '\n').join(''), encoding: 'utf8', timeout: 4000,
        })
        expect(child.error).toBeUndefined()
        expect(child.status, child.stderr).toBe(0)
        const [header, ...lines] = child.stdout.trim().split('\n').map(l => JSON.parse(l))
        expect(header).toEqual({ method: 'fake/argv', params: { argv: args, cwd: process.cwd() } })
        return lines
      }
      // Send a different method early. Repeated requests of the same method stay FIFO.
      const early = input.findIndex(m => m.method && m.method !== input[0].method)
      input.unshift(...input.splice(early, 1))
      expect(run(input)).toEqual(output)
      const reply = input.find(m => !m.method && m.id !== undefined)
      if (reply) {
        const index = output.findIndex(m => m.method && m.id === reply.id)
        const wrongType = typeof reply.id === 'string' ? Number(reply.id) : String(reply.id)
        expect(run(input.map(m => m === reply ? { ...m, id: wrongType } : m))).toEqual(output.slice(0, index + 1))
      }
    })

  function runSynthetic(steps: object[], messages: Message[], extraArgs: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), 'fake-jsonrpc-'))
    try {
      const file = join(dir, 'fixture.ndjson')
      writeFileSync(file, steps.map(step => JSON.stringify(step) + '\n').join(''))
      const child = spawnSync(process.execPath, [fake, '--fixture', file, ...extraArgs], {
        input: messages.map(m => JSON.stringify(m) + '\n').join(''), encoding: 'utf8', timeout: 4000,
      })
      expect(child.error).toBeUndefined()
      const lines = child.stdout.split('\n').filter(Boolean).map(l => JSON.parse(l))
      return { status: child.status, stdout: child.stdout, stderr: child.stderr, lines: lines.slice(1) }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('an error reply does not satisfy a fixture step that expects a result', () => {
    const steps = [
      { dir: 'in', msg: { id: 1, method: 'start' } },
      { dir: 'out', msg: { id: 's1', method: 'ask' } },
      { dir: 'in', msg: { id: 's1', result: {} } },
      { dir: 'out', msg: { method: 'done' } },
    ]
    const start = { id: 'c1', method: 'start' }
    const ask = { id: 's1', method: 'ask' }
    expect(runSynthetic(steps, [start, { id: 's1', error: { code: 1, message: 'no' } }]).lines).toEqual([ask])
    expect(runSynthetic(steps, [start, { id: 's1', result: {} }]).lines).toEqual([ask, { method: 'done' }])
  })

  it('stdin EOF still applies trailing exit steps', () => {
    const steps = [
      { dir: 'in', msg: { id: 1, method: 'start' } },
      { dir: 'out', msg: { id: 1, result: 'ok' } },
      { dir: 'in', msg: { id: 2, method: 'never' } },
      { dir: 'out', msg: { method: 'skipped' } },
      { dir: 'exit', code: 5 },
    ]
    const run = runSynthetic(steps, [{ id: 'c1', method: 'start' }])
    expect(run.status).toBe(5)
    expect(run.lines).toEqual([{ id: 'c1', result: 'ok' }])
  })

  it('--exit-after 0 writes nothing to stdout', () => {
    const run = runSynthetic([{ dir: 'out', msg: { method: 'hello' } }], [], ['--exit-after', '0'])
    expect(run.status).toBe(3)
    expect(run.stdout).toBe('')
    expect(run.stderr.trim()).toBe('boom')
  })

  it('process exit rejects outstanding requests after the last stdout line', async () => {
    const child = spawn(process.execPath, [fake, '--fixture', fixturePath('agy-acp/permission-allow'), '--garbage', '--exit-after', '1'],
      { stdio: 'pipe', windowsHide: true, timeout: 4000 })
    child.stdin.on('error', () => { /* EPIPE after the fake exits */ })
    const log = vi.fn()
    const peer = createRpcPeer({ write: line => { child.stdin.write(line) } }, { jsonrpcField: true, log })
    const reader = createLineReader(peer.push)
    child.stdout.on('data', reader.push).on('end', reader.end)
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    const reason = new Error('child closed')
    const closed = once(child, 'close').then(([code]) => { peer.close(reason); return code })
    const results = Promise.allSettled(['initialize', 'session/new', 'session/prompt'].map(method => peer.request(method, {})))
    try {
      expect(await closed).toBe(3)
      expect(stderr.trim()).toBe('boom')
      expect(log).toHaveBeenCalled()
      expect(await results).toEqual([
        { status: 'fulfilled', value: expect.objectContaining({ protocolVersion: 1 }) },
        { status: 'rejected', reason }, { status: 'rejected', reason },
      ])
    } finally {
      peer.close(reason)
      if (child.exitCode === null) child.kill()
    }
  })
})
