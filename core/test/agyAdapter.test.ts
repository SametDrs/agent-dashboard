import { ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgyAdapter } from '../src/providers/agy/adapter'
import { NeedsRestartError, type AdapterEvent, type ProviderAdapter, type ProviderSession, type StartOptions } from '../src/providers/types'
import { SessionManager } from '../src/sessions/manager'

const fake = join(__dirname, 'helpers', 'fakeJsonRpc.mjs')
const fixtures = join(__dirname, 'fixtures', 'agy-acp')
const SID = '00000000-0000-4000-8000-000000000001'
const T = 20_000

// Thin tee wrapper around fakeJsonRpc.mjs so tests can inspect exact argv, env and stdin wire order
// while replaying fixtures through the real fakeJsonRpc.mjs helper.
const WRAPPER_SRC = `
import { spawn } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

const [reportPath, fakePath, ...rest] = process.argv.slice(2)
const envKeys = ['ELECTRON_RUN_AS_NODE', 'CODEX_THREAD_ID', 'CODEX_SANDBOX_MODE']
const env = Object.fromEntries(envKeys.map((k) => [k, process.env[k] ?? null]))
writeFileSync(reportPath, JSON.stringify({ argv: rest, cwd: process.cwd(), env }) + '\\n')

const child = spawn(process.execPath, [fakePath, ...rest], { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true })
const dec = new StringDecoder('utf8')
let buf = ''
function flush(s) {
  buf += s
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).replace(/\\r$/, '')
    buf = buf.slice(i + 1)
    if (line) appendFileSync(reportPath, JSON.stringify({ stdin: line }) + '\\n')
  }
}
process.stdin.on('data', (chunk) => {
  flush(dec.write(chunk))
  if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(chunk)
})
process.stdin.on('end', () => {
  flush(dec.end() + '\\n')
  if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end()
})
child.stdin.on('error', () => {})
child.on('exit', (code) => process.exit(code ?? 0))
`

const tmpDirs: string[] = []
const sessions: ProviderSession[] = []
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map((s) => s.close()))
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ad-agy-'))
  tmpDirs.push(d)
  return d
}

function writeSyntheticFixture(dir: string, name: string, rows: object[]): string {
  const p = join(dir, name)
  writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return p
}

interface Run {
  session: ProviderSession
  events: AdapterEvent[]
  logs: string[]
  next<K extends AdapterEvent['type']>(type: K, pred?: (e: Extract<AdapterEvent, { type: K }>) => boolean): Promise<Extract<AdapterEvent, { type: K }>>
  exited: Promise<Extract<AdapterEvent, { type: 'exit' }>>
  report(): { head: { argv: string[]; cwd: string; env: Record<string, string | null> }; stdin: any[] }
}

function run(
  fixture: string,
  opts: Partial<StartOptions> = {},
  fakeArgs: string[] = [],
  adapterOpts: { killDelayMs?: number; controlTimeoutMs?: number; killFallbackMs?: number; rawFake?: boolean } = {},
): Run {
  const dir = tmp()
  const reportPath = join(dir, 'report.ndjson')
  const wrapperPath = join(dir, 'wrapper.mjs')
  if (!adapterOpts.rawFake) writeFileSync(wrapperPath, WRAPPER_SRC)
  const fixturePath = isAbsolute(fixture) ? fixture : join(fixtures, fixture)
  const logs: string[] = []
  const prefixArgs = adapterOpts.rawFake
    ? [fake, '--fixture', fixturePath, ...fakeArgs]
    : [wrapperPath, reportPath, fake, '--fixture', fixturePath, ...fakeArgs]
  const adapter = createAgyAdapter(
    { command: process.execPath, prefixArgs },
    { log: (m) => logs.push(m), ...adapterOpts },
  )
  const events: AdapterEvent[] = []
  const waiters: { type: string; pred?: (e: any) => boolean; resolve: (e: any) => void }[] = []
  const start: StartOptions = {
    cwd: dir,
    model: null,
    effort: null,
    permissionMode: 'ask',
    sessionId: opts.resume ? SID : null,
    resume: false,
    ...opts,
  }
  const session = adapter.start(start, (e) => {
    events.push(e)
    for (let i = 0; i < waiters.length; i++) {
      const w = waiters[i]
      if (w.type === e.type && (!w.pred || w.pred(e))) {
        waiters.splice(i, 1)
        i--
        w.resolve(e)
      }
    }
  })
  sessions.push(session)
  const next: Run['next'] = (type, pred) =>
    new Promise((res) => {
      const seen = events.find((e) => e.type === type && (!pred || pred(e as any)))
      if (seen) return res(seen as any)
      waiters.push({ type, pred: pred as any, resolve: res })
    })
  return {
    session,
    events,
    logs,
    next,
    exited: next('exit'),
    report() {
      const lines = readFileSync(reportPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      return { head: lines[0], stdin: lines.slice(1).map((l) => JSON.parse(l.stdin)) }
    },
  }
}

const initOut = (caps: object = { loadSession: true, sessionCapabilities: { resume: {}, load: {} } }) => ({
  dir: 'out',
  msg: {
    jsonrpc: '2.0',
    id: 1,
    result: { protocolVersion: 1, agentCapabilities: caps, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' } },
  },
})

const newSessionOut = (sessionId = SID) => ({
  dir: 'out',
  msg: {
    jsonrpc: '2.0',
    id: 2,
    result: {
      sessionId,
      models: {
        availableModels: [
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          { modelId: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' },
        ],
        currentModelId: 'gemini-4-neon-high',
      },
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] },
      configOptions: [
        {
          id: 'thought_level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'high',
          options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
        },
      ],
    },
  },
})

it('declines live capture when trailing ACP chunks have no prompt id', { timeout: T }, async () => {
  const r = run('new-session.ndjson', { model: 'gemini-3.8-flash-low' })
  await r.next('init')
  expect(r.session.send('handoff summary', { handoff: true })).toBe(false)
  expect(r.session.send('Reply with the single word ok. Do not use any tools.')).toBe(true)
  expect(await r.next('turn.end')).toMatchObject({ ok: true })
  expect(r.events.some(e => e.type === 'turn.start')).toBe(false)
  expect(r.report().stdin.filter(msg => msg.method === 'session/prompt')).toHaveLength(1)
})

it('caps assistant text across flushes and limits both individual and total tool output', { timeout: T }, async () => {
  const head = 'a'.repeat(1024 * 1024)
  const toolHead = 'b'.repeat(256 * 1024)
  const tail = 'discard me'
  const marker = '\n… [output truncated]'
  const update = (data: object) => ({
    dir: 'out',
    msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: data } },
  })
  const chunk = (text: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  const progress = (toolCallId: string, rawOutput: string) =>
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress', rawOutput })
  const finish = (toolCallId: string, rawOutput?: string) =>
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput })
  const ids = Array.from({ length: 16 }, (_, i) => `tool-${i}`)
  const fix = writeSyntheticFixture(tmp(), 'output-caps.ndjson', [
    { dir: 'in', msg: { id: 1, method: 'initialize' } }, initOut(),
    { dir: 'in', msg: { id: 2, method: 'session/new' } }, newSessionOut(),
    { dir: 'in', msg: { id: 3, method: 'session/prompt' } },
    chunk(head.slice(0, 10)),
    update({ sessionUpdate: 'tool_call', toolCallId: ids[0], kind: 'execute' }),
    chunk(head.slice(10) + tail), chunk(tail),
    progress(ids[0], toolHead + tail), progress(ids[0], 'c' + toolHead + tail),
    ...ids.slice(1).map(id => progress(id, toolHead)),
    progress('over-budget', tail), progress('over-budget', tail),
    finish('over-budget'),
    finish(ids[0], 'replacement'),
    ...ids.slice(1).map(id => finish(id)),
    progress('reuses-budget', 'fits'), finish('reuses-budget'),
    { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
  ])
  const r = run(fix, {}, [], { rawFake: true })
  await r.next('init')
  expect(r.session.send('produce lots of output')).toBe(true)
  expect(await r.next('turn.end')).toMatchObject({ ok: true })
  for (const type of ['delta', 'assistant'] as const) {
    const output = r.events.flatMap(e => e.type === type ? [e.text] : []).join('')
    expect(output.length).toBe(head.length + marker.length)
    expect(output === head + marker).toBe(true)
  }
  const results = r.events.filter(e => e.type === 'tool.result')
  expect(results.find(e => e.toolUseId === ids[0])?.text === toolHead + marker).toBe(true)
  expect(results.find(e => e.toolUseId === 'over-budget')?.text).toBe(marker)
  expect(results.find(e => e.toolUseId === 'reuses-budget')?.text).toBe('fits')
})

it.each(['rejects', 'ignores'] as const)('persists and publishes the actual startup settings when agy %s the overrides', { timeout: T }, async (outcome) => {
  const dir = tmp()
  const actualModel = 'gemini-4-neon-high'
  const model = outcome === 'rejects' ? 'unavailable-model' : 'gemini-3.8-flash-low'
  const reply = (id: number, result: object) => ({ dir: 'out', msg: { jsonrpc: '2.0', id, result } })
  const reject = (id: number) => ({
    dir: 'out', msg: { jsonrpc: '2.0', id, error: { code: -32602, message: 'setting rejected' } },
  })
  const currentOptions = newSessionOut().msg.result.configOptions
  const fix = writeSyntheticFixture(dir, 'fallback.ndjson', [
    { dir: 'in', msg: { id: 1, method: 'initialize' } }, initOut({ loadSession: true }),
    { dir: 'in', msg: { id: 2, method: 'session/new' } }, newSessionOut(),
    { dir: 'in', msg: { id: 3, method: 'session/set_model' } },
    outcome === 'rejects' ? reject(3) : reply(3, {}),
    ...(outcome === 'ignores' ? [{
      dir: 'out', msg: {
        jsonrpc: '2.0', method: 'session/update', params: {
          sessionId: SID,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [
              { id: 'model', category: 'model', currentValue: actualModel },
              ...currentOptions,
            ],
          },
        },
      },
    }] : []),
    { dir: 'in', msg: { id: 4, method: 'session/set_config_option' } },
    outcome === 'rejects' ? reject(4) : reply(4, { configOptions: currentOptions }),
  ])
  const base = createAgyAdapter({ command: process.execPath, prefixArgs: [fake, '--fixture', fix] })
  let reportInit!: () => void
  const initialized = new Promise<void>(resolve => { reportInit = resolve })
  const adapter: ProviderAdapter = {
    ...base,
    start(opts, onEvent) {
      const session = base.start(opts, event => {
        onEvent(event)
        if (event.type === 'init') reportInit()
      })
      sessions.push(session)
      return session
    },
  }
  const update = vi.fn()
  const publish = vi.fn()
  const appendItem = vi.fn()
  const manager = new SessionManager({
    adapters: { agy: adapter, claude: null, codex: null },
    workspaces: {
      list: () => [], get: () => null, rename: () => null, archive: () => 'missing', touch() {},
      upsert: ({ path }, now) => ({ id: 'w1', path, name: 'Workspace', createdAt: now, lastUsedAt: now, archived: false }),
      attachSession: () => 'w1',
    },
    workspaceChanged() {},
    repo: {
      insert() {}, remove() {}, update, open: () => [], appendItem,
      get: () => null, history: () => [], reopen: () => false,
      lastSeq: () => -1, page: () => ({ items: [], hasMore: false }),
    },
    publish, chat() {}, delta() {},
  })
  const created = await manager.create({ provider: 'agy', cwd: dir, model, effort: 'low', permissionMode: 'ask' })
  expect(created).toMatchObject({ ok: true })
  await initialized
  expect(manager.list()[0]).toMatchObject({ model: actualModel, effort: 'high' })
  expect(update.mock.calls.some(([, patch]) => patch.model === actualModel)).toBe(true)
  expect(update.mock.calls.some(([, patch]) => patch.effort === 'high')).toBe(true)
  expect(publish.mock.lastCall?.[0]).toMatchObject({ model: actualModel, effort: 'high' })
  expect(appendItem.mock.calls.map(([, item]) => item)).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'notice', detail: expect.stringContaining('initial set_model failed') }),
    expect.objectContaining({ kind: 'notice', detail: expect.stringContaining('initial set_effort failed') }),
  ]))
})

const dashboardMcp = { name: 'agent_dashboard_0123456789abcdef01234567',
  url: 'http://127.0.0.1:1234/mcp/synthetic', bearerToken: 'synthetic-dashboard-test-value-0001' }

it('injects only on verified parent paths', { timeout: T }, async () => {
  const parent = run('session-mcp.ndjson', { mcp: dashboardMcp, sessionInstructions: 'Test session instructions.' })
  await parent.next('init')
  const expectedServer = { type: 'http', name: dashboardMcp.name, url: dashboardMcp.url,
    headers: [{ name: 'Authorization', value: `Bearer ${dashboardMcp.bearerToken}` }] }
  expect(parent.report().stdin.find(m => m.method === 'session/new').params.mcpServers).toEqual([expectedServer])
  expect(parent.report().head.argv.join(' ')).not.toContain(dashboardMcp.bearerToken)
  parent.session.send('first')
  const first = await parent.next('approval.request')
  expect(first.ask.toolUseId).toBe('dashboard')
  expect(parent.report().stdin.find(m => m.id === 40)).toBeUndefined()
  expect(parent.session.respond(first.ask.id, { decision: 'deny' })).toBe(true)
  const approval = await parent.next('approval.request', e => e.ask.toolUseId === 'ambiguous')
  parent.session.respond(approval.ask.id, { decision: 'deny' })
  const prefix = await parent.next('approval.request', e => e.ask.toolUseId === 'prefix-match')
  parent.session.respond(prefix.ask.id, { decision: 'deny' })
  await parent.next('turn.end')
  expect(parent.report().stdin.find(m => m.id === 40)).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'reject' } } })
  parent.session.send('second')
  await vi.waitFor(() => expect(parent.events.filter(e => e.type === 'turn.end')).toHaveLength(2))
  await parent.session.close()
  expect((await parent.exited).stderrTail).toContain('[redacted]')
  expect(JSON.stringify({ events: parent.events, logs: parent.logs })).not.toContain(dashboardMcp.bearerToken)
  for (const [fixture, method, mcp, servers] of [
    ['load-resume.ndjson', 'session/resume', dashboardMcp, [expectedServer]],
    ['session-mcp-load.ndjson', 'session/load', dashboardMcp, []],
    ['new-session.ndjson', 'session/new', undefined, []],
  ] as const) {
    const r = run(fixture, { resume: method !== 'session/new', mcp })
    await r.next('init')
    expect(r.report().stdin.find(m => m.method === method).params.mcpServers).toEqual(servers)
  }
})

it('reports session/load without dashboard tools and omits the orchestration prefix', { timeout: T }, async () => {
  const r = run('session-mcp-load.ndjson', { resume: true, mcp: dashboardMcp, sessionInstructions: 'Test instructions.' })
  await r.next('init')
  expect(r.events).toContainEqual({ type: 'notice', code: 'warning', orchestration: 'unsupported-cli', detail: expect.stringContaining('session/load') })
  r.session.send('first')
  await r.next('turn.end')
  expect(r.report().stdin.find(m => m.method === 'session/prompt').params.prompt[0].text).toBe('first')
})

it('retains the agy prefix after a failed first prompt', { timeout: T }, async () => {
  const fix = writeSyntheticFixture(tmp(), 'prefix-retry.ndjson', [
    { dir: 'in', msg: { id: 1, method: 'initialize' } }, initOut(),
    { dir: 'in', msg: { id: 2, method: 'session/new' } }, newSessionOut(),
    { dir: 'in', msg: { id: 3, method: 'session/prompt' } },
    { dir: 'out', msg: { jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'prompt rejected' } } },
    { dir: 'in', msg: { id: 4, method: 'session/prompt' } },
    { dir: 'out', msg: { jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } } },
    { dir: 'in', msg: { id: 5, method: 'session/prompt' } },
    { dir: 'out', msg: { jsonrpc: '2.0', id: 5, result: { stopReason: 'end_turn' } } },
  ])
  const r = run(fix, { mcp: dashboardMcp, sessionInstructions: 'Test instructions.' })
  await r.next('init')
  for (const text of ['first', 'second', 'third']) r.session.send(text)
  await vi.waitFor(() => expect(r.events.filter(e => e.type === 'turn.end')).toHaveLength(3))
  expect(r.report().stdin.filter(m => m.method === 'session/prompt').map(m => m.params.prompt[0].text))
    .toEqual([expect.stringMatching(/Test instructions\.[\s\S]+first$/),
      expect.stringMatching(/Test instructions\.[\s\S]+second$/), 'third'])
})

it('consumes the agy prefix after either form of prompt cancellation', { timeout: T }, async () => {
  for (const cancellation of [
    { result: { stopReason: 'cancelled' } },
    { error: { code: -32800, message: 'Request cancelled' } },
  ]) {
    const fix = writeSyntheticFixture(tmp(), 'prefix-cancel.ndjson', [
      { dir: 'in', msg: { id: 1, method: 'initialize' } }, initOut(),
      { dir: 'in', msg: { id: 2, method: 'session/new' } }, newSessionOut(),
      { dir: 'in', msg: { id: 3, method: 'session/prompt' } },
      { dir: 'in', msg: { method: 'session/cancel', params: { sessionId: SID } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, ...cancellation } },
      { dir: 'in', msg: { id: 4, method: 'session/prompt' } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } } },
    ])
    const r = run(fix, { mcp: dashboardMcp, sessionInstructions: 'Test instructions.' })
    await r.next('init')
    expect(r.session.send('first')).toBe(true)
    await r.session.interrupt()
    expect(await r.next('turn.end')).toMatchObject({ ok: false, interrupted: true })
    expect(r.session.send('second')).toBe(true)
    await r.next('turn.end', e => e.ok)
    expect(r.report().stdin.filter(m => m.method === 'session/prompt').map(m => m.params.prompt[0].text))
      .toEqual([expect.stringMatching(/Test instructions\.[\s\S]+first$/), 'second'])
  }
})

it('redacts agy startup failure notice details', { timeout: T }, async () => {
  const url = dashboardMcp.url.replaceAll('/', '\\/')
  const fix = writeSyntheticFixture(tmp(), 'mcp-startup-failure.ndjson', [
    { dir: 'in', msg: { id: 1, method: 'initialize' } }, initOut(),
    { dir: 'in', msg: { id: 2, method: 'session/new' } }, newSessionOut(),
    { dir: 'in', msg: { id: 3, method: 'session/set_mode' } },
    { dir: 'out', msg: { jsonrpc: '2.0', id: 3, error: {
      code: -32602, message: `rejected ${url} Bearer ${dashboardMcp.bearerToken}`,
    } } },
  ])
  const r = run(fix, { mcp: dashboardMcp, permissionMode: 'plan' })
  expect(await r.next('notice')).toEqual({
    type: 'notice', code: 'resumeFailed', cause: 'startup', detail: 'initial set_mode failed: rejected [redacted] Bearer [redacted]',
  })
})

it('bootstrap instructions ride the first normal prompt without a second turn', { timeout: T }, async () => {
  const r = run('session-mcp.ndjson', { sessionInstructions: 'Test session instructions.' })
  await r.next('init')
  expect(r.report().stdin.find(m => m.method === 'session/new').params.systemPrompt).toBeUndefined()
  expect(r.session.send('capture', { handoff: true })).toBe(false)
  r.session.send('first')
  const dashboard = await r.next('approval.request', e => e.ask.toolUseId === 'dashboard')
  const foreign = await r.next('approval.request', e => e.ask.toolUseId === 'ambiguous')
  const prefix = await r.next('approval.request', e => e.ask.toolUseId === 'prefix-match')
  r.session.respond(dashboard.ask.id, { decision: 'deny' })
  r.session.respond(foreign.ask.id, { decision: 'deny' })
  r.session.respond(prefix.ask.id, { decision: 'deny' })
  await r.next('turn.end')
  r.session.send('second')
  await vi.waitFor(() => expect(r.events.filter(e => e.type === 'turn.end')).toHaveLength(2))
  expect(r.report().stdin.filter(m => m.method === 'session/prompt').map(m => m.params.prompt[0].text))
    .toEqual([expect.stringMatching(/Test session instructions\.[\s\S]+first$/), 'second'])
})

describe('agy adapter: plan tests', () => {
  it('initialize advertises no fs/terminal', { timeout: T }, async () => {
    const r = run('new-session.ndjson', { model: 'gemini-3.8-flash-low' })
    await r.next('init')
    await r.session.close()
    const initReq = r.report().stdin.find((m) => m.method === 'initialize')
    expect(initReq).toBeDefined()
    expect(initReq.jsonrpc).toBe('2.0')
    expect(initReq.params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    })
  })

  it('new session emits init', { timeout: T }, async () => {
    const r = run('new-session.ndjson', { model: 'gemini-3.8-flash-low' })
    const init = await r.next('init')
    expect(init.nativeId).toBe(SID)
    expect(init.model).toBe('gemini-3.8-flash-low')
    expect(init.models.length).toBeGreaterThan(0)
    expect(init.models.find((m) => m.value === 'gemini-3.8-flash-low')).toEqual({
      value: 'gemini-3.8-flash-low',
      label: 'Gemini 3.8 Flash (Low)',
    })
    expect(init.efforts).toEqual(['low', 'medium', 'high', 'xhigh'])

    expect(r.session.send('Reply with the single word ok. Do not use any tools.')).toBe(true)
    const end = await r.next('turn.end')
    expect(end).toMatchObject({ ok: true, interrupted: false })
    expect(r.events.filter((e) => e.type === 'delta').map((e) => e.text).join('')).toBe('ok')
    expect(r.events.find((e) => e.type === 'assistant')).toEqual({ type: 'assistant', text: 'ok' })
    expect(r.events.some((e) => e.type === 'usage' && e.totalTokens === 11719 && e.contextWindow === 1048576)).toBe(true)
    await r.session.close()
  })

  it('chunks stream and flush before tool_call', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'chunks-tool.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking ' } } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'file...' } } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'tool_call', toolCallId: 'call_1', kind: 'read', title: 'Read a.txt', status: 'in_progress', rawInput: { path: 'a.txt' } } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'contents' } }] } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    expect(r.session.send('read a.txt')).toBe(true)
    await r.next('turn.end')
    const seq = r.events.filter((e) => ['delta', 'assistant', 'tool.call', 'tool.result', 'turn.end'].includes(e.type))
    expect(seq.map((e) => e.type)).toEqual(['delta', 'delta', 'assistant', 'tool.call', 'tool.result', 'delta', 'assistant', 'turn.end'])
    expect(seq[2]).toEqual({ type: 'assistant', text: 'Checking file...' })
    expect(seq[3]).toEqual({ type: 'tool.call', toolUseId: 'call_1', name: 'read', input: { path: 'a.txt' } })
    expect(seq[4]).toEqual({ type: 'tool.result', toolUseId: 'call_1', ok: true, text: 'contents' })
    expect(seq[6]).toEqual({ type: 'assistant', text: 'Done!' })
    await r.session.close()
  })

  it('permission allow_once/reject_once', { timeout: T }, async () => {
    const rAllow = run('permission-allow.ndjson', { model: 'gemini-3.8-flash-low' })
    await rAllow.next('init')
    rAllow.session.send('run shell')
    const reqAllow = await rAllow.next('approval.request')
    expect(reqAllow.ask).toMatchObject({
      kind: 'tool',
      tool: 'execute',
      toolUseId: 'call_1',
      canAllowSession: false,
    })
    expect(reqAllow.ask.id).not.toBe('1')
    expect(rAllow.session.respond(reqAllow.ask.id, { decision: 'allow' })).toBe(true)
    // Double respond is ignored.
    expect(rAllow.session.respond(reqAllow.ask.id, { decision: 'allow' })).toBe(false)
    const endAllow = await rAllow.next('turn.end')
    expect(endAllow).toMatchObject({ ok: true, interrupted: false })
    expect(rAllow.events.some((e) => e.type === 'tool.result' && e.toolUseId === 'call_1' && e.ok === true)).toBe(true)
    await rAllow.session.close()
    const allowReply = rAllow.report().stdin.find((m) => m.id === '1' && 'result' in m)
    expect(allowReply).toEqual({ jsonrpc: '2.0', id: '1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } })

    const rReject = run('permission-reject.ndjson', { model: 'gemini-3.8-flash-low' })
    await rReject.next('init')
    rReject.session.send('run shell')
    const reqReject = await rReject.next('approval.request')
    expect(rReject.session.respond(reqReject.ask.id, { decision: 'deny' })).toBe(true)
    const endReject = await rReject.next('turn.end')
    expect(endReject).toMatchObject({ ok: true, interrupted: false })
    expect(rReject.events.some((e) => e.type === 'tool.result' && e.toolUseId === 'call_1' && e.ok === false)).toBe(true)
    await rReject.session.close()
    const rejectReply = rReject.report().stdin.find((m) => m.id === '1' && 'result' in m)
    expect(rejectReply).toEqual({ jsonrpc: '2.0', id: '1', result: { outcome: { outcome: 'selected', optionId: 'deny' } } })
  })

  it('allowSession hidden when not allowed', { timeout: T }, async () => {
    const dir = tmp()
    // Even if an agent includes allow_always, capabilities.allowSession is false for agy.
    const fix = writeSyntheticFixture(dir, 'perm-always.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          id: 'p1',
          method: 'session/request_permission',
          params: {
            sessionId: SID,
            toolCall: { toolCallId: 'call_1', kind: 'execute', title: 'echo hi', rawInput: { CommandLine: 'echo hi' } },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'always', name: 'Always', kind: 'allow_always' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          },
        },
      },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 'p1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    r.session.send('run')
    const req = await r.next('approval.request')
    expect(req.ask.canAllowSession).toBe(false)
    // allowSession is rejected without consuming the pending approval.
    expect(r.session.respond(req.ask.id, { decision: 'allowSession' })).toBe(false)
    expect(r.session.respond(req.ask.id, { decision: 'allow' })).toBe(true)
    await r.next('turn.end')
    await r.session.close()
  })

  it('cancel answers pending permissions cancelled then notifies session/cancel', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'cancel-perm.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          id: 'perm-9',
          method: 'session/request_permission',
          params: {
            sessionId: SID,
            toolCall: { toolCallId: 'call_1', kind: 'execute', title: 'sleep 10', rawInput: { CommandLine: 'sleep 10' } },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          },
        },
      },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 'perm-9', result: { outcome: { outcome: 'cancelled' } } } },
      { dir: 'in', msg: { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SID } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    r.session.send('sleep 10')
    const req = await r.next('approval.request')
    const interrupting = r.session.interrupt()
    // Respond after cancel must return false.
    expect(r.session.respond(req.ask.id, { decision: 'allow' })).toBe(false)
    await interrupting
    const cancelled = r.events.find((e) => e.type === 'approval.cancelled')
    expect(cancelled).toEqual({ type: 'approval.cancelled', id: req.ask.id })
    const end = await r.next('turn.end')
    expect(end).toMatchObject({ ok: false, interrupted: true })
    await r.session.close()
    const stdin = r.report().stdin
    const permIdx = stdin.findIndex((m) => m.id === 'perm-9' && 'result' in m)
    const cancelIdx = stdin.findIndex((m) => m.method === 'session/cancel')
    expect(permIdx).toBeGreaterThan(-1)
    expect(cancelIdx).toBeGreaterThan(permIdx)
    expect(stdin[permIdx].result).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(stdin[cancelIdx].params).toEqual({ sessionId: SID })
  })

  it('replays recorded cancel.ndjson (streaming then pending permission)', { timeout: T }, async () => {
    const r = run('cancel.ndjson', { model: 'gemini-3.8-flash-low' })
    await r.next('init')
    r.session.send('Count from 1 to 60')
    await r.next('delta')
    await r.session.interrupt()
    const end1 = await r.next('turn.end')
    expect(end1).toMatchObject({ ok: false, interrupted: true })
    expect(r.events.some((e) => e.type === 'assistant' && e.text === '1\n')).toBe(true)

    r.session.send('Run shell')
    await r.next('approval.request')
    await r.session.interrupt()
    const ends = r.events.filter((e) => e.type === 'turn.end')
    expect(ends).toHaveLength(2)
    expect(ends[1]).toMatchObject({ ok: false, interrupted: true })
    await r.session.close()
  })

  it('load drops replayed updates', { timeout: T }, async () => {
    const dir = tmp()
    // Agent advertises loadSession only (no sessionCapabilities.resume), so adapter uses session/load.
    const fix = writeSyntheticFixture(dir, 'load-replay.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut({ loadSession: true, sessionCapabilities: { load: {} } }),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/load', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old user' } } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old reply' } } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'tool_call', toolCallId: 'call_old', kind: 'read', title: 'Old', rawInput: {} } } } },
      newSessionOut(SID),
      // Immediately after session/load response: must NOT be dropped.
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'usage_update', used: 4200, size: 1048576 } } } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fresh' } } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix, { resume: true, sessionId: SID })
    const init = await r.next('init')
    expect(init.nativeId).toBe(SID)
    // Post-load update arrives even before any prompt is sent.
    const postLoadUsage = await r.next('usage')
    expect(postLoadUsage).toEqual({ type: 'usage', totalTokens: 4200, contextWindow: 1048576 })
    // Nothing from replay was emitted.
    expect(r.events.filter((e) => ['delta', 'assistant', 'tool.call'].includes(e.type))).toEqual([])
    r.session.send('new turn')
    await r.next('turn.end')
    expect(r.events.filter((e) => e.type === 'delta').map((e) => e.text)).toEqual(['fresh'])
    expect(r.events.filter((e) => e.type === 'assistant').map((e) => e.text)).toEqual(['fresh'])
    expect(r.events.filter((e) => e.type === 'tool.call')).toEqual([])
    await r.session.close()
  })

  it('load-unknown emits resumeFailed', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'load-unknown-synth.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/resume', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 2, error: { code: -32603, message: `Failed to read session ${SID}; retry, or load it with session/load` } } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/load', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, error: { code: -32002, message: `Session not found: ${SID}` } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix, { resume: true, sessionId: SID })
    const notice = await r.next('notice')
    expect(notice).toEqual({ type: 'notice', code: 'resumeFailed', cause: 'resume', detail: `Session not found: ${SID}` })
    expect(r.events.some((e) => e.type === 'init')).toBe(false)
    await r.exited
  })

  it('resume uses session/resume when advertised (load-resume.ndjson)', { timeout: T }, async () => {
    const r = run('load-resume.ndjson', { resume: true, sessionId: SID })
    const init = await r.next('init')
    expect(init.nativeId).toBe(SID)
    await r.session.close()
    const methods = r.report().stdin.map((m) => m.method)
    expect(methods).toEqual(['initialize', 'session/resume'])
  })

  it('queued second prompt', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'two-prompts.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          id: 'q1',
          method: 'session/request_permission',
          params: {
            sessionId: SID,
            toolCall: { toolCallId: 'call_1', kind: 'execute', title: 'step 1', rawInput: {} },
            options: [{ optionId: 'allow', kind: 'allow_once' }],
          },
        },
      },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 'q1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first' } } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 4, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'second' } } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    expect(r.session.send('one')).toBe(true)
    expect(r.session.send('two')).toBe(true)
    const req = await r.next('approval.request')
    // While prompt 1 is still in flight, only ONE session/prompt has been sent.
    expect(r.report().stdin.filter((m) => m.method === 'session/prompt').map((p) => p.params.prompt[0].text)).toEqual(['one'])
    expect(r.session.respond(req.ask.id, { decision: 'allow' })).toBe(true)
    await r.next('turn.end', () => r.events.filter((e) => e.type === 'turn.end').length === 2)
    expect(r.events.filter((e) => e.type === 'assistant').map((e) => e.text)).toEqual(['first', 'second'])
    await r.session.close()
    const prompts = r.report().stdin.filter((m) => m.method === 'session/prompt')
    expect(prompts.map((p) => p.params.prompt[0].text)).toEqual(['one', 'two'])
  })

  it('bypass spawns with --dangerously-skip-permissions', { timeout: T }, async () => {
    const r = run('bypass-flag.ndjson', { permissionMode: 'bypass', model: 'gemini-3.8-flash-low' })
    await r.next('init')
    r.session.send('run shell')
    await r.next('turn.end')
    expect(r.events.some((e) => e.type === 'approval.request')).toBe(false)
    await r.session.close()
    const argv = r.report().head.argv
    expect(argv.slice(-2)).toEqual(['acp', '--dangerously-skip-permissions'])
  })

  it('bypass transition rejects with NeedsRestartError', { timeout: T }, async () => {
    const rAsk = run('new-session.ndjson', { permissionMode: 'ask', model: 'gemini-3.8-flash-low' })
    await rAsk.next('init')
    await expect(rAsk.session.setPermissionMode('bypass')).rejects.toBeInstanceOf(NeedsRestartError)
    await rAsk.session.close()

    const rBypass = run('bypass-flag.ndjson', { permissionMode: 'bypass', model: 'gemini-3.8-flash-low' })
    await rBypass.next('init')
    await expect(rBypass.session.setPermissionMode('ask')).rejects.toBeInstanceOf(NeedsRestartError)
    await expect(rBypass.session.setPermissionMode('acceptEdits')).rejects.toBeInstanceOf(NeedsRestartError)
    await expect(rBypass.session.setPermissionMode('plan')).rejects.toBeInstanceOf(NeedsRestartError)
    // Staying in bypass does not require restart.
    await expect(rBypass.session.setPermissionMode('bypass')).resolves.toBeUndefined()
    await rBypass.session.close()
  })

  it('fs request gets -32601', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'fs-req.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 'fs-1', method: 'fs/read_text_file', params: { sessionId: SID, path: '/a.txt' } } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 'fs-1', error: { code: -32601, message: 'Method not found' } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 'term-1', method: 'terminal/create', params: { sessionId: SID, command: 'echo' } } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 'term-1', error: { code: -32601, message: 'Method not found' } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 'el-1', method: 'elicitation/create', params: { sessionId: SID } } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 'el-1', error: { code: -32601, message: 'Method not found' } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    r.session.send('read')
    await r.next('turn.end')
    await r.session.close()
    const errors = r.report().stdin.filter((m) => 'error' in m)
    expect(errors).toEqual([
      { jsonrpc: '2.0', id: 'fs-1', error: { code: -32601, message: 'Method not found' } },
      { jsonrpc: '2.0', id: 'term-1', error: { code: -32601, message: 'Method not found' } },
      { jsonrpc: '2.0', id: 'el-1', error: { code: -32601, message: 'Method not found' } },
    ])
  })

  it('exit mid-prompt', { timeout: T }, async () => {
    // --exit-after 6 crashes after streaming begins in new-session.ndjson (before prompt response).
    const r = run('new-session.ndjson', { model: 'gemini-3.8-flash-low' }, ['--exit-after', '6'], { rawFake: true })
    await r.next('init')
    expect(r.session.send('hi')).toBe(true)
    const interruptErr = r.session.interrupt().then(() => null, (err: unknown) => err)
    const ex = await r.exited
    expect(ex.code).toBe(3)
    expect(ex.stderrTail).toContain('boom')
    expect(await interruptErr).toBeInstanceOf(Error)
    expect(r.events.filter((e) => e.type === 'exit')).toHaveLength(1)
    expect(r.events.filter((e) => e.type === 'turn.end')).toEqual([
      { type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null },
    ])
    expect(r.session.send('after exit')).toBe(false)
  })
})

describe('agy adapter: live controls and edge cases', () => {
  it('live setModel, setEffort, setPermissionMode (including errors and lagged mode updates)', { timeout: T }, async () => {
    const rModel = run('set-model.ndjson')
    await rModel.next('init')
    await rModel.session.setModel('gemini-4-neon-high')
    // Fixture also has set_config_option in between; test error via synthetic fixture below.
    await rModel.session.close()

    const rEffort = run('set-effort.ndjson')
    await rEffort.next('init')
    await rEffort.session.setEffort!('low')
    await expect(rEffort.session.setEffort!('bogus')).rejects.toThrow(/unsupported effort/)
    await rEffort.session.close()

    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'live-mode.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/set_mode', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: {} } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 4, method: 'session/set_mode', params: {} } },
      // Lagged notification for previous mode arrives before plan response.
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 4, result: {} } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 5, method: 'session/set_model', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 5, error: { code: -32602, message: 'Unknown model ID: bad' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    await r.session.setPermissionMode('acceptEdits')
    await r.session.setPermissionMode('plan')
    await expect(r.session.setModel('bad')).rejects.toThrow(/Unknown model ID/)
    expect(r.events.filter((e) => e.type === 'mode').map((e) => e.permissionMode)).toEqual(['acceptEdits', 'plan'])
    await r.session.close()
  })

  it('edit-no-prompt emits tool.call and diff tool.result without approval', { timeout: T }, async () => {
    const r = run('edit-no-prompt.ndjson', { model: 'gemini-3.8-flash-low' })
    await r.next('init')
    r.session.send('create note.txt')
    await r.next('turn.end')
    expect(r.events.some((e) => e.type === 'approval.request')).toBe(false)
    expect(r.events.filter((e) => e.type === 'tool.call').map((e) => [e.toolUseId, e.name])).toEqual([
      ['call_1', 'edit'],
      ['call_2', 'edit'],
    ])
    const results = r.events.filter((e) => e.type === 'tool.result')
    expect(results.map((e) => [e.toolUseId, e.ok])).toEqual([
      ['call_1', false],
      ['call_2', true],
    ])
    expect(results[1].text).toContain('/C:/work/demo/note.txt')
    await r.session.close()
  })

  it('close while a request is pending rejects it and emits no events after exit', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'hang-set-model.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      // Never answers id 3 (session/set_model).
    ])
    const r = run(fix, {}, [], { rawFake: true })
    await r.next('init')
    const pendingErr = r.session.setModel('gemini-4-neon-low').then(() => null, (err: unknown) => err)
    await r.session.close()
    const err = await pendingErr
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toMatch(/exited/)
    expect(r.events.filter((e) => e.type === 'exit')).toHaveLength(1)
    expect(r.session.send('late')).toBe(false)
    expect(r.session.respond('1', { decision: 'allow' })).toBe(false)
    await expect(r.session.setModel('x')).rejects.toThrow(/exited/)
    await expect(r.session.interrupt()).rejects.toThrow(/exited/)
  })

  it('cancel when idle resolves immediately and drops queued prompts during active turn', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'cancel-drops-queue.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part' } } } } },
      { dir: 'in', msg: { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SID } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    // Interrupt while idle resolves immediately without sending session/cancel.
    await expect(r.session.interrupt()).resolves.toBeUndefined()
    r.session.send('first')
    r.session.send('queued-should-drop')
    await r.next('delta')
    await r.session.interrupt()
    await r.next('turn.end', () => r.events.filter((e) => e.type === 'turn.end').length === 2)
    await r.session.close()
    const ends = r.events.filter((e) => e.type === 'turn.end')
    expect(ends).toHaveLength(2)
    expect(ends[0]).toMatchObject({ ok: false, interrupted: true })
    expect(ends[1]).toEqual({ type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null })
    const prompts = r.report().stdin.filter((m) => m.method === 'session/prompt')
    expect(prompts.map((p) => p.params.prompt[0].text)).toEqual(['first'])
  })

  it('child env drops ELECTRON_RUN_AS_NODE, CODEX_THREAD_ID and CODEX_SANDBOX*', { timeout: T }, async () => {
    const keys = ['ELECTRON_RUN_AS_NODE', 'CODEX_THREAD_ID', 'CODEX_SANDBOX_MODE'] as const
    const saved = keys.map((k) => process.env[k])
    for (const k of keys) process.env[k] = '1'
    try {
      const r = run('new-session.ndjson', { model: 'gemini-3.8-flash-low' })
      await r.next('init')
      await r.session.close()
      expect(r.report().head.env).toEqual({ ELECTRON_RUN_AS_NODE: null, CODEX_THREAD_ID: null, CODEX_SANDBOX_MODE: null })
    } finally {
      keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])))
    }
  })

  it('validates start options synchronously and handles missing binary cleanly', { timeout: T }, async () => {
    const adapter = createAgyAdapter({ command: join(tmp(), 'no-such-agy.exe'), prefixArgs: [] }, { log: () => {} })
    const base: StartOptions = { cwd: tmpdir(), model: null, effort: null, permissionMode: 'ask', sessionId: null, resume: false }
    expect(() => adapter.start({ ...base, model: '--bad' }, () => {})).toThrow()
    expect(() => adapter.start({ ...base, effort: 'turbo' }, () => {})).toThrow()
    expect(() => adapter.start({ ...base, permissionMode: 'auto' as any }, () => {})).toThrow()
    expect(() => adapter.start({ ...base, resume: true, sessionId: null }, () => {})).toThrow()
    expect(() => adapter.start({ ...base, resume: false, sessionId: SID }, () => {})).toThrow()

    const events: AdapterEvent[] = []
    const exited = new Promise<AdapterEvent>((res) => {
      const s = adapter.start(base, (e) => {
        events.push(e)
        if (e.type === 'exit') res(e)
      })
      sessions.push(s)
    })
    expect(await exited).toMatchObject({ type: 'exit', code: null })
    expect(events.filter((e) => e.type === 'exit')).toHaveLength(1)
  })

  it('tolerates garbage lines on stdout', { timeout: T }, async () => {
    const r = run('new-session.ndjson', { model: 'gemini-3.8-flash-low' }, ['--garbage'], { rawFake: true })
    await r.next('init')
    r.session.send('hi')
    const end = await r.next('turn.end')
    expect(end).toMatchObject({ ok: true, interrupted: false })
    await r.session.close()
  })
})

describe('agy adapter: review round 1 regressions', () => {
  it('Stop crossing with end_turn emits cancelled turn.end for queued prompt', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'cross-end-turn.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } } },
      { dir: 'in', msg: { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SID } } },
      // Agent already finished with end_turn before seeing cancel.
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    expect(r.session.send('p1')).toBe(true)
    expect(r.session.send('p2')).toBe(true)
    await r.next('delta')
    await r.session.interrupt()
    const ends = r.events.filter((e) => e.type === 'turn.end')
    expect(ends).toHaveLength(2)
    expect(ends[0]).toMatchObject({ ok: true, interrupted: false })
    expect(ends[1]).toEqual({ type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null })
    await r.session.close()
    expect(r.report().stdin.filter((m) => m.method === 'session/prompt').map((p) => p.params.prompt[0].text)).toEqual(['p1'])
  })

  it('Stop during startup emits cancelled turn.end for queued prompts', { timeout: T }, async () => {
    const r = run('new-session.ndjson', { model: 'gemini-3.8-flash-low' })
    expect(r.session.send('early-1')).toBe(true)
    expect(r.session.send('early-2')).toBe(true)
    await r.session.interrupt()
    const ends = r.events.filter((e) => e.type === 'turn.end')
    expect(ends).toEqual([
      { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
      { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
    ])
    await r.next('init')
    await r.session.close()
    expect(r.report().stdin.filter((m) => m.method === 'session/prompt')).toEqual([])
  })

  it('approval ids are unique across sessions and distinguish numeric vs string RPC ids', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'typed-perm-ids.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          id: 3,
          method: 'session/request_permission',
          params: {
            sessionId: SID,
            toolCall: { toolCallId: 'c1', kind: 'execute', title: 'num', rawInput: {} },
            options: [{ optionId: 'a1', kind: 'allow_once' }],
          },
        },
      },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          id: '3',
          method: 'session/request_permission',
          params: {
            sessionId: SID,
            toolCall: { toolCallId: 'c2', kind: 'execute', title: 'str', rawInput: {} },
            options: [{ optionId: 'a2', kind: 'allow_once' }],
          },
        },
      },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, result: { outcome: { outcome: 'selected', optionId: 'a1' } } } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: '3', result: { outcome: { outcome: 'selected', optionId: 'a2' } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
      { dir: 'exit', code: 0 },
    ])
    const r1 = run(fix)
    await r1.next('init')
    r1.session.send('go')
    await r1.next('approval.request', () => r1.events.filter((e) => e.type === 'approval.request').length === 2)
    const asks1 = r1.events.filter((e) => e.type === 'approval.request').map((e) => e.ask)
    expect(asks1[0].id).not.toBe(asks1[1].id)
    expect(r1.session.respond(asks1[0].id, { decision: 'allow' })).toBe(true)
    expect(r1.session.respond(asks1[1].id, { decision: 'allow' })).toBe(true)
    await r1.next('turn.end')
    await r1.session.close()

    const r2 = run(fix)
    await r2.next('init')
    r2.session.send('go')
    const ask2 = (await r2.next('approval.request')).ask
    expect(ask2.id).not.toBe(asks1[0].id)
    // Stale id from previous session cannot approve new session.
    expect(r2.session.respond(asks1[0].id, { decision: 'allow' })).toBe(false)
    await r2.session.close()
  })

  it('startup fails on set_mode error and reports effective values with notice on set_model/set_effort error', { timeout: T }, async () => {
    const dir = tmp()
    const modeFailFix = writeSyntheticFixture(dir, 'start-mode-fail.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/set_mode', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'mode plan rejected' } } },
      { dir: 'exit', code: 0 },
    ])
    const rMode = run(modeFailFix, { permissionMode: 'plan' })
    rMode.session.send('queued-before-mode-fail')
    const modeNotice = await rMode.next('notice')
    expect(modeNotice.code).toBe('resumeFailed')
    expect(modeNotice).toMatchObject({ cause: 'startup' })
    expect(modeNotice.detail).toContain('mode plan rejected')
    expect(rMode.events.some((e) => e.type === 'init')).toBe(false)
    expect(rMode.events.filter((e) => e.type === 'turn.end')).toEqual([
      { type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null },
    ])
    // Queued turn.end must precede resumeFailed so SessionManager records it before detaching.
    const turnEndIdx = rMode.events.findIndex((e) => e.type === 'turn.end')
    const noticeIdx = rMode.events.findIndex((e) => e.type === 'notice')
    expect(turnEndIdx).toBeGreaterThan(-1)
    expect(turnEndIdx).toBeLessThan(noticeIdx)
    await rMode.exited

    const modelEffortFailFix = writeSyntheticFixture(dir, 'start-model-effort-fail.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/set_model', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'Unknown model ID: bad-m' } } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 4, method: 'session/set_config_option', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 4, error: { code: -32602, message: 'effort rejected' } } },
      { dir: 'exit', code: 0 },
    ])
    const rModel = run(modelEffortFailFix, { model: 'bad-m', effort: 'low' })
    const init = await rModel.next('init')
    // Effective model reported, not requested bad-m.
    expect(init.model).toBe('gemini-4-neon-high')
    const notices = rModel.events.filter((e) => e.type === 'notice')
    expect(notices.map((n) => n.detail)).toEqual([
      expect.stringContaining('Unknown model ID: bad-m'),
      expect.stringContaining('effort rejected'),
    ])
    await rModel.session.close()
  })

  // Windows cannot close a live child's stdout pipe from inside the child (end/destroy/closeSync(1) leave it open), so this runs on POSIX only.
  it.skipIf(process.platform === 'win32')('stdout closing while process lives closes process and ends queued turns', { timeout: T }, async () => {
    const dir = tmp()
    const hungScript = join(dir, 'close-stdout.mjs')
    writeFileSync(
      hungScript,
      `
import { createInterface } from 'node:readline'
import fs from 'node:fs'
const rl = createInterface({ input: process.stdin })
const keepAlive = setInterval(() => {}, 10_000)
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
  } else if (m.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: '${SID}' } }) + '\\n')
  } else if (m.method === 'session/prompt') {
    fs.closeSync(1)
  }
})
`,
    )
    const adapter = createAgyAdapter(
      { command: process.execPath, prefixArgs: [hungScript] },
      { log: () => {}, killDelayMs: 50, killFallbackMs: 200 },
    )
    const events: AdapterEvent[] = []
    let onInit!: () => void
    const initDone = new Promise<void>((r) => { onInit = r })
    let onExit!: (e: Extract<AdapterEvent, { type: 'exit' }>) => void
    const exitDone = new Promise<Extract<AdapterEvent, { type: 'exit' }>>((r) => { onExit = r })
    const session = adapter.start({ cwd: dir, model: null, effort: null, permissionMode: 'ask', sessionId: null, resume: false }, (e) => {
      events.push(e)
      if (e.type === 'init') onInit()
      if (e.type === 'exit') onExit(e)
    })
    sessions.push(session)
    await initDone
    expect(session.send('running')).toBe(true)
    expect(session.send('queued')).toBe(true)
    await exitDone
    // The running prompt gets interrupted:false first, then the queued prompt gets interrupted:true.
    expect(events.filter((e) => e.type === 'turn.end')).toEqual([
      { type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null },
      { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
    ])
    expect(events.filter((e) => e.type === 'exit')).toHaveLength(1)
  })

  it('permission arriving after interrupt is answered cancelled without emitting approval.request', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'perm-after-cancel.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } } } } },
      { dir: 'in', msg: { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SID } } },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          id: 'late-perm',
          method: 'session/request_permission',
          params: {
            sessionId: SID,
            toolCall: { toolCallId: 'call_late', kind: 'execute', title: 'late', rawInput: {} },
            options: [{ optionId: 'allow', kind: 'allow_once' }],
          },
        },
      },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 'late-perm', result: { outcome: { outcome: 'cancelled' } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    r.session.send('go')
    await r.next('delta')
    await r.session.interrupt()
    expect(r.events.some((e) => e.type === 'approval.request')).toBe(false)
    await r.session.close()
    expect(r.report().stdin.find((m) => m.id === 'late-perm' && 'result' in m)).toEqual({
      jsonrpc: '2.0',
      id: 'late-perm',
      result: { outcome: { outcome: 'cancelled' } },
    })
  })

  it('double interrupt and synchronous interrupt from approval.request write cancelled replies before session/cancel', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'sync-cancel.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          id: 'sync-p1',
          method: 'session/request_permission',
          params: {
            sessionId: SID,
            toolCall: { toolCallId: 'call_1', kind: 'execute', title: 'cmd', rawInput: {} },
            options: [{ optionId: 'allow', kind: 'allow_once' }],
          },
        },
      },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 'sync-p1', result: { outcome: { outcome: 'cancelled' } } } },
      { dir: 'in', msg: { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SID } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } } },
      { dir: 'exit', code: 0 },
    ])
    const reportPath = join(dir, 'report.ndjson')
    const wrapperPath = join(dir, 'wrapper.mjs')
    writeFileSync(wrapperPath, WRAPPER_SRC)
    const adapter = createAgyAdapter(
      { command: process.execPath, prefixArgs: [wrapperPath, reportPath, fake, '--fixture', fix] },
      { log: () => {} },
    )
    const events: AdapterEvent[] = []
    let initResolve!: () => void
    const initDone = new Promise<void>((r) => { initResolve = r })
    let interrupts: Promise<void>[] = []
    let session!: ProviderSession
    session = adapter.start({ cwd: dir, model: null, effort: null, permissionMode: 'ask', sessionId: null, resume: false }, (e) => {
      events.push(e)
      if (e.type === 'init') initResolve()
      if (e.type === 'approval.request') {
        // Trigger TWO interrupts synchronously inside approval.request callback!
        interrupts = [session.interrupt(), session.interrupt()]
      }
    })
    sessions.push(session)
    await initDone
    session.send('run')
    await new Promise<void>((res) => {
      const t = setInterval(() => {
        if (interrupts.length > 0) { clearInterval(t); res() }
      }, 10)
    })
    await Promise.all(interrupts)
    await session.close()
    const stdin = readFileSync(reportPath, 'utf8').split('\n').filter(Boolean).slice(1).map((l) => JSON.parse(JSON.parse(l).stdin))
    const permIdx = stdin.findIndex((m) => m.id === 'sync-p1' && 'result' in m)
    const cancels = stdin.filter((m) => m.method === 'session/cancel')
    const cancelIdx = stdin.findIndex((m) => m.method === 'session/cancel')
    expect(permIdx).toBeGreaterThan(-1)
    expect(cancelIdx).toBeGreaterThan(permIdx)
    expect(cancels).toHaveLength(1)
  })

  it('output and prompt response arriving before stdout close are processed even after process exit', { timeout: T }, async () => {
    const dir = tmp()
    const burstScript = join(dir, 'burst-exit.mjs')
    writeFileSync(
      burstScript,
      `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
  } else if (m.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: '${SID}' } }) + '\\n')
  } else if (m.method === 'session/prompt') {
    const burst =
      JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: '${SID}', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final answer' } } } }) + '\\n' +
      JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }) + '\\n' +
      JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: '${SID}', update: { sessionUpdate: 'usage_update', used: 99, size: 1000 } } }) + '\\n'
    process.stdout.write(burst, () => process.exit(0))
  }
})
`,
    )
    const adapter = createAgyAdapter({ command: process.execPath, prefixArgs: [burstScript] }, { log: () => {} })
    const events: AdapterEvent[] = []
    let onInit!: () => void
    const initDone = new Promise<void>((r) => { onInit = r })
    let onExit!: () => void
    const exitDone = new Promise<void>((r) => { onExit = r })
    const session = adapter.start({ cwd: dir, model: null, effort: null, permissionMode: 'ask', sessionId: null, resume: false }, (e) => {
      events.push(e)
      if (e.type === 'init') onInit()
      if (e.type === 'exit') onExit()
    })
    sessions.push(session)
    await initDone
    session.send('say hi')
    await exitDone
    expect(events.find((e) => e.type === 'assistant')).toEqual({ type: 'assistant', text: 'final answer' })
    expect(events.find((e) => e.type === 'turn.end')).toMatchObject({ ok: true, interrupted: false })
    expect(events.find((e) => e.type === 'usage')).toEqual({ type: 'usage', totalTokens: 99, contextWindow: 1000 })
  })

  it('respond returns false once closing and startup responses during shutdown emit neither init nor usage', { timeout: T }, async () => {
    const dir = tmp()
    const permFix = writeSyntheticFixture(dir, 'respond-closing.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          id: 'p-close',
          method: 'session/request_permission',
          params: {
            sessionId: SID,
            toolCall: { toolCallId: 'c1', kind: 'execute', title: 'cmd', rawInput: {} },
            options: [{ optionId: 'allow', kind: 'allow_once' }],
          },
        },
      },
    ])
    const r = run(permFix, {}, [], { rawFake: true })
    await r.next('init')
    r.session.send('run')
    const req = await r.next('approval.request')
    const closing = r.session.close()
    // respond() must return false immediately once closing.
    expect(r.session.respond(req.ask.id, { decision: 'allow' })).toBe(false)
    await closing

    const lateStartScript = join(dir, 'late-startup.mjs')
    writeFileSync(
      lateStartScript,
      `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
let initId = null
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') initId = m.id
})
process.stdin.on('end', () => {
  if (initId !== null) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: initId, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: '${SID}', update: { sessionUpdate: 'usage_update', used: 1, size: 10 } } }) + '\\n')
  }
  process.exit(0)
})
`,
    )
    const adapter = createAgyAdapter({ command: process.execPath, prefixArgs: [lateStartScript] }, { log: () => {} })
    const events: AdapterEvent[] = []
    const s = adapter.start({ cwd: dir, model: null, effort: null, permissionMode: 'ask', sessionId: null, resume: false }, (e) => events.push(e))
    sessions.push(s)
    await s.close()
    expect(events.some((e) => e.type === 'init')).toBe(false)
    expect(events.some((e) => e.type === 'usage')).toBe(false)
  })

  it('deny falls back to reject_always when reject_once is absent', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'reject-fallback.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          id: 'p-fb',
          method: 'session/request_permission',
          params: {
            sessionId: SID,
            toolCall: { toolCallId: 'c1', kind: 'execute', title: 'cmd', rawInput: {} },
            options: [
              { optionId: 'always', kind: 'allow_always' },
              { optionId: 'never', kind: 'reject_always' },
            ],
          },
        },
      },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 'p-fb', result: { outcome: { outcome: 'selected', optionId: 'never' } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    r.session.send('run')
    const req = await r.next('approval.request')
    expect(r.session.respond(req.ask.id, { decision: 'deny' })).toBe(true)
    await r.next('turn.end')
    await r.session.close()
    expect(r.report().stdin.find((m) => m.id === 'p-fb' && 'result' in m)).toEqual({
      jsonrpc: '2.0',
      id: 'p-fb',
      result: { outcome: { outcome: 'selected', optionId: 'never' } },
    })
  })

  it('config_option_update updates effort list and rejects unsupported setEffort', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'effort-shrink.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/set_model', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: {} } },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: SID,
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: [
                {
                  id: 'thought_level',
                  category: 'thought_level',
                  type: 'select',
                  currentValue: 'low',
                  options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
                },
              ],
            },
          },
        },
      },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    await r.session.setModel('gemini-3.8-flash-low')
    const updatedInit = await r.next('init', (e) => e.efforts?.length === 3)
    expect(updatedInit.efforts).toEqual(['low', 'medium', 'high'])
    await expect(r.session.setEffort!('xhigh')).rejects.toThrow(/unsupported effort/)
    await r.session.close()
  })

  it('malformed resume result or mismatched sessionId emits resumeFailed without adopting id', { timeout: T }, async () => {
    const dir = tmp()
    const mismatchFix = writeSyntheticFixture(dir, 'resume-mismatch.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/resume', params: {} } },
      newSessionOut('00000000-0000-4000-8000-000000000099'),
      { dir: 'exit', code: 0 },
    ])
    const r1 = run(mismatchFix, { resume: true, sessionId: SID })
    const n1 = await r1.next('notice')
    expect(n1.code).toBe('resumeFailed')
    expect(r1.events.some((e) => e.type === 'init')).toBe(false)
    await r1.exited

    const malformedFix = writeSyntheticFixture(dir, 'resume-malformed.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/resume', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 2, result: 'not-an-object' } },
      { dir: 'exit', code: 0 },
    ])
    const r2 = run(malformedFix, { resume: true, sessionId: SID })
    const n2 = await r2.next('notice')
    expect(n2.code).toBe('resumeFailed')
    expect(r2.events.some((e) => e.type === 'init')).toBe(false)
    await r2.exited
  })

  it('malformed prompt response emits ok:false and prompt RPC error after cancel emits interrupted:true', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'prompt-bad-and-err.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: {} } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 4, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } } } } },
      { dir: 'in', msg: { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SID } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 4, error: { code: -32800, message: 'Request cancelled' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    r.session.send('bad-res')
    const end1 = await r.next('turn.end')
    expect(end1).toMatchObject({ ok: false, interrupted: false })

    r.session.send('err-cancel')
    await r.next('delta')
    await expect(r.session.interrupt()).resolves.toBeUndefined()
    const ends = r.events.filter((e) => e.type === 'turn.end')
    expect(ends).toHaveLength(2)
    expect(ends[1]).toMatchObject({ ok: false, interrupted: true })
    await r.session.close()
  })

  it('non-1 protocolVersion emits versionMismatch notice and exits without init', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'bad-proto.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 1, result: { protocolVersion: 2, agentCapabilities: {} } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    const notice = await r.next('notice')
    expect(notice.code).toBe('versionMismatch')
    expect(notice.detail).toContain('2')
    expect(r.events.some((e) => e.type === 'init')).toBe(false)
    await r.exited
  })

  it('in-progress tool_call_update content preserved for empty final result and trailing chunks flushed before next prompt', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'tool-progress-and-trailing.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'tool_call', toolCallId: 'c1', kind: 'execute', title: 'run', rawInput: {} } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'streamed output' } }] } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
      // Trailing chunk after prompt 1 response before prompt 2 starts.
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'trailing' } } } } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 4, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'second' } } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    r.session.send('p1')
    await r.next('turn.end')
    expect(r.events.find((e) => e.type === 'tool.result')).toEqual({
      type: 'tool.result',
      toolUseId: 'c1',
      ok: true,
      text: 'streamed output',
    })
    await r.next('delta', (e) => e.text === 'trailing')
    r.session.send('p2')
    await r.next('turn.end', () => r.events.filter((e) => e.type === 'turn.end').length === 2)
    expect(r.events.filter((e) => e.type === 'assistant').map((e) => e.text)).toEqual(['trailing', 'second'])
    await r.session.close()
  })

  it('ask mode strips --dangerously-skip-permissions from fixed prefixArgs', { timeout: T }, async () => {
    const r = run('new-session.ndjson', { permissionMode: 'ask', model: 'gemini-3.8-flash-low' }, ['--dangerously-skip-permissions'])
    await r.next('init')
    await r.session.close()
    expect(r.report().head.argv).not.toContain('--dangerously-skip-permissions')
  })
})

describe('agy adapter: review round 2 regressions', () => {
  it('exit mid-prompt with queued prompt emits running (interrupted:false) then queued (interrupted:true) before exit', { timeout: T }, async () => {
    const r = run('new-session.ndjson', { model: 'gemini-3.8-flash-low' }, ['--exit-after', '6'], { rawFake: true })
    await r.next('init')
    expect(r.session.send('running')).toBe(true)
    expect(r.session.send('queued')).toBe(true)
    const ex = await r.exited
    expect(ex.code).toBe(3)
    expect(r.events.filter((e) => e.type === 'turn.end')).toEqual([
      { type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null },
      { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
    ])
    const lastTurnIdx = r.events.findLastIndex((e) => e.type === 'turn.end')
    const exitIdx = r.events.findIndex((e) => e.type === 'exit')
    expect(lastTurnIdx).toBeLessThan(exitIdx)
  })

  it('synchronous Stop during trailing assistant flush in send() does not write an undefined prompt', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'flush-stop.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'trailing' } } } } },
      { dir: 'exit', code: 0 },
    ])
    const reportPath = join(dir, 'report.ndjson')
    const wrapperPath = join(dir, 'wrapper.mjs')
    writeFileSync(wrapperPath, WRAPPER_SRC)
    const adapter = createAgyAdapter(
      { command: process.execPath, prefixArgs: [wrapperPath, reportPath, fake, '--fixture', fix] },
      { log: () => {} },
    )
    const events: AdapterEvent[] = []
    let onInit!: () => void
    const initDone = new Promise<void>((r) => { onInit = r })
    let onTrailing!: () => void
    const trailingDone = new Promise<void>((r) => { onTrailing = r })
    let session!: ProviderSession
    session = adapter.start({ cwd: dir, model: null, effort: null, permissionMode: 'ask', sessionId: null, resume: false }, (e) => {
      events.push(e)
      if (e.type === 'init') onInit()
      if (e.type === 'delta' && e.text === 'trailing') onTrailing()
      if (e.type === 'assistant' && e.text === 'trailing') {
        void session.interrupt()
      }
    })
    sessions.push(session)
    await initDone
    session.send('p1')
    await trailingDone
    session.send('p2-discarded-by-sync-stop')
    await session.close()
    const ends = events.filter((e) => e.type === 'turn.end')
    expect(ends).toHaveLength(2)
    expect(ends[0]).toMatchObject({ ok: true, interrupted: false })
    expect(ends[1]).toEqual({ type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null })
    const stdin = readFileSync(reportPath, 'utf8').split('\n').filter(Boolean).slice(1).map((l) => JSON.parse(JSON.parse(l).stdin))
    const prompts = stdin.filter((m) => m.method === 'session/prompt')
    expect(prompts.map((p) => p.params.prompt[0].text)).toEqual(['p1'])
  })

  it('long 250-char wire permission id stays within 256-char approval id limit and echoes raw wire id', { timeout: T }, async () => {
    const dir = tmp()
    const longWireId = 'p'.repeat(250)
    const fix = writeSyntheticFixture(dir, 'long-perm-id.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          id: longWireId,
          method: 'session/request_permission',
          params: {
            sessionId: SID,
            toolCall: { toolCallId: 'c1', kind: 'execute', title: 'cmd', rawInput: {} },
            options: [{ optionId: 'allow', kind: 'allow_once' }],
          },
        },
      },
      { dir: 'in', msg: { jsonrpc: '2.0', id: longWireId, result: { outcome: { outcome: 'selected', optionId: 'allow' } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    r.session.send('go')
    const req = await r.next('approval.request')
    expect(req.ask.id.length).toBeLessThanOrEqual(256)
    expect(r.session.respond(req.ask.id, { decision: 'allow' })).toBe(true)
    await r.next('turn.end')
    await r.session.close()
    expect(r.report().stdin.find((m) => m.id === longWireId && 'result' in m)).toEqual({
      jsonrpc: '2.0',
      id: longWireId,
      result: { outcome: { outcome: 'selected', optionId: 'allow' } },
    })
  })

  it('setModel resets effort filter to KNOWN_EFFORTS and empty configOptions clears efforts', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'model-resets-efforts.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/set_model', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: {} } },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: SID,
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: [
                { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
              ],
            },
          },
        },
      },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 4, method: 'session/set_model', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 4, result: {} } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 5, method: 'session/set_config_option', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 5, result: {} } },
      {
        dir: 'out',
        msg: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: SID,
            update: { sessionUpdate: 'config_option_update', configOptions: [] },
          },
        },
      },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    await r.session.setModel('gemini-3.8-flash-low')
    await r.next('init', (e) => e.efforts?.length === 3)
    await expect(r.session.setEffort!('xhigh')).rejects.toThrow(/unsupported effort/)

    // Switching to another model resets efforts to KNOWN_EFFORTS.agy until a new config update arrives.
    await r.session.setModel('gemini-4-neon-high')
    await expect(r.session.setEffort!('xhigh')).resolves.toBeUndefined()

    // Empty configOptions snapshot clears efforts to [].
    const cleared = await r.next('init', (e) => e.efforts?.length === 0)
    expect(cleared.efforts).toEqual([])
    await expect(r.session.setEffort!('low')).rejects.toThrow(/unsupported effort/)
    await r.session.close()
  })

  it('standalone stdin close while process lives closes process and ends turns', { timeout: T }, async () => {
    const dir = tmp()
    const silentScript = join(dir, 'silent.mjs')
    writeFileSync(
      silentScript,
      `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const keepAlive = setInterval(() => {}, 10_000)
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
  } else if (m.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: '${SID}' } }) + '\\n')
  }
})
`,
    )
    let captured: ChildProcess | undefined
    const origOn = ChildProcess.prototype.on
    const spy = vi.spyOn(ChildProcess.prototype, 'on').mockImplementation((function (
      this: ChildProcess,
      event: string | symbol,
      listener: (...args: any[]) => void,
    ) {
      captured ??= this
      return origOn.call(this, event, listener)
    }) as ChildProcess['on'])
    const adapter = createAgyAdapter(
      { command: process.execPath, prefixArgs: [silentScript] },
      { log: () => {}, killDelayMs: 50, killFallbackMs: 200 },
    )
    const events: AdapterEvent[] = []
    let onInit!: () => void
    const initDone = new Promise<void>((r) => { onInit = r })
    let onExit!: () => void
    const exitDone = new Promise<void>((r) => { onExit = r })
    let session!: ProviderSession
    try {
      session = adapter.start({ cwd: dir, model: null, effort: null, permissionMode: 'ask', sessionId: null, resume: false }, (e) => {
        events.push(e)
        if (e.type === 'init') onInit()
        if (e.type === 'exit') onExit()
      })
    } finally {
      spy.mockRestore()
    }
    sessions.push(session)
    await initDone
    expect(session.send('running')).toBe(true)
    expect(session.send('queued')).toBe(true)
    captured!.stdin!.emit('close')
    await exitDone
    expect(events.filter((e) => e.type === 'turn.end')).toEqual([
      { type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null },
      { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
    ])
    expect(events.filter((e) => e.type === 'exit')).toHaveLength(1)
  })

  it('non-cancellation RPC error after Stop emits interrupted:false and rejects interrupt()', { timeout: T }, async () => {
    const dir = tmp()
    const fix = writeSyntheticFixture(dir, 'err-not-cancel.ndjson', [
      { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      initOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} } },
      newSessionOut(),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } } },
      { dir: 'in', msg: { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SID } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, error: { code: -32603, message: 'Upstream 500' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix)
    await r.next('init')
    r.session.send('go')
    await r.next('delta')
    await expect(r.session.interrupt()).rejects.toThrow(/Upstream 500/)
    expect(r.events.filter((e) => e.type === 'turn.end')).toEqual([
      expect.objectContaining({ type: 'turn.end', ok: false, interrupted: false }),
    ])
    await r.session.close()
  })
})

it.each([
  { decision: 'allow', options: ['allow_always'], outcome: { outcome: 'cancelled' } },
  { decision: 'allow', options: ['reject_once'], outcome: { outcome: 'cancelled' } },
  { decision: 'deny', options: ['allow_once'], outcome: { outcome: 'cancelled' } },
  { decision: 'deny', options: ['reject_always', 'reject_once'], outcome: { outcome: 'selected', optionId: 'option-1' } },
] as const)('agy $decision resolves permission RPC with options $options', { timeout: T }, async ({ decision, options, outcome }) => {
  const fix = writeSyntheticFixture(tmp(), 'permission-options.ndjson', [
    { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize' } },
    initOut(),
    { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/new' } },
    newSessionOut(),
    { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt' } },
    { dir: 'out', msg: {
      jsonrpc: '2.0', id: 'permission', method: 'session/request_permission', params: {
        sessionId: SID, toolCall: { toolCallId: 'command', kind: 'execute', title: 'echo example' },
        options: options.map((kind, i) => ({ optionId: 'option-' + i, kind })),
      },
    } },
    { dir: 'in', msg: { jsonrpc: '2.0', id: 'permission', result: { outcome } } },
    { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
    { dir: 'exit', code: 0 },
  ])
  const r = run(fix)
  await r.next('init')
  expect(r.session.send('run')).toBe(true)
  const { ask } = await r.next('approval.request')
  expect(r.session.respond(ask.id, { decision })).toBe(true)
  expect(r.session.respond(ask.id, { decision })).toBe(false)
  expect(await r.next('turn.end')).toMatchObject({ ok: true })
  await r.session.close()
  expect(r.report().stdin.find(m => m.id === 'permission' && 'result' in m)).toMatchObject({ result: { outcome } })
  if (options[0] === 'allow_always') {
    expect(r.events).toContainEqual(expect.objectContaining({
      type: 'notice', detail: expect.stringContaining('permanent permission'),
    }))
  }
})

it('agy exit mid-prompt accounts for one accepted prompt without a queue', { timeout: T }, async () => {
  const r = run('new-session.ndjson', { model: 'gemini-3.8-flash-low' }, ['--exit-after', '6'], { rawFake: true })
  await r.next('init')
  expect(r.session.send('running')).toBe(true)
  await r.exited
  expect(r.events.filter(e => e.type === 'turn.end' || e.type === 'exit')).toEqual([
    { type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null },
    expect.objectContaining({ type: 'exit', code: 3 }),
  ])
})

it('agy startup failure accounts for the first accepted prompt before queued prompts', { timeout: T }, async () => {
  const fix = writeSyntheticFixture(tmp(), 'startup-failure.ndjson', [
    { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize' } },
    { dir: 'out', msg: { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'startup rejected' } } },
    { dir: 'exit', code: 0 },
  ])
  const r = run(fix)
  for (const text of ['first', 'second', 'third']) expect(r.session.send(text)).toBe(true)
  await r.exited
  expect(r.events.filter(e => e.type === 'turn.end')).toEqual([
    { type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null },
    { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
    { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
  ])
})

it('agy completed diff records all paths', { timeout: T }, async () => {
  const update = (data: object) => ({
    dir: 'out',
    msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: data } },
  })
  const content = [
    { type: 'diff', path: 'a.ts', oldText: '', newText: 'a' },
    { type: 'content', content: { type: 'text', text: 'not-an-edit.ts' } },
    { type: 'diff', path: 'b.ts', oldText: '', newText: 'b' },
  ]
  const fixture = writeSyntheticFixture(tmp(), 'completed-diff-paths.ndjson', [
    { dir: 'in', msg: { id: 1, method: 'initialize' } }, initOut(),
    { dir: 'in', msg: { id: 2, method: 'session/new' } }, newSessionOut(),
    { dir: 'in', msg: { id: 3, method: 'session/prompt' } },
    update({ sessionUpdate: 'tool_call', toolCallId: 'a', kind: 'edit', args: { Path: 'args.ts' } }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed', content }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'failed', status: 'failed', content }),
    { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
    { dir: 'exit', code: 0 },
  ])
  const r = run(fixture)
  await r.next('init')
  expect(r.session.send('edit the files')).toBe(true)
  await r.next('turn.end')
  const [result, failed] = r.events.filter(e => e.type === 'tool.result')
  expect(result.editedFiles).toEqual(['a.ts', 'b.ts'])
  expect(failed.editedFiles).toBeUndefined()
  await r.session.close()
})

it('agy retains diff paths from the call and progress updates until successful completion', { timeout: T }, async () => {
  const update = (data: object) => ({
    dir: 'out',
    msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: data } },
  })
  const diffs = (...paths: string[]) => paths.map(path => ({ type: 'diff', path, oldText: '', newText: '+' }))
  const fixture = writeSyntheticFixture(tmp(), 'progress-diff-paths.ndjson', [
    { dir: 'in', msg: { id: 1, method: 'initialize' } }, initOut(),
    { dir: 'in', msg: { id: 2, method: 'session/new' } }, newSessionOut(),
    { dir: 'in', msg: { id: 3, method: 'session/prompt' } },
    update({ sessionUpdate: 'tool_call', toolCallId: 'edit', kind: 'edit', content: diffs('call.ts') }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'in_progress', content: diffs('a.ts', 'b.ts') }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'in_progress', content: diffs('b.ts', 'c.ts') }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed' }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'failed', status: 'in_progress', content: diffs('failed.ts') }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'failed', status: 'failed' }),
    { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
    { dir: 'exit', code: 0 },
  ])
  const r = run(fixture)
  await r.next('init')
  expect(r.session.send('edit the files')).toBe(true)
  await r.next('turn.end')
  const [result, failed] = r.events.filter(e => e.type === 'tool.result')
  expect(result.editedFiles).toEqual(['call.ts', 'a.ts', 'b.ts', 'c.ts'])
  expect(failed.editedFiles).toBeUndefined()
  await r.session.close()
})

it.each(['session/resume', 'session/load'])('does not classify transport exit during %s as a resume rejection', { timeout: T }, async method => {
  const fix = writeSyntheticFixture(tmp(), 'transport.ndjson', [
    { dir: 'in', msg: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
    initOut(),
    { dir: 'in', msg: { jsonrpc: '2.0', id: 2, method: 'session/resume', params: {} } },
    ...(method === 'session/load' ? [
      { dir: 'out', msg: { jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'Retry using session/load' } } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/load', params: {} } },
    ] : []),
    { dir: 'out', msg: { jsonrpc: '2.0', method: 'fixture/transport-closing' } },
  ])
  const r = run(fix, { resume: true }, ['--exit-after', method === 'session/load' ? '3' : '2'])
  await r.exited
  expect(r.events.filter(e => e.type === 'notice' && e.code === 'resumeFailed')).toEqual([])
})

it.each([
  ['session/resume', -32603, 'Internal error'],
  ['session/load', -32000, 'Authentication required'],
  ['session/load', -32000, 'Invalid session token'],
] as const)(
  'does not classify a generic %s rejection as missing history', { timeout: T }, async (method, code, message) => {
    const fix = writeSyntheticFixture(tmp(), 'generic-resume-error.ndjson', [
      { dir: 'in', msg: { id: 1, method: 'initialize' } },
      initOut(method === 'session/resume' ? { sessionCapabilities: { resume: {} } } : undefined),
      { dir: 'in', msg: { id: 2, method: 'session/resume' } },
      ...(method === 'session/load' ? [
        { dir: 'out', msg: { jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'Retry using session/load' } } },
        { dir: 'in', msg: { id: 3, method: 'session/load' } },
      ] : []),
      { dir: 'out', msg: { jsonrpc: '2.0', id: method === 'session/load' ? 3 : 2, error: { code, message } } },
    ])
    const r = run(fix, { resume: true })
    await r.exited
    expect(r.logs.join('\n')).toContain(message)
    expect(r.events.filter(e => e.type === 'notice' && e.code === 'resumeFailed')).toEqual([])
  },
)

it.each(['resumeFailed', 'versionMismatch'] as const)('emits %s when exit is observed during stdout drain', { timeout: T }, async code => {
  const resume = code === 'resumeFailed'
  const reply = resume
    ? { jsonrpc: '2.0', id: 3, error: { code: -32002, message: `Session not found: ${SID}` } }
    : { jsonrpc: '2.0', id: 1, result: { protocolVersion: 99 } }
  const fix = writeSyntheticFixture(tmp(), 'reply-before-close.ndjson', [
    { dir: 'in', msg: { id: 1, method: 'initialize' } },
    ...(resume ? [
      initOut(),
      { dir: 'in', msg: { id: 2, method: 'session/resume' } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'Retry using session/load' } } },
      { dir: 'in', msg: { id: 3, method: 'session/load' } },
    ] : []),
    { dir: 'out', msg: reply },
    { dir: 'exit', code: 3 },
  ])
  const originalOn = ChildProcess.prototype.on
  const spy = vi.spyOn(ChildProcess.prototype, 'on').mockImplementation(function (this: ChildProcess, event, listener) {
    if (event === 'exit') {
      this.stdout?.prependListener('data', (chunk: Buffer) => {
        if (chunk.includes(resume ? 'Session not found' : '"protocolVersion":99')) this.emit('exit', 3, null)
      })
    }
    return originalOn.call(this, event, listener)
  })
  const r = (() => {
    try { return run(fix, { resume }, [], { rawFake: true }) }
    finally { spy.mockRestore() }
  })()
  await r.exited
  expect(r.events.map(e => e.type === 'notice' ? e.code : e.type)).toEqual([code, 'exit'])
})
