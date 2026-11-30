import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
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
    await done
    receive({ method: 'delta', params: 'b' })
    expect(events).toEqual([['delta', 'a'], 'done', ['delta', 'b']])
  })

  it('unknown response id is dropped', async () => {
    const { peer, log, receive } = harness()
    const result = peer.request('work', {})
    receive({ id: '1', result: 'wrong' })
    receive({ id: 77, result: 'wrong' })
    receive({ id: 1, result: 'right' })
    receive({ id: 1, result: 'duplicate' })
    expect(await result).toBe('right')
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0][0]).toMatch(/unknown.*id/i)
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

  it('handler throw gets -32603', async () => {
    const { peer, sent, receive } = harness()
    peer.onRequest(() => { throw new Error('sync failure') })
    receive({ id: 'a', method: 'ask' })
    peer.onRequest(async () => { throw new Error('async failure') })
    receive({ id: 0, method: 'ask' })
    peer.onRequest(async () => 'ok')
    receive({ id: 1, method: 'ask' })
    await nextTick()
    expect(sent).toHaveLength(3)
    expect(sent.find(m => m.id === 'a')?.error?.code).toBe(-32603)
    expect(sent.find(m => m.id === 0)?.error?.code).toBe(-32603)
    expect(sent.find(m => m.id === 1)?.result).toBe('ok')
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

  it('a deeply nested CLI request cannot break the next message', () => {
    const { peer, receive } = harness()
    const handler = vi.fn()
    peer.onNotification(handler)
    peer.push('{"method":"nested","id":0,"params":' + '['.repeat(12_000) + '0' + ']'.repeat(12_000) + '}')
    receive({ method: 'ready' })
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

  it('process exit rejects outstanding requests after the last stdout line', async () => {
    const child = spawn(process.execPath, [fake, '--fixture', fixturePath('agy-acp/permission-allow'), '--garbage', '--exit-after', '1'],
      { stdio: 'pipe', windowsHide: true, timeout: 4000 })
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
