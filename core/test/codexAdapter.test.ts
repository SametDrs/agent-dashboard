import { ChildProcess, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { APP_NAME } from '../../shared/appInfo'
import { createCodexAdapter } from '../src/providers/codex/adapter'
import type { AdapterEvent, ProviderSession, StartOptions } from '../src/providers/types'
import { approvalDetail, approvalSummary } from '../src/sessions/manager'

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

function start(prefixArgs: string[], options: Partial<StartOptions> = {}) {
  const events: AdapterEvent[] = []
  const listeners = new Set<(event: AdapterEvent) => void>()
  const adapter = createCodexAdapter({ command: process.execPath, prefixArgs })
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
    adapter, session, cwd, events,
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
  const child = Object.assign(new ChildProcess(), {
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
  const ended = (status = 'completed', id = scope.turnId) =>
    notify('turn/completed', { threadId: scope.threadId, turn: { id, status, durationMs: 12 } })
  const approval = (id: string | number = 0) =>
    ({ id, method: 'item/commandExecution/requestApproval', params: { ...scope, itemId: 'item', command: 'echo example', cwd: '.' } })
  async function handshake(userAgent = 'codex/0.172.0') {
    const initialize = run.wire().find(msg => msg.method === 'initialize')
    out(reply(initialize.id, { userAgent }))
    await setImmediate()
    const models = run.wire().find(msg => msg.method === 'model/list')
    out(reply(models.id, { data: [] }))
    await setImmediate()
  }
  async function ready() {
    await handshake()
    const thread = run.wire().find(msg => msg.method === 'thread/start')
    out(reply(thread.id, { thread: { id: scope.threadId }, model: 'model' }))
    await run.next('init')
  }
  return { ...run, child, out, notify, reply, began, ended, approval, handshake, ready }
}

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
    models: models.map((m: { model: string; displayName: string }) => ({ value: m.model, label: m.displayName })),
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
  expect(approvalDetail(ask.tool, ask.input)).toBe(changes[0].diff)
  expect(r.session.respond(ask.id, { decision: 'allow' })).toBe(true)
  expect(await r.next('tool.result')).toMatchObject({ ok: true, toolUseId: call.toolUseId })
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

it('puts live overrides on the next turn and queues input while the first turn runs', async () => {
  const r = harness()
  await r.ready()
  r.session.send('first')
  r.out(r.reply(4, { turn: { id: scope.turnId } }), r.began)
  expect(r.session.send('second')).toBe(true)
  await r.session.setModel('new-model')
  await r.session.setEffort!('ultra')
  await r.session.setPermissionMode('bypass')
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
      model: 'new-model', effort: 'ultra', approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' },
    },
  })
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
  expect(await r.next('notice')).toEqual({ type: 'notice', code: 'resumeFailed', detail: 'no rollout found for thread id thread' })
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
      questions: [{ id: 'choice', header: 'Choice', question: 'Which example?', isOther: true, isSecret: false, options }],
    },
  })
  const { ask } = await r.next('approval.request')
  expect(ask).toMatchObject({
    kind: 'question', canAllowSession: false,
    questions: [{ id: 'choice', header: 'Choice', question: 'Which example?', options, multiSelect: false, allowOther: true }],
  })
  expect(r.session.respond(ask.id, { decision: 'allow' })).toBe(false)
  expect(r.session.respond(ask.id, { decision: 'answer', answers: { choice: 'First' } })).toBe(true)
  await setImmediate()
  expect(r.wire().at(-1)).toEqual({ id: 'question-id', result: { answers: { choice: { answers: ['First'] } } } })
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
  expect(r.events.filter(e => e.type === 'turn.end')).toHaveLength(0)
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
  expect(r.events.map(event => event.type)).toEqual(['init', 'exit'])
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
