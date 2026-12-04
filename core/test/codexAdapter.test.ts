import { ChildProcess, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { APP_NAME } from '../../shared/appInfo'
import type { ChatItem } from '../../shared/types'
import { createCodexAdapter } from '../src/providers/codex/adapter'
import * as processTree from '../src/providers/processTree'
import type { AdapterEvent, ProviderAdapter, ProviderSession, StartOptions } from '../src/providers/types'
import { approvalDetail, approvalSummary, SessionManager } from '../src/sessions/manager'

vi.mock('node:child_process', async importOriginal => {
  const mod = await importOriginal<typeof import('node:child_process')>()
  return { ...mod, spawn: vi.fn(mod.spawn) }
})

const fake = join(__dirname, 'helpers', 'fakeJsonRpc.mjs')
const fixtures = join(__dirname, 'fixtures', 'codex-app-server')
const scope = { threadId: 'thread', turnId: 'turn' }
const sessions: ProviderSession[] = []
afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.close()))
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.mocked(spawn).mockClear()
})

type Event<K extends AdapterEvent['type']> = Extract<AdapterEvent, { type: K }>

function start(prefixArgs: string[], options: Partial<StartOptions> = {}, command = process.execPath) {
  const events: AdapterEvent[] = []
  const listeners = new Set<(event: AdapterEvent) => void>()
  const adapter = createCodexAdapter({ command, prefixArgs })
  const cwd = resolve('.')
  const session = adapter.start({
    cwd, model: null, effort: null, permissionMode: 'ask', sessionId: null, resume: false, ...options,
  }, event => {
    events.push(event)
    for (const listener of listeners) listener(event)
  })
  sessions.push(session)
  const child = vi.mocked(spawn).mock.results.at(-1)!.value as ChildProcessWithoutNullStreams
  const write = vi.spyOn(child.stdin, 'write')
  return {
    adapter, session, cwd, events, listeners,
    wire: () => write.mock.calls.map(([line]) => JSON.parse(String(line))),
    next<K extends AdapterEvent['type']>(type: K): Promise<Event<K>> {
      const existing = events.find(event => event.type === type)
      if (existing) return Promise.resolve(existing as Event<K>)
      return new Promise(resolve => {
        const listener = (event: AdapterEvent) => {
          if (event.type === type) {
            listeners.delete(listener)
            resolve(event as Event<K>)
          }
        }
        listeners.add(listener)
      })
    },
  }
}

const fixture = (name: string, ...args: string[]) =>
  start([fake, '--fixture', join(fixtures, name + '.ndjson'), ...args])

const recorded = (name: string) => readFileSync(join(fixtures, name + '.ndjson'), 'utf8').trim().split('\n')
  .map(line => JSON.parse(line))

// Drive races and wire shapes missing from the captured transcripts without sleeps.
function harness(options: Partial<StartOptions> = {}, closeOnEof = true) {
  // The synthetic child has no OS process group or taskkill target.
  vi.spyOn(processTree, 'trackProcessTree').mockImplementation(() => {})
  vi.spyOn(processTree, 'killProcessTree').mockImplementation((child, done) => done(null, child.kill('SIGKILL')))
  const child = Object.assign(new ChildProcess(), {
    pid: 12345,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  })
  if (closeOnEof) {
    child.stdin.once('finish', () => {
      child.stdout.end()
      child.stderr.end()
      child.emit('exit', 0, null)
      child.emit('close', 0, null)
    })
  }
  vi.mocked(spawn).mockReturnValueOnce(child)
  const run = start([], options)
  child.emit('spawn')
  const out = (...messages: object[]) => child.stdout.write(messages.map(msg => JSON.stringify(msg) + '\n').join(''))
  const notify = (method: string, params: object) => ({ method, params })
  const reply = (id: number, result: object) => ({ id, result })
  const began = notify('turn/started', { threadId: scope.threadId, turn: { id: scope.turnId } })
  const ended = (status = 'completed', id = scope.turnId, error?: { message: string }) =>
    notify('turn/completed', { threadId: scope.threadId, turn: { id, status, durationMs: 12, error } })
  const approval = (id: string | number = 0) =>
    ({ id, method: 'item/commandExecution/requestApproval', params: { ...scope, itemId: 'item', command: 'echo example', cwd: '.' } })
  async function handshake(userAgent = 'codex/0.172.0', data: object[] = []) {
    const initialize = run.wire().find(msg => msg.method === 'initialize')
    out(reply(initialize.id, { userAgent }))
    await setImmediate()
    const models = run.wire().find(msg => msg.method === 'model/list')
    out(reply(models.id, { data }))
    await setImmediate()
  }
  async function ready(data?: object[]) {
    await handshake(undefined, data)
    const thread = run.wire().find(msg => msg.method === (options.resume ? 'thread/resume' : 'thread/start'))
    out(reply(thread.id, { thread: { id: scope.threadId }, model: 'model' }))
    await run.next('init')
  }
  return { ...run, child, out, notify, reply, began, ended, approval, handshake, ready }
}

async function managedHarness() {
  const r = harness()
  const adapter: ProviderAdapter = {
    ...r.adapter,
    start(_opts, onEvent) {
      r.listeners.add(onEvent)
      return r.session
    },
  }
  const items: ChatItem[] = []
  const manager = new SessionManager({
    adapters: { claude: null, codex: adapter, agy: null },
    workspaces: {
      list: () => [], get: () => null, rename: () => null, archive: () => 'missing', touch() {},
      upsert: ({ path }, now) => ({ id: 'w1', path, name: 'Workspace', createdAt: now, lastUsedAt: now, archived: false }),
      attachSession: () => 'w1',
    },
    workspaceChanged() {},
    repo: {
      insert() {}, remove() {}, update() {}, open: () => [],
      get: () => null, history: () => [], reopen: () => false,
      appendItem: (_, item) => { items.push(item) },
      lastSeq: () => items.length - 1,
      page: () => ({ items, hasMore: false }),
    },
    publish() {}, chat() {}, delta() {},
  })
  const created = await manager.create({ provider: 'codex', cwd: r.cwd, model: null, effort: null, permissionMode: 'ask' })
  if (!created.ok) throw new Error('Failed to create a Codex session')
  await r.ready()
  return { ...r, manager, items, id: created.sessionId }
}

const dashboardMcp = { name: 'agent_dashboard_0123456789abcdef01234567',
  url: 'http://127.0.0.1:1234/mcp/synthetic', bearerToken: 'synthetic-dashboard-test-value-0001' }
const dashboardRequest = () => recorded('session-mcp')[0].msg

it('injects only on verified parent paths', async () => {
  for (const resume of [false, true]) {
    const r = harness({ resume, sessionId: resume ? scope.threadId : null, mcp: dashboardMcp })
    await r.ready()
    const [, argv, opts] = vi.mocked(spawn).mock.lastCall!
    expect(argv?.slice(0, 3)).toEqual(['app-server', '-c', `mcp_servers.${dashboardMcp.name}.url="${dashboardMcp.url}"`])
    const bearerOverride = argv?.find(arg => arg.startsWith(`mcp_servers.${dashboardMcp.name}.bearer_token_env_var=`))
    expect(bearerOverride).toBeDefined()
    const envName = JSON.parse(bearerOverride!.split('=')[1])
    expect(envName).toBe('AD_CODEX_DASHBOARD_MCP_TOKEN')
    expect(argv).toContain(`shell_environment_policy.exclude=["${envName}"]`)
    expect((opts as { env: NodeJS.ProcessEnv }).env[envName]).toBe(dashboardMcp.bearerToken)
    expect(argv?.join(' ')).not.toContain(dashboardMcp.bearerToken)
    expect(process.env[envName]).toBeUndefined()
    r.session.send('first')
    r.out(r.began)
    r.out(...recorded('session-mcp').map(row => row.msg))
    const foreign = await r.next('approval.request')
    expect(foreign.ask.tool).toContain('foreign')
    expect(r.session.respond(foreign.ask.id, { decision: 'deny' })).toBe(true)
    await vi.waitFor(() => expect(r.wire()).toEqual(expect.arrayContaining([
      { id: 'dashboard', result: { action: 'accept', content: {}, _meta: null } },
      { id: 'foreign', result: { action: 'decline', content: null, _meta: null } },
    ])))
    r.child.stderr.write('Bearer synthetic-')
    r.child.stderr.write('dashboard-test-value-0001')
    await r.session.close()
    expect((await r.next('exit')).stderrTail).not.toContain(dashboardMcp.bearerToken)
  }
  const child = harness()
  await child.ready()
  expect(vi.mocked(spawn).mock.lastCall?.[1]).toEqual(['app-server'])
  child.session.send('first')
  child.out(child.began, recorded('session-mcp')[0].msg)
  const approval = await child.next('approval.request')
  expect(approval.ask.tool).toContain('agent_dashboard')
  expect(child.session.respond(approval.ask.id, { decision: 'deny' })).toBe(true)
  await vi.waitFor(() => expect(child.wire()).toContainEqual({
    id: 'dashboard', result: { action: 'decline', content: null, _meta: null },
  }))
})

it('routes forms, URL requests, unknown metadata and unlisted tools through Codex approval', async () => {
  const r = harness({ mcp: dashboardMcp })
  await r.ready()
  r.session.send('first')
  const sample = dashboardRequest()
  const url = 'https://example.invalid/approval'
  const requests = [
    { _meta: { tool_name: 'list_roles' } },
    { _meta: { codex_approval_kind: 'tool', tool_name: 'arbitrary_tool' } },
    { _meta: 'unexpected' },
    { mode: 'url', url },
    { mode: 'openai/form' },
    { turnId: null },
  ]
  r.out(r.began, ...requests.map((params, id) => ({ ...sample, id: 'manual-' + id, params: { ...sample.params, ...params } })))
  const asks = () => r.events.filter(e => e.type === 'approval.request')
  await vi.waitFor(() => expect(asks()).toHaveLength(requests.length))
  expect(asks()[3].ask.input).toMatchObject({ url })
  for (const { ask } of asks()) expect(r.session.respond(ask.id, { decision: 'deny' })).toBe(true)
  await vi.waitFor(() => expect(r.wire().filter(msg => String(msg.id).startsWith('manual-')))
    .toEqual(requests.map((_, id) => ({ id: 'manual-' + id, result: { action: 'decline', content: null, _meta: null } }))))
})

it('does not auto-approve dashboard requests when idle, stopping or awaiting completion', async () => {
  const r = harness({ mcp: dashboardMcp })
  await r.ready()
  const sample = dashboardRequest()
  r.out({ ...sample, id: 'idle', params: { ...sample.params, turnId: null } })
  await vi.waitFor(() => expect(r.wire()).toContainEqual({ id: 'idle', result: { action: 'decline', content: null, _meta: null } }))
  r.session.send('first')
  r.out(r.began)
  const stopping = r.session.interrupt()
  await vi.waitFor(() => expect(r.wire().some(msg => msg.method === 'turn/interrupt')).toBe(true))
  const interrupt = r.wire().find(msg => msg.method === 'turn/interrupt')
  r.out({ ...sample, id: 'stopping' })
  await vi.waitFor(() => expect(r.wire()).toContainEqual({ id: 'stopping', result: { action: 'cancel', content: null, _meta: null } }))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    r.out(r.reply(interrupt.id, {}))
    await vi.advanceTimersByTimeAsync(10_000)
    await stopping
    r.out({ ...sample, id: 'stopped', params: { ...sample.params, turnId: null } })
    await setImmediate()
    expect(r.wire()).toContainEqual({ id: 'stopped', result: { action: 'cancel', content: null, _meta: null } })
    r.out(r.ended('interrupted'))
  } finally {
    vi.useRealTimers()
  }
  expect(r.events.filter(e => e.type === 'approval.request')).toHaveLength(0)
})

it('retries the resumed prompt prefix after a rejected first turn and redacts notice details', async () => {
  const r = harness({ resume: true, sessionId: scope.threadId, mcp: dashboardMcp, sessionInstructions: 'Test instructions.' })
  await r.ready()
  r.session.send('first')
  const first = r.wire().find(msg => msg.method === 'turn/start')
  expect(first.params.input[0].text).toContain('Test instructions.')
  const url = dashboardMcp.url.replaceAll('/', '\\/')
  r.out({ id: first.id, error: { code: -32602, message: `rejected ${url} Bearer ${dashboardMcp.bearerToken}` } })
  expect((await r.next('notice')).detail).toBe('rejected [redacted] Bearer [redacted]')
  await r.next('turn.end')
  r.session.send('second')
  expect(r.wire().filter(msg => msg.method === 'turn/start').at(-1).params.input[0].text)
    .toMatch(/Test instructions\.[\s\S]+second$/)
})

it('bootstrap instructions ride the first normal prompt without a second turn', async () => {
  for (const resume of [false, true]) {
    const r = harness({ resume, sessionId: resume ? scope.threadId : null, sessionInstructions: 'Test session instructions.' })
    await r.ready()
    const thread = r.wire().find(msg => msg.method === (resume ? 'thread/resume' : 'thread/start'))
    expect(thread.params.developerInstructions).toBe(resume ? undefined : 'Test session instructions.')
    for (const [index, text] of ['capture', 'first', 'second'].entries()) {
      r.session.send(text, text === 'capture' ? { handoff: true } : undefined)
      await vi.waitFor(() => expect(r.wire().filter(msg => msg.method === 'turn/start')).toHaveLength(index + 1))
      const wire = r.wire().filter(msg => msg.method === 'turn/start').at(-1)
      expect(wire.params.input[0].text).toEqual(resume && text === 'first'
        ? expect.stringMatching(/Test session instructions\.[\s\S]+first$/) : text)
      const id = 'turn-' + index
      r.out(r.reply(wire.id, { turn: { id } }), r.ended('completed', id))
      await vi.waitFor(() => expect(r.events.filter(event => event.type === 'turn.end')).toHaveLength(index + 1))
    }
  }
})

it('starts app-server with prefix args, session cwd, cleaned env and a negotiated handshake', async () => {
  for (const name of ['ELECTRON_RUN_AS_NODE', 'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'codex_sandbox_alias']) {
    vi.stubEnv(name, 'remove-me')
  }
  vi.stubEnv('AD_CODEX_TEST_ENV', 'keep-me')
  const r = fixture('new-thread')
  await r.next('init')
  const [command, argv, options] = vi.mocked(spawn).mock.lastCall!
  expect(command).toBe(process.execPath)
  expect(argv).toEqual([fake, '--fixture', join(fixtures, 'new-thread.ndjson'), 'app-server'])
  expect(options).toMatchObject({ cwd: r.cwd, shell: false })
  const env = (options as { env: NodeJS.ProcessEnv }).env
  expect(Object.keys(env).filter(key => /^(ELECTRON_RUN_AS_NODE$|CODEX_THREAD_ID$|CODEX_SANDBOX)/i.test(key))).toEqual([])
  expect(env.AD_CODEX_TEST_ENV).toBe('keep-me')
  expect(r.wire()).toEqual([
    { id: 1, method: 'initialize', params: { clientInfo: { name: APP_NAME, version: expect.any(String), title: null }, capabilities: { experimentalApi: false, requestAttestation: false } } },
    { method: 'initialized' },
    { id: 2, method: 'model/list', params: {} },
    { id: 3, method: 'thread/start', params: { cwd: r.cwd, model: null, approvalPolicy: 'on-request', sandbox: 'workspace-write' } },
  ])
})

it('emits the native thread id, models and the union of model efforts', async () => {
  const r = fixture('new-thread')
  expect(r.adapter.efforts).toEqual(['low', 'medium', 'high', 'xhigh'])
  expect(r.adapter.capabilities).toEqual({
    permissionModes: ['ask', 'bypass'], liveModel: true, liveEffort: true,
    livePermissionMode: true, allowSession: true, chooseSessionId: false,
  })
  const source = recorded('new-thread')
  const models = source.find(row => row.dir === 'out' && row.msg?.id === 2).msg.result.data
  const thread = source.find(row => row.dir === 'out' && row.msg?.id === 3).msg.result
  const efforts = [...new Set(models.flatMap((m: { supportedReasoningEfforts: { reasoningEffort: string }[] }) =>
    m.supportedReasoningEfforts.map(e => e.reasoningEffort)))]
  expect(await r.next('init')).toEqual({
    type: 'init', nativeId: thread.thread.id, model: thread.model,
    models: models.map((m: { model: string; displayName: string; supportedReasoningEfforts: { reasoningEffort: string }[]; isDefault: boolean }) => ({
      value: m.model, label: m.displayName, efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort), isDefault: m.isDefault,
    })),
    efforts,
  })
  expect(r.adapter.efforts).toEqual(efforts)
})

it('streams text, usage and one completed turn', async () => {
  const r = fixture('new-thread')
  expect(r.session.send('hello')).toBe(true)
  expect(await r.next('turn.end')).toMatchObject({ ok: true, interrupted: false, costUsd: null })
  const rows = recorded('new-thread').filter(row => row.dir === 'out')
  expect(r.events.filter(e => e.type === 'delta').map(e => e.text))
    .toEqual(rows.filter(row => row.msg.method === 'item/agentMessage/delta').map(row => row.msg.params.delta))
  expect(await r.next('assistant')).toEqual({ type: 'assistant', text: r.events.filter(e => e.type === 'delta').map(e => e.text).join('') })
  const { tokenUsage } = rows.find(row => row.msg.method === 'thread/tokenUsage/updated').msg.params
  expect(await r.next('usage')).toEqual({ type: 'usage', totalTokens: tokenUsage.total.totalTokens, contextWindow: tokenUsage.modelContextWindow })
})

it('scopes an ask-safe policy and turn boundary to hand-off capture in bypass mode', async () => {
  const r = harness({ permissionMode: 'bypass' })
  await r.ready()
  expect(r.session.send('capture summary', { handoff: true })).toBe(true)
  expect(r.wire().at(-1)).toMatchObject({ method: 'turn/start', params: {
    approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false },
  } })
  expect(r.events.some(event => event.type === 'turn.start')).toBe(false)
  r.out(r.reply(4, { turn: { id: scope.turnId } }), r.began, r.ended())
  expect(await r.next('turn.end')).toMatchObject({ ok: true, handoff: true })
  expect(r.events.map(event => event.type)).toEqual(['init', 'turn.start', 'turn.end'])
  expect(r.session.send('ordinary prompt')).toBe(true)
  expect(r.wire().at(-1)).toMatchObject({ method: 'turn/start', params: {
    approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' },
  } })
})

it('ignores stale Codex events from the preceding turn during live capture', async () => {
  const r = harness()
  await r.ready()
  r.session.send('previous prompt')
  r.out(r.reply(4, { turn: { id: scope.turnId } }), r.began, r.ended())
  await r.next('turn.end')
  r.events.length = 0

  r.session.send('capture summary', { handoff: true })
  r.out(r.began, r.ended('interrupted'),
    r.notify('item/completed', { ...scope, item: { type: 'agentMessage', id: 'old', text: 'old reply' } }))
  expect(r.events).toEqual([])
  const capture = { ...scope, turnId: 'capture' }
  r.out(r.reply(5, { turn: { id: capture.turnId } }),
    r.notify('turn/started', { threadId: capture.threadId, turn: { id: capture.turnId } }),
    r.notify('item/completed', { ...scope, item: { type: 'agentMessage', id: 'old', text: 'late reply' } }),
    r.notify('item/completed', { ...capture, item: { type: 'agentMessage', id: 'new', text: 'summary' } }),
    r.ended('completed', capture.turnId))
  await r.next('turn.end')
  expect(r.events).toEqual([
    { type: 'turn.start' },
    { type: 'assistant', text: 'summary' },
    expect.objectContaining({ type: 'turn.end', ok: true, handoff: true }),
  ])
})

it('keeps the head of oversized assistant and command output and completes the turn', async () => {
  const r = harness()
  await r.ready()
  r.session.send('produce lots of output')
  const head = 'a'.repeat(1024 * 1024)
  const toolHead = 'b'.repeat(256 * 1024)
  const editHead = toolHead.slice(0, -('file.txt'.length + 1))
  const tail = 'discard me'
  const marker = '\n… [output truncated]'
  r.out(
    r.reply(4, { turn: { id: scope.turnId } }), r.began,
    r.notify('item/agentMessage/delta', { ...scope, delta: head.slice(0, 10) }),
    r.notify('item/agentMessage/delta', { ...scope, delta: head.slice(10) + tail }),
    r.notify('item/agentMessage/delta', { ...scope, delta: tail }),
    r.notify('item/completed', { ...scope, item: { type: 'agentMessage', id: 'answer', text: head + tail } }),
    r.notify('item/completed', { ...scope, item: {
      type: 'commandExecution', id: 'command', command: 'example', cwd: '.', exitCode: 0, aggregatedOutput: toolHead + tail,
    } }),
    r.notify('item/started', { ...scope, item: {
      type: 'fileChange', id: 'edit', status: 'inProgress',
      changes: [{ path: 'file.txt', kind: { type: 'add' }, diff: editHead + tail }],
    } }),
    { id: 'approval', method: 'item/fileChange/requestApproval', params: { ...scope, itemId: 'edit' } },
    r.notify('item/completed', { ...scope, item: {
      type: 'fileChange', id: 'edit', status: 'completed',
      changes: [{ path: 'file.txt', kind: { type: 'add' }, diff: 'replacement' }],
    } }),
    r.ended(),
  )

  expect(await r.next('turn.end')).toMatchObject({ ok: true })
  const streamed = r.events.filter(e => e.type === 'delta').map(e => e.text).join('')
  expect(streamed.length).toBe(head.length + marker.length)
  expect(streamed === head + marker).toBe(true)
  expect((await r.next('assistant')).text === head + marker).toBe(true)
  expect((await r.next('tool.result')).text === toolHead + marker).toBe(true)
  const { ask } = await r.next('approval.request')
  const { changes } = ask.input as { changes: { diff: string }[] }
  expect(changes[0].diff === editHead + marker).toBe(true)
  expect(r.events.some(e => e.type === 'tool.result' && e.toolUseId === 'edit' && e.text === editHead + marker)).toBe(true)
})

it('reports a stale discovered effort as cleared and omits it from the next turn', async () => {
  const r = harness({ effort: 'xhigh' })
  await r.ready([{
    model: 'model', displayName: 'Model',
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
  }])
  expect(r.session.send('use the default effort')).toBe(true)
  expect(r.wire().at(-1)).toMatchObject({ method: 'turn/start', params: { effort: null } })
  expect(await r.next('init')).toMatchObject({ efforts: ['low', 'medium'], effort: null })
})

it('clears an unsupported effort when switching Codex models', async () => {
  const r = harness()
  await r.ready([
    { model: 'model', displayName: 'Model', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }] },
    { model: 'other', displayName: 'Other', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
  ])
  await r.session.setEffort!('xhigh')
  await r.session.setModel('other')
  r.session.send('use the other model')
  expect(r.wire().at(-1)).toMatchObject({ method: 'turn/start', params: { model: 'other', effort: null } })
  expect(r.events.at(-1)).toMatchObject({ type: 'init', effort: null })
})

it.each([
  ['command-approval-accept', 'allow', 'accept'],
  ['command-approval-decline', 'deny', 'decline'],
  ['accept-for-session', 'allowSession', 'acceptForSession'],
] as const)('answers %s once', async (name, decision, wireDecision) => {
  const r = fixture(name)
  r.session.send('shell example')
  const { ask } = await r.next('approval.request')
  const { toolUseId, input } = await r.next('tool.call')
  expect(ask).toMatchObject({ kind: 'tool', tool: 'shell', toolUseId, canAllowSession: true, input })
  expect(approvalSummary(ask.tool, ask.input)).toBe((input as { command: string }).command)
  expect(r.session.respond(ask.id, { decision })).toBe(true)
  expect(r.session.respond(ask.id, { decision })).toBe(false)
  await r.next('turn.end')
  expect(r.wire().filter(msg => !msg.method)).toEqual([{ id: 0, result: { decision: wireDecision } }])
  expect(r.events.some(e => e.type === 'approval.cancelled')).toBe(false)
  const { item } = recorded(name).find(row => row.msg?.method === 'item/completed' && row.msg.params.item.type === 'commandExecution').msg.params
  expect(await r.next('tool.result')).toEqual({ type: 'tool.result', toolUseId, ok: item.exitCode === 0, text: item.aggregatedOutput ?? '' })
})

it('uses the file-change item diff in the approval and chat detail', async () => {
  const r = fixture('file-change-approval')
  r.session.send('edit example')
  const { ask } = await r.next('approval.request')
  const call = await r.next('tool.call')
  const { changes } = recorded('file-change-approval').find(row =>
    row.msg?.method === 'item/started' && row.msg.params.item.type === 'fileChange').msg.params.item
  expect(call).toMatchObject({ name: 'edit', input: { changes } })
  expect(ask).toMatchObject({ tool: 'edit', input: { changes } })
  expect(approvalSummary(ask.tool, ask.input)).toBe(changes[0].path)
  expect(approvalDetail(ask.tool, ask.input)).toBe(`--- ${changes[0].path}\n${changes[0].diff}`)
  expect(r.session.respond(ask.id, { decision: 'allow' })).toBe(true)
  expect(await r.next('tool.result')).toMatchObject({ ok: true, toolUseId: call.toolUseId })
})

it('reports all bounded file paths and rename endpoints independently of the diff preview', async () => {
  const r = harness()
  await r.ready()
  r.session.send('edit the files')
  const changes = [
    { path: 'generated.json', kind: { type: 'add' }, diff: 'x'.repeat(300 * 1024) },
    { path: 'src/app.ts', kind: { type: 'add' }, diff: '+ line' },
    { path: 'before.ts', kind: { type: 'update', move_path: 'after.ts' }, diff: '' },
  ]
  r.out(
    r.reply(4, { turn: { id: scope.turnId } }), r.began,
    r.notify('item/started', { ...scope, item: { type: 'fileChange', id: 'edit', status: 'inProgress', changes } }),
    r.notify('item/completed', { ...scope, item: { type: 'fileChange', id: 'edit', status: 'completed', changes } }),
    r.notify('item/completed', { ...scope, item: { type: 'fileChange', id: 'failed', status: 'failed', changes } }),
    r.ended(),
  )
  await r.next('turn.end')
  expect(await r.next('tool.call')).toMatchObject({ input: { changes: [expect.objectContaining({ path: 'generated.json' })] } })
  const [completed, failed] = r.events.filter(event => event.type === 'tool.result')
  expect(completed.editedFiles).toEqual(['generated.json', 'src/app.ts', 'before.ts', 'after.ts'])
  expect(failed.editedFiles).toBeUndefined()
})

it('cancels an approval the server resolved and refuses a late response', async () => {
  const r = harness()
  await r.ready()
  r.session.send('hi')
  r.out(r.reply(4, { turn: { id: scope.turnId } }), r.approval('server-id'),
    r.notify('serverRequest/resolved', { threadId: scope.threadId, requestId: 'server-id' }))
  const { ask } = await r.next('approval.request')
  expect(await r.next('approval.cancelled')).toEqual({ type: 'approval.cancelled', id: ask.id })
  expect(r.session.respond(ask.id, { decision: 'allow' })).toBe(false)
  expect(r.wire().filter(msg => !msg.method)).toEqual([])
})

it('answers pending approvals before interrupting and joins repeated interrupts until completion', async () => {
  const r = harness()
  await r.ready()
  r.session.send('hi')
  r.out(r.reply(4, { turn: { id: scope.turnId } }), r.began, r.approval())
  const { ask } = await r.next('approval.request')
  const first = r.session.interrupt()
  const second = r.session.interrupt()
  expect(r.session.respond(ask.id, { decision: 'allow' })).toBe(false)
  await setImmediate()
  expect(r.wire().slice(-2)).toEqual([
    { id: 0, result: { decision: 'cancel' } },
    { id: 5, method: 'turn/interrupt', params: scope },
  ])
  const settled = vi.fn()
  void first.then(settled)
  r.out(r.reply(5, {}))
  await setImmediate()
  expect(settled).not.toHaveBeenCalled()
  r.out(r.ended('interrupted'))
  await Promise.all([first, second])
  expect(await r.next('approval.cancelled')).toMatchObject({ id: ask.id })
  expect(await r.next('turn.end')).toMatchObject({ ok: false, interrupted: true, durationMs: 12 })
})

it('cancels approvals arriving after Stop and keeps only prompts sent after Stop', async () => {
  const r = harness()
  await r.ready()
  r.session.send('first')
  r.session.send('drop this')
  const stopped = r.session.interrupt()
  void stopped.catch(() => {})
  r.session.send('keep this')
  r.out(r.reply(4, { turn: { id: scope.turnId } }), r.approval())
  await vi.waitFor(() => expect(r.wire().slice(-2)).toEqual(expect.arrayContaining([
    { id: 0, result: { decision: 'cancel' } },
    { id: 5, method: 'turn/interrupt', params: scope },
  ])))
  r.out(r.reply(5, {}), r.ended('interrupted'))
  await stopped
  expect(r.events.some(event => event.type === 'approval.request')).toBe(false)
  expect(r.wire().at(-1)).toMatchObject({ method: 'turn/start', params: { input: [{ text: 'keep this' }] } })
  expect(r.events.filter(event => event.type === 'turn.end')).toEqual([
    { type: 'turn.end', ok: false, interrupted: true, durationMs: 12, costUsd: null },
    { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
  ])
})

it('accounts for every queued prompt when a manager Stop crosses a natural completion', async () => {
  const r = await managedHarness()
  const { manager, id, items } = r
  expect(manager.send(id, 'running')).toBeNull()
  expect(manager.send(id, 'queued first')).toBeNull()
  expect(manager.send(id, 'queued second')).toBeNull()
  r.out(r.began)
  const stopping = manager.interruptConfirmed(id)
  await setImmediate()
  expect(r.wire().at(-1).method).toBe('turn/interrupt')
  r.out(r.ended())
  expect(await stopping).toBeNull()
  expect(manager['sessions'].get(id)).toMatchObject({ status: 'idle', turns: 0 })
  expect(items.filter(item => item.kind === 'turn')).toMatchObject([
    { ok: true, interrupted: false, durationMs: 12, costUsd: null },
    { ok: false, interrupted: true, durationMs: null, costUsd: null },
    { ok: false, interrupted: true, durationMs: null, costUsd: null },
  ])
  expect(r.wire().filter(msg => msg.method === 'turn/start')).toHaveLength(1)
})

it.each([false, true])('stops prompts locally before thread initialization completes (resume %s)', async resume => {
  const r = harness({ resume, sessionId: resume ? scope.threadId : null, permissionMode: 'bypass' })
  await r.handshake()
  expect(r.session.send('waiting')).toBe(true)
  expect(r.session.send('queued')).toBe(true)
  const stopping = r.session.interrupt()
  void stopping.catch(() => {})
  const settled = vi.fn()
  void stopping.then(settled, () => {})
  await setImmediate()
  expect(settled).toHaveBeenCalledOnce()
  expect(r.events).toEqual(Array.from({ length: 2 }, () => ({
    type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null,
  })))
  expect(r.session.send('keep this')).toBe(true)
  r.out(r.reply(3, { thread: { id: scope.threadId }, model: 'model' }))
  await r.next('init')
  expect(r.wire().filter(msg => msg.method === 'turn/start')).toMatchObject([
    { params: { input: [{ text: 'keep this' }] } },
  ])
  expect(r.wire().some(msg => msg.method === 'turn/interrupt')).toBe(false)
  r.out(r.reply(4, { turn: { id: scope.turnId } }), r.ended())
  await vi.waitFor(() => expect(r.events.filter(event => event.type === 'turn.end').at(-1)).toMatchObject({ ok: true }))
})

it('ends dropped prompts even if the running turn fails to start', async () => {
  const r = harness()
  await r.ready()
  r.session.send('running')
  r.session.send('queued')
  const stopped = r.session.interrupt()
  void stopped.catch(() => {})
  r.out({ id: 4, error: { code: -32600, message: 'Cannot start turn' } })
  await stopped
  expect(r.events.filter(event => event.type === 'turn.end')).toEqual([
    { type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null },
    { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
  ])
  expect(r.wire().filter(msg => msg.method === 'turn/start')).toHaveLength(1)
})

it('ignores a duplicate server request while preserving numeric and string ids independently', async () => {
  const r = harness()
  await r.ready()
  r.session.send('hi')
  r.out(r.reply(4, { turn: { id: scope.turnId } }), r.approval(1), r.approval(1), r.approval('1'))
  await r.next('approval.request')
  const asks = r.events.filter(event => event.type === 'approval.request').map(event => event.ask)
  expect(asks).toHaveLength(2)
  expect(asks[0].id).not.toBe(asks[1].id)
  expect(r.session.respond(asks[0].id, { decision: 'allow' })).toBe(true)
  expect(r.session.respond(asks[1].id, { decision: 'deny' })).toBe(true)
  await setImmediate()
  expect(r.wire().filter(msg => !msg.method)).toEqual([
    { id: 1, result: { decision: 'accept' } }, { id: '1', result: { decision: 'decline' } },
  ])
})

it('refuses a stale card after a new process reuses the server request id', async () => {
  const first = harness()
  await first.ready()
  first.session.send('hi')
  first.out(first.reply(4, { turn: { id: scope.turnId } }), first.approval())
  const old = (await first.next('approval.request')).ask.id
  await first.session.close()

  const second = harness()
  await second.ready()
  second.session.send('hi again')
  second.out(second.reply(4, { turn: { id: scope.turnId } }), second.approval())
  const current = (await second.next('approval.request')).ask.id
  expect(second.session.respond(old, { decision: 'allow' })).toBe(false)
  expect(second.session.respond(current, { decision: 'deny' })).toBe(true)
  await setImmediate()
  expect(second.wire().at(-1)).toEqual({ id: 0, result: { decision: 'decline' } })
})

it.each(['response', 'notification'])('defers an early interrupt until the id is known from the %s', async source => {
  const r = harness()
  await r.ready()
  r.session.send('hi')
  const stopping = r.session.interrupt()
  expect(r.wire().filter(msg => msg.method === 'turn/interrupt')).toEqual([])
  r.out(source === 'response' ? r.reply(4, { turn: { id: scope.turnId } }) : r.began)
  await setImmediate()
  expect(r.wire().at(-1)).toEqual({ id: 5, method: 'turn/interrupt', params: scope })
  if (source === 'notification') r.out(r.reply(4, { turn: { id: scope.turnId } }))
  r.out(r.reply(5, {}), r.ended('interrupted'))
  await stopping
})

it.each(['missing', 'late'])('finishes a pending Stop on time with a %s turn ID', async timing => {
  const r = harness()
  await r.ready()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    r.session.send('running')
    r.session.send('first queued')
    r.session.send('second queued')
    const stopped = r.session.interrupt()
    void stopped.catch(() => {})
    await vi.advanceTimersByTimeAsync(9000)
    expect(r.wire().filter(msg => msg.method === 'turn/interrupt')).toEqual([])
    if (timing === 'late') {
      r.out(r.reply(4, { turn: { id: scope.turnId } }))
      await setImmediate()
      expect(r.wire().at(-1)).toEqual({ id: 5, method: 'turn/interrupt', params: scope })
      r.out(r.reply(5, {}))
    }
    await vi.advanceTimersByTimeAsync(999)
    expect(r.events.filter(event => event.type === 'turn.end')).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(r.events.filter(event => event.type === 'turn.end')).toEqual(Array.from({ length: 3 }, () => ({
      type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null,
    })))
    await stopped
    expect(r.wire().filter(msg => msg.method === 'turn/start')).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

it('finishes an acknowledged Stop when completion never arrives and ignores late completion', async () => {
  const r = harness()
  await r.ready()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    r.session.send('running')
    r.session.send('queued')
    r.out(r.reply(4, { turn: { id: scope.turnId } }))
    const stopped = r.session.interrupt()
    void stopped.catch(() => {})
    await setImmediate()
    r.out(r.reply(5, {}))
    await vi.advanceTimersByTimeAsync(9999)
    expect(r.events.filter(event => event.type === 'turn.end')).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(r.events.filter(event => event.type === 'turn.end')).toEqual(Array.from({ length: 2 }, () => ({
      type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null,
    })))
    await stopped
    r.out(r.ended('interrupted'))
    expect(r.events.filter(event => event.type === 'turn.end')).toHaveLength(2)
  } finally {
    vi.useRealTimers()
  }
})

it('keeps a turn/start request alive past the ordinary RPC deadline', async () => {
  const r = harness()
  await r.ready()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    r.session.send('slow start')
    await vi.advanceTimersByTimeAsync(30_001)
    expect(r.events.map(event => event.type)).toEqual(['init'])
    r.out(r.reply(4, { turn: { id: scope.turnId } }), r.ended())
    expect(await r.next('turn.end')).toMatchObject({ ok: true })
  } finally {
    vi.useRealTimers()
  }
})

it('puts live overrides on the next turn and queues input while the first turn runs', async () => {
  const r = harness()
  await r.ready()
  r.session.send('first')
  r.out(r.reply(4, { turn: { id: scope.turnId } }), r.began)
  expect(r.session.send('second')).toBe(true)
  await r.session.setModel('new-model')
  await r.session.setEffort!('ultra')
  await expect(r.session.setPermissionMode('bypass')).rejects.toMatchObject({ name: 'NeedsRestartError' })
  expect(r.events.filter(event => event.type === 'mode')).toEqual([])
  expect(r.wire().filter(msg => msg.method === 'turn/start')).toHaveLength(1)
  expect(r.wire().at(-1).params).toMatchObject({
    effort: null, approvalPolicy: 'on-request',
    sandboxPolicy: { type: 'workspaceWrite', networkAccess: false },
  })
  r.out(r.ended())
  await r.next('turn.end')
  await setImmediate()
  expect(r.wire().at(-1)).toEqual({
    id: 5, method: 'turn/start', params: {
      threadId: scope.threadId, input: [{ type: 'text', text: 'second', text_elements: [] }],
      model: 'new-model', effort: 'ultra', approvalPolicy: 'on-request',
      sandboxPolicy: {
        type: 'workspaceWrite', writableRoots: [], networkAccess: false,
        excludeTmpdirEnvVar: false, excludeSlashTmp: false,
      },
    },
  })
  expect(r.events.filter(event => event.type === 'mode')).toEqual([])
  r.out(r.reply(5, { turn: { id: 'next-turn' } }), r.ended('completed', 'next-turn'))
  await setImmediate()
  await r.session.setPermissionMode('bypass')
  expect(r.session.send('third')).toBe(true)
  expect(r.wire().at(-1).params).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } })
  r.out(r.reply(6, { turn: { id: 'third-turn' } }))
  await setImmediate()
  expect(r.events.filter(event => event.type === 'mode')).toEqual([])
})

it('keeps the manager setting when a rejected change is followed by a Codex turn start', async () => {
  const r = await managedHarness()
  await r.manager.setConfirmed(r.id, { permissionMode: 'bypass' })
  expect(r.manager.send(r.id, 'start in bypass')).toBeNull()
  expect(await r.manager.setConfirmed(r.id, { permissionMode: 'ask' })).toEqual({ error: 'busy' })
  r.out(r.began)
  r.out(r.ended())
  expect(await r.next('turn.end')).toMatchObject({ ok: true })
  expect(r.events.filter(event => event.type === 'mode')).toEqual([])
  expect(r.wire().find(msg => msg.method === 'turn/start').params.approvalPolicy).toBe('never')
  expect(r.manager.list()[0].permissionMode).toBe('bypass')
})

it('resumes with excludeTurns and emits no replayed items', async () => {
  const r = harness({ resume: true, sessionId: scope.threadId, model: 'current', permissionMode: 'bypass' })
  await r.handshake()
  expect(r.wire().at(-1)).toEqual({
    id: 3, method: 'thread/resume', params: {
      cwd: r.cwd, threadId: scope.threadId, excludeTurns: true, model: 'current', approvalPolicy: 'never', sandbox: 'danger-full-access',
    },
  })
  const item = r.notify('item/completed', { ...scope, item: { type: 'agentMessage', id: 'old', text: 'old history' } })
  r.out(item, r.reply(3, { thread: { id: scope.threadId, turns: [{ items: [item.params] }] }, model: 'current' }), item)
  expect(await r.next('init')).toMatchObject({ nativeId: scope.threadId, model: 'current' })
  await setImmediate()
  expect(r.events.map(event => event.type)).toEqual(['init'])
})

it('reports an unknown resume and closes', async () => {
  const r = harness({ resume: true, sessionId: scope.threadId })
  await r.handshake()
  r.out({ id: 3, error: { code: -32600, message: 'no rollout found for thread id thread' } })
  expect(await r.next('notice')).toEqual({ type: 'notice', code: 'resumeFailed', cause: 'resume', detail: 'no rollout found for thread id thread' })
  await r.next('exit')
  expect(r.events.map(event => event.type)).toEqual(['notice', 'exit'])
})

it('reports a version mismatch once and keeps initializing', async () => {
  const r = harness()
  await r.handshake('codex/0.171.0')
  r.out(r.reply(3, { thread: { id: scope.threadId }, model: 'model' }))
  await r.next('init')
  expect(r.events.filter(event => event.type === 'notice')).toEqual([
    { type: 'notice', code: 'versionMismatch', detail: 'codex/0.171.0' },
  ])
})

it('normalizes questions and sends the selected label keyed by the server question id', async () => {
  const r = harness()
  await r.ready()
  r.session.send('hi')
  const options = [{ label: 'First', description: 'First example' }]
  r.out(r.reply(4, { turn: { id: scope.turnId } }), {
    id: 'question-id', method: 'item/tool/requestUserInput',
    params: {
      ...scope, itemId: 'question-item',
      questions: [{ id: 'choice', header: 'Choice', question: 'Which example?', isOther: true, isSecret: true, options }],
    },
  })
  const { ask } = await r.next('approval.request')
  expect(ask).toMatchObject({
    kind: 'question', canAllowSession: false,
    questions: [{ id: 'choice', header: 'Choice', question: 'Which example?', options, multiSelect: false, allowOther: true, secret: true }],
  })
  expect(r.session.respond(ask.id, { decision: 'allow' })).toBe(false)
  expect(r.session.respond(ask.id, { decision: 'answer', answers: { choice: 'First' } })).toBe(true)
  await setImmediate()
  expect(r.wire().at(-1)).toEqual({ id: 'question-id', result: { answers: { choice: { answers: ['First'] } } } })
})

it('keeps the manager approval pending after missing and invalid Codex answers', async () => {
  const r = await managedHarness()
  expect(r.manager.send(r.id, 'Ask a question')).toBeNull()
  r.out(r.reply(4, { turn: { id: scope.turnId } }), {
    id: 'question-id', method: 'item/tool/requestUserInput',
    params: {
      ...scope, itemId: 'question',
      questions: [{
        id: 'choice', header: '', question: 'Which?', isOther: false, isSecret: true,
        options: [{ label: 'First', description: '' }],
      }],
    },
  })
  const { ask } = await r.next('approval.request')
  for (const answers of [{}, { choice: 'invalid' }] as Record<string, string>[]) {
    expect(r.manager.approve(r.id, ask.id, { decision: 'answer', answers })).toBe('invalid-input')
    expect(r.manager['sessions'].get(r.id)).toMatchObject({ status: 'waiting', pending: [{ id: ask.id }] })
  }
  expect(r.items.filter(item => item.kind === 'approval')).toEqual([])
  expect(r.manager.approve(r.id, ask.id, { decision: 'answer', answers: { choice: 'First' } })).toBeNull()
  await setImmediate()
  expect(r.wire().filter(msg => !msg.method)).toEqual([
    { id: 'question-id', result: { answers: { choice: { answers: ['First'] } } } },
  ])
  expect(r.items.filter(item => item.kind === 'approval')).toMatchObject([{ decision: 'answer' }])
})

it('grants additional permissions for the requested scope', async () => {
  const r = harness()
  await r.ready()
  r.session.send('hi')
  const permissions = { network: null, fileSystem: { read: null, write: ['./example'] } }
  r.out(r.reply(4, { turn: { id: scope.turnId } }), {
    id: 0, method: 'item/permissions/requestApproval',
    params: { ...scope, itemId: 'permissions-item', cwd: '.', reason: 'example', permissions },
  })
  const { ask } = await r.next('approval.request')
  expect(ask).toMatchObject({ kind: 'tool', tool: 'permissions', input: { permissions }, canAllowSession: true })
  expect(r.session.respond(ask.id, { decision: 'allowSession' })).toBe(true)
  await setImmediate()
  expect(r.wire().at(-1)).toEqual({ id: 0, result: { permissions: { fileSystem: permissions.fileSystem }, scope: 'session' } })
})

it('emits a warning notice for a CLI turn error and follows it with a failed turn', async () => {
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const r = fixture('new-thread-error')
  r.session.send('hi')
  const { error } = recorded('new-thread-error').find(row => row.msg?.method === 'error').msg.params
  expect(await r.next('notice')).toEqual({ type: 'notice', code: 'warning', detail: error.message })
  expect(log).toHaveBeenCalledWith('[codex] ' + error.message)
  expect(await r.next('turn.end')).toMatchObject({ ok: false, interrupted: false })
  expect(r.events.filter(e => e.type === 'notice')).toHaveLength(1)
})

it('publishes CLI errors, rejected starts and failed completion details in chat', async () => {
  const r = await managedHarness()
  r.manager.send(r.id, 'rejected start')
  r.out({ id: 4, error: { code: -32600, message: 'Start denied' } })
  await r.next('turn.end')
  r.manager.send(r.id, 'failed turn')
  r.out(r.reply(5, { turn: { id: scope.turnId } }),
    r.notify('error', { ...scope, error: { message: 'Connection interrupted' } }),
    r.ended('failed', scope.turnId, { message: 'Retries exhausted' }))
  await vi.waitFor(() => expect(r.items.filter(item => item.kind === 'notice')).toMatchObject([
    { code: 'warning', detail: 'Start denied' },
    { code: 'warning', detail: 'Connection interrupted' },
    { code: 'warning', detail: 'Retries exhausted' },
  ]))
})

it('handles same-thread usage and errors with no current or matching turn', async () => {
  const r = harness()
  await r.ready()
  const usage = (turnId: string, totalTokens: number, threadId = scope.threadId) =>
    r.notify('thread/tokenUsage/updated', {
      threadId, turnId, tokenUsage: { total: { totalTokens }, modelContextWindow: 800 },
    })
  const error = (turnId: string, message: string, threadId = scope.threadId) =>
    r.notify('error', { threadId, turnId, error: { message } })
  r.out(usage('past', 42), error('past', 'Earlier turn error'))
  await r.next('usage')
  r.session.send('current')
  r.out(r.began, usage('past', 43), error('past', 'Unrelated turn error'),
    usage('other', 100, 'other-thread'), error('other', 'Other thread error', 'other-thread'))
  expect(r.events.filter(e => e.type === 'usage' || e.type === 'notice')).toEqual([
    { type: 'usage', totalTokens: 42, contextWindow: 800 },
    { type: 'notice', code: 'warning', detail: 'Earlier turn error' },
    { type: 'usage', totalTokens: 43, contextWindow: 800 },
    { type: 'notice', code: 'warning', detail: 'Unrelated turn error' },
  ])
})

it('declines stale approvals using each supported request response shape', async () => {
  const r = harness()
  await r.ready()
  r.session.send('hi')
  const stale = { ...scope, turnId: 'stale', itemId: 'item' }
  r.out(r.began,
    { ...r.approval(10), params: { ...r.approval().params, ...stale } },
    { id: 11, method: 'item/fileChange/requestApproval', params: stale },
    { id: 12, method: 'item/permissions/requestApproval', params: { ...stale, cwd: '.', reason: null, permissions: { network: null, fileSystem: null } } },
    { id: 13, method: 'item/tool/requestUserInput', params: { ...stale, questions: [] } })
  await setImmediate()
  expect(r.events.map(event => event.type)).toEqual(['init'])
  expect(r.wire().filter(msg => !msg.method)).toEqual([
    { id: 10, result: { decision: 'decline' } },
    { id: 11, result: { decision: 'decline' } },
    { id: 12, result: { permissions: {}, scope: 'turn' } },
    { id: 13, result: { answers: {} } },
  ])
})

it('replies -32601 to unsupported server requests and continues the turn', async () => {
  const r = harness()
  await r.ready()
  r.session.send('hi')
  const methods = ['mcpServer/elicitation/request', 'item/tool/call', 'account/chatgptAuthTokens/refresh', 'attestation/generate']
  r.out(r.reply(4, { turn: { id: scope.turnId } }),
    ...methods.map((method, id) => ({ id, method, params: {} })), r.ended())
  await r.next('turn.end')
  await setImmediate()
  expect(r.wire().filter(msg => !msg.method)).toEqual(methods.map((_, id) => ({
    id, error: { code: -32601, message: 'Method not found' },
  })))
})

it('reports a process exit mid-turn once and refuses additional input', async () => {
  const approval = recorded('command-approval-accept').filter(row => row.dir === 'out')
    .findIndex(row => row.msg.method === 'item/commandExecution/requestApproval')
  const r = fixture('command-approval-accept', '--exit-after', String(approval + 1))
  await r.next('init')
  r.session.send('hi')
  expect(await r.next('exit')).toMatchObject({ code: 3, stderrTail: expect.stringContaining('boom') })
  const approvalEvent = r.events.find(event => event.type === 'approval.request')
  if (approvalEvent) expect(r.session.respond(approvalEvent.ask.id, { decision: 'allow' })).toBe(false)
  expect(r.session.send('late')).toBe(false)
  expect(r.events.filter(e => e.type === 'turn.end')).toEqual([
    { type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null },
  ])
  await r.session.close()
  expect(r.events.filter(e => e.type === 'exit')).toHaveLength(1)
})

it('closes during a pending turn/start, rejects Stop and suppresses queued output', async () => {
  const r = harness()
  await r.ready()
  r.session.send('hi')
  const stopped = expect(r.session.interrupt()).rejects.toThrow()
  const closed = r.session.close()
  expect(r.session.close()).toBe(closed)
  r.out(r.reply(4, { turn: { id: scope.turnId } }), r.began, r.approval(), r.ended())
  await Promise.all([closed, stopped])
  expect(r.events).toMatchObject([
    { type: 'init' },
    { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
    { type: 'exit' },
  ])
  expect(r.wire().some(msg => msg.method === 'turn/interrupt')).toBe(false)
})

it('drains a final turn completion buffered behind two responses before natural exit', async () => {
  const r = harness()
  await r.ready()
  r.session.send('hi')
  r.out(r.began)
  const stopping = r.session.interrupt()
  await setImmediate()
  r.out(r.reply(4, { turn: { id: scope.turnId } }), r.reply(5, {}), r.ended('interrupted'))
  r.child.emit('exit', 3, null)
  r.child.emit('close', 3, null)
  expect(r.session.send('late')).toBe(false)
  await stopping
  await r.next('exit')
  expect(r.events.map(e => e.type)).toEqual(['init', 'turn.end', 'exit'])
})

it('reports an asynchronous spawn failure even when close was requested first', async () => {
  const command = resolve('missing-codex-executable-for-test')
  const r = start([], {}, command)
  const closing = r.session.close()
  expect(await r.next('exit')).toMatchObject({ code: null, stderrTail: expect.stringContaining('ENOENT') })
  await closing
})

it('drains final assistant output and completion after a broken stdin pipe', async () => {
  const r = harness()
  await r.ready()
  r.session.send('hi')
  r.out(r.began, r.reply(4, { turn: { id: scope.turnId } }),
    r.notify('item/completed', { ...scope, item: { type: 'agentMessage', id: 'last', text: 'Final answer' } }),
    r.ended())
  r.child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
  expect(r.session.send('late')).toBe(false)
  r.child.emit('exit', 0, null)
  r.child.emit('close', 0, null)
  await r.next('exit')
  expect(r.events.slice(1)).toMatchObject([
    { type: 'assistant', text: 'Final answer' },
    { type: 'turn.end', ok: true },
    { type: 'exit', code: 0 },
  ])
})

it('drains stdout during the broken stdin grace period and forces a lingering child to exit', async () => {
  const r = harness({}, false)
  await r.ready()
  const kill = vi.spyOn(r.child, 'kill').mockReturnValue(true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    r.session.send('hi')
    r.out(r.began)
    r.child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    expect(r.session.send('late')).toBe(false)
    await vi.advanceTimersByTimeAsync(2999)
    expect(r.child.stdin.writableEnded).toBe(false)
    r.out(r.reply(4, { turn: { id: scope.turnId } }), r.ended())
    expect(await r.next('turn.end')).toMatchObject({ ok: true })
    await vi.advanceTimersByTimeAsync(1)
    expect(r.child.stdin.writableEnded).toBe(true)
    await vi.advanceTimersByTimeAsync(2999)
    expect(kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    await vi.advanceTimersByTimeAsync(2000)
    expect(r.events.map(event => event.type)).toEqual(['init', 'turn.end', 'exit'])
    expect(await r.next('exit')).toMatchObject({ code: null, stderrTail: expect.stringContaining('write EPIPE') })
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('ends stdin, kills after three seconds and releases timers and listeners after forced exit', async () => {
  const r = harness({}, false)
  await r.ready()
  const kill = vi.spyOn(r.child, 'kill').mockReturnValue(false)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const closed = r.session.close()
    expect(r.child.stdin.writableEnded).toBe(true)
    await vi.advanceTimersByTimeAsync(2999)
    expect(kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    await vi.advanceTimersByTimeAsync(2000)
    await closed
    await setImmediate()
    expect(vi.getTimerCount()).toBe(0)
    expect(r.child.stdout.listenerCount('data')).toBe(0)
    expect(r.child.stdout.listenerCount('error')).toBe(0)
    expect(r.child.listenerCount('exit')).toBe(0)
    expect(r.events.filter(event => event.type === 'exit')).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

it.each(['starting', 'running'])('rejects permission changes while a Codex turn is %s', async phase => {
  const r = harness({ permissionMode: 'bypass' })
  await r.ready()
  expect(r.session.send('first')).toBe(true)
  if (phase === 'running') {
    r.out(r.reply(4, { turn: { id: scope.turnId } }), r.began)
    await setImmediate()
  }
  await expect(r.session.setPermissionMode('ask')).rejects.toMatchObject({ name: 'NeedsRestartError' })
  r.out(r.began, r.ended())
  await r.next('turn.end')
  await r.session.setPermissionMode('ask')
  expect(r.session.send('next')).toBe(true)
  expect(r.wire().at(-1).params.approvalPolicy).toBe('on-request')
})

it('returns busy to the manager and preserves bypass until the Codex turn ends', async () => {
  const r = await managedHarness()
  expect(await r.manager.setConfirmed(r.id, { permissionMode: 'bypass' })).toBeNull()
  expect(r.manager.send(r.id, 'start in bypass')).toBeNull()
  expect(await r.manager.setConfirmed(r.id, { permissionMode: 'ask' })).toEqual({ error: 'busy' })
  expect(r.manager.list()[0].permissionMode).toBe('bypass')
})

it.each(['startup', 'active turn'] as const)('accounts for every Codex prompt before unexpected exit during %s', async phase => {
  const r = harness()
  if (phase === 'active turn') await r.ready()
  for (const text of ['first', 'second', 'third']) expect(r.session.send(text)).toBe(true)
  r.child.emit('exit', 0, null)
  r.child.emit('close', 0, null)
  await r.next('exit')
  expect(r.events.filter(e => e.type === 'turn.end' || e.type === 'exit')).toEqual([
    { type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null },
    { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
    { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
    { type: 'exit', code: 0, stderrTail: '' },
  ])
})

it('accounts for Codex prompts when thread startup fails', async () => {
  const r = harness()
  for (const text of ['first', 'second']) expect(r.session.send(text)).toBe(true)
  await r.handshake()
  r.out({ id: 3, error: { code: -32602, message: 'thread rejected' } })
  await r.next('exit')
  expect(r.events.filter(e => e.type === 'turn.end')).toEqual([
    { type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null },
    { type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null },
  ])
})

it.each(['completes', 'wedges'])('guards a locally ended Stop when the server %s', async outcome => {
  const r = harness()
  await r.ready()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    r.session.send('active')
    r.session.send('queued before Stop')
    r.out(r.began, r.reply(4, { turn: { id: scope.turnId } }))
    const stop = r.session.interrupt()
    await setImmediate()
    r.out(r.reply(5, {}))
    r.session.send('queued after Stop')
    await vi.advanceTimersByTimeAsync(10_000)
    await stop
    const turns = () => r.wire().filter(msg => msg.method === 'turn/start')
    const endings = () => r.events.filter(event => event.type === 'turn.end')
    expect(endings()).toMatchObject([{ interrupted: true }, { interrupted: true }])
    expect(turns()).toHaveLength(1)
    if (outcome === 'wedges') {
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await r.next('exit')).toMatchObject({ stderrTail: expect.stringContaining('interrupt') })
      expect(endings()).toMatchObject([{ interrupted: true }, { interrupted: true }, { interrupted: true }])
      expect(turns()).toHaveLength(1)
      expect(r.session.send('after exit')).toBe(false)
    } else {
      r.out(r.ended('interrupted'))
      expect(turns()).toHaveLength(2)
      r.out(r.began, r.ended(), r.notify('error', { ...scope, error: { message: 'late error' } }),
        r.notify('thread/tokenUsage/updated', { ...scope, tokenUsage: { total: { totalTokens: 99 }, modelContextWindow: 100 } }),
        r.reply(6, { turn: { id: 'new-turn' } }))
      await setImmediate()
      r.out(r.ended('completed', 'new-turn'))
      expect(endings()).toMatchObject([{ interrupted: true }, { interrupted: true }, { ok: true }])
      expect(r.events.map(event => event.type)).toEqual(['init', 'turn.end', 'turn.end', 'turn.end'])
    }
  } finally {
    vi.useRealTimers()
  }
})

it.each(['reply', 'notification', 'rejection'])('handles a turn/start %s after Stop ends locally', async source => {
  const r = harness()
  await r.ready()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    expect(r.session.send('running')).toBe(true)
    const stop = r.session.interrupt()
    expect(r.session.send('queued after Stop')).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    await stop
    const starts = () => r.wire().filter(msg => msg.method === 'turn/start')
    const interrupts = () => r.wire().filter(msg => msg.method === 'turn/interrupt')
    expect(starts()).toHaveLength(1)
    expect(r.events.filter(event => event.type === 'turn.end')).toMatchObject([{ interrupted: true }])

    const started = r.reply(4, { turn: { id: scope.turnId } })
    if (source === 'rejection') {
      r.out({ id: 4, error: { code: -32603, message: 'could not start turn' } })
      await setImmediate()
      expect(interrupts()).toHaveLength(0)
    } else {
      r.out(source === 'reply' ? started : r.began)
      await setImmediate()
      expect(interrupts()).toEqual([{ id: 5, method: 'turn/interrupt', params: scope }])
      r.out(source === 'reply' ? r.began : started, r.reply(5, {}))
      await setImmediate()
      expect(interrupts()).toHaveLength(1)
      expect(starts()).toHaveLength(1)
      r.out(r.ended('interrupted'))
      await setImmediate()
    }
    expect(starts()).toMatchObject([
      { params: { input: [{ text: 'running' }] } },
      { params: { input: [{ text: 'queued after Stop' }] } },
    ])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(r.events.map(event => event.type)).toEqual(['init', 'turn.end'])
  } finally {
    vi.useRealTimers()
  }
})

it('cleans up the POSIX group on unexpected child exit', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    const child = Object.assign(new ChildProcess(), { pid: 12345 })
    processTree.trackProcessTree(child)
    expect(kill).not.toHaveBeenCalled()
    child.emit('exit', 3, null)
    child.emit('close', 3, null)
    expect(kill.mock.calls).toEqual([[-12345, 'SIGKILL']])
  } finally {
    Object.defineProperty(process, 'platform', platform)
    kill.mockRestore()
  }
})

it.each(['close', ...(process.platform === 'win32' ? [] : ['unexpected exit'])])('removes the Codex CLI grandchild after %s', { timeout: 12_000 }, async outcome => {
  const helper = join(__dirname, 'helpers', 'fakeProcessTree.mjs')
  const r = start([helper])
  let pid: number | undefined
  const alive = () => {
    if (pid === undefined) return false
    try { process.kill(pid, 0) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
      throw error
    }
    if (process.platform === 'linux') {
      // An orphan can be a zombie until PID 1 reaps it. It can no longer execute.
      try { return !/^\d+ \(.*\) Z /.test(readFileSync('/proc/' + pid + '/stat', 'utf8')) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    }
    return true
  }
  try {
    const { model } = await r.next('init')
    pid = Number(model)
    expect(pid).toBeGreaterThan(0)
    expect(alive()).toBe(true)
    if (outcome === 'close') await r.session.close()
    else expect(r.session.send('trigger unexpected exit')).toBe(true)
    expect(await r.next('exit')).toMatchObject({ code: outcome === 'close' ? 0 : 3 })
    await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 1500 })
  } finally {
    if (pid && alive()) process.kill(pid, 'SIGKILL')
  }
})

it('stops prompts queued during the server completion wait', async () => {
  const r = harness()
  await r.ready()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    r.session.send('active')
    r.out(r.began, r.reply(4, { turn: { id: scope.turnId } }))
    const stop = r.session.interrupt()
    await setImmediate()
    r.out(r.reply(5, {}))
    await vi.advanceTimersByTimeAsync(10_000)
    await stop
    expect(r.session.send('queued while waiting')).toBe(true)
    await r.session.interrupt()
    r.out(r.ended('interrupted'))
    expect(r.wire().filter(msg => msg.method === 'turn/start')).toHaveLength(1)
    expect(r.events.filter(event => event.type === 'turn.end')).toMatchObject([
      { interrupted: true }, { interrupted: true },
    ])
  } finally {
    vi.useRealTimers()
  }
})

it.each(['initialize', 'model/list', 'transport', 'malformed resume'] as const)('only classifies failures at thread/resume: %s', async failure => {
  const r = harness({ resume: true, sessionId: scope.threadId })
  const rpcError = (id: number) => ({ id, error: { code: -32603, message: 'server failure' } })
  if (failure === 'initialize') r.out(rpcError(1))
  if (failure === 'model/list') {
    r.out(r.reply(1, { userAgent: 'codex/0.172.0' }))
    await setImmediate()
    r.out(rpcError(2))
  }
  if (failure === 'transport' || failure === 'malformed resume') {
    await r.handshake()
    if (failure === 'transport') {
      r.child.emit('exit', 3, null)
      r.child.emit('close', 3, null)
    }
    else r.out(r.reply(3, { thread: {} }))
  }
  await r.next('exit')
  expect(r.events.filter(e => e.type === 'notice' && e.code === 'resumeFailed')).toEqual(failure === 'malformed resume'
    ? [expect.objectContaining({ cause: 'resume' })] : [])
})

it.each([[-32603, 'Internal error'], [-32001, 'Authentication required'], [-32600, 'Invalid request']])(
  'does not classify a generic thread/resume error (%s %s) as missing history', async (code, message) => {
    const r = harness({ resume: true, sessionId: scope.threadId })
    await r.handshake()
    r.out({ id: 3, error: { code, message } })
    expect(await r.next('exit')).toMatchObject({ stderrTail: expect.stringContaining(message) })
    expect(r.events.filter(event => event.type === 'notice' && event.code === 'resumeFailed')).toEqual([])
  },
)

it('does not classify a thread/resume timeout as missing history', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const r = harness({ resume: true, sessionId: scope.threadId })
    await r.handshake()
    expect(r.wire().at(-1)?.method).toBe('thread/resume')
    await vi.advanceTimersByTimeAsync(30_001)
    expect(await r.next('exit')).toMatchObject({ stderrTail: expect.stringContaining('RPC timeout: thread/resume') })
    expect(r.events.filter(event => event.type === 'notice' && event.code === 'resumeFailed')).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})
