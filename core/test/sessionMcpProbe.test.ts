import { ChildProcess } from 'node:child_process'
import { request, type Server } from 'node:http'
import { duplexPair, PassThrough, Readable } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { expect, test, vi } from 'vitest'
import {
  aggregateAttempt, createProbeServer, createTurnCounter, redactProbeOutput, runAttempt,
} from '../scripts/probe-session-mcp'

// Use Node's HTTP parser over paired streams so the SDK can run in sandboxes that deny loopback connects.
function inMemoryFetch(server: Server) {
  return (url: string | URL, init: RequestInit = {}): Promise<Response> => new Promise((resolve, reject) => {
    const outgoing = request(url, {
      method: init.method,
      headers: Object.fromEntries(new Headers(init.headers)),
      signal: init.signal ?? undefined,
      createConnection() {
        const [client, peer] = duplexPair()
        server.emit('connection', peer)
        return client
      },
    }, incoming => {
      const status = incoming.statusCode!
      const headers = new Headers()
      for (const [name, values] of Object.entries(incoming.headers)) {
        for (const value of Array.isArray(values) ? values : [values]) if (value !== undefined) headers.append(name, value)
      }
      const body = status === 204 ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>
      resolve(new Response(body, { status, headers }))
    })
    outgoing.on('error', reject)
    outgoing.end(init.body)
  })
}

test('records an authenticated tool call on new and resumed sessions', async () => {
  const server = await createProbeServer()
  const anotherRun = await createProbeServer()
  try {
    const fetch = inMemoryFetch(server.http)
    expect(server.token).toMatch(/^[a-f0-9]{64}$/)
    expect(anotherRun.token).not.toBe(server.token)
    for (const label of ['new', 'resume']) {
      const url = server.addAttempt(label)
      const client = new Client({ name: 'session-probe-test', version: '1.0.0' })
      const transport = new StreamableHTTPClientTransport(new URL(url), {
        fetch,
        requestInit: { headers: { Authorization: `Bearer ${server.token}` } },
      })
      try {
        await client.connect(transport)
        expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['probe_echo'])
        const result = await client.callTool({ name: 'probe_echo', arguments: { value: 'phase5-probe' } })
        expect(result.structuredContent).toEqual({ value: 'phase5-probe' })
        const rejected = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${anotherRun.token}`,
            'Mcp-Session-Id': transport.sessionId!,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'probe_echo', arguments: { value: 'phase5-probe' } } }),
        })
        expect(rejected.status).toBe(401)
        await rejected.text()
        expect(aggregateAttempt(server.events, label)).toMatchObject({
          authenticatedInitialize: true, authenticatedToolsList: true, authenticatedToolsCall: true,
          echoExecuted: true, rejectedRequests: 1,
        })
      } finally {
        await client.close()
      }
    }
    expect(server.events.filter(event => event.method === 'tools/call').map(event => event.label)).toEqual(['new', 'resume'])
  } finally {
    await Promise.all([server.close(), anotherRun.close()])
  }
})

test('redacts probe configuration and caps charged turns', async () => {
  const token = 'synthetic-secret-for-test'
  const url = 'http://127.0.0.1:49173/mcp/codex-new'
  const captured = redactProbeOutput({
    argv: [`mcp_servers.dashprobe.url="${url}"`, `--token=${token}`],
    env: { AD_PROBE_TOKEN: token },
    error: new Error(`failed at ${url} with Bearer ${token} (port 49173)`),
  }, { token, url })
  const serialized = JSON.stringify(captured)
  expect(serialized).not.toContain(token)
  expect(serialized).not.toContain('49173')
  expect(captured).toMatchObject({
    env: { AD_PROBE_TOKEN: '<redacted>' },
    error: 'failed at <redacted> with Bearer <redacted> (port <redacted>)',
  })

  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  })
  const methods: string[] = []
  child.stdin.on('data', (chunk: Buffer) => {
    const message = JSON.parse(chunk.toString())
    methods.push(message.method)
    if (message.method === 'initialize' || message.method === 'thread/start') {
      const result = message.method === 'initialize' ? { userAgent: 'fake-codex' } : { thread: { id: 'fake-thread' } }
      child.stdout.write(JSON.stringify({ id: message.id, result }) + '\n')
    } else if (message.method === 'turn/start') {
      child.stderr.write(`connection stalled for ${url} with Bearer ${token}`)
    }
  })
  const kill = vi.spyOn(child, 'kill').mockImplementation(() => {
    child.emit('exit', null, 'SIGKILL')
    return true
  })
  const spawn = vi.fn().mockReturnValue(child)
  const turns = createTurnCounter(4)
  const result = await runAttempt({
    provider: 'codex', label: 'codex-new', kind: 'new', binary: 'fake-codex', cliVersion: '1.0.0',
    cwd: process.cwd(), url, token, turns, deadlineMs: 75,
  }, spawn)
  expect(spawn).toHaveBeenCalledWith('fake-codex', expect.arrayContaining(['app-server']), expect.objectContaining({
    shell: false, env: expect.objectContaining({ AD_PROBE_TOKEN: token }),
  }))
  expect(methods).toEqual(['initialize', 'initialized', 'thread/start', 'turn/start'])
  expect(kill).toHaveBeenCalledWith('SIGKILL')
  expect(result.report).toMatchObject({ chargedTurns: 1, errors: [expect.stringMatching(/deadline/i), expect.stringMatching(/connection stalled/)] })
  expect(JSON.stringify(result.report)).not.toContain(token)
  expect(JSON.stringify(result.report)).not.toContain('49173')
  for (let i = 1; i < 4; i++) expect(turns.charge()).toBe(true)
  expect(turns.charge()).toBe(false)
  expect(turns.charged).toBe(4)
  expect(() => createTurnCounter(5)).toThrow()
})
