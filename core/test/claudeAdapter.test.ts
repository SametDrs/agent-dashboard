import { ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanClaudeMcpConfigs, createClaudeAdapter, CLOSE_KILL_MS } from '../src/providers/claude/adapter'
import * as processTree from '../src/providers/processTree'
import type { AdapterEvent, ProviderSession, StartOptions } from '../src/providers/types'

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, unlink: vi.fn(actual.unlink) }
})

const fake = join(__dirname, 'helpers', 'fakeClaude.mjs')
const fixtures = join(__dirname, 'fixtures', 'claude-stream')
const SID = '11111111-2222-4333-8444-555555555555'
const T = 20_000

function mockTreeKillWithChildKill() {
  const track = vi.spyOn(processTree, 'trackProcessTree').mockImplementation(() => {})
  const kill = vi.spyOn(processTree, 'killProcessTree').mockImplementation((child, done) => {
    let delivered: boolean
    try { delivered = child.kill('SIGKILL') }
    catch (error) { done(error as Error, false); return }
    done(null, delivered)
  })
  return () => { track.mockRestore(); kill.mockRestore() }
}

type FixLine = { dir: string; msg?: any; raw?: string; code?: number }
function load(name: string): FixLine[] {
  return readFileSync(join(fixtures, name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}
/** The `in` control_response bodies (host -> CLI) recorded in a fixture. */
function recordedAnswers(name: string): any[] {
  return load(name)
    .filter((l) => l.dir === 'in' && l.msg.type === 'control_response')
    .map((l) => l.msg.response.response)
}

const tmpDirs: string[] = []
const sessions: ProviderSession[] = []
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map((s) => s.close()))
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ad-claude-'))
  tmpDirs.push(d)
  return d
}

interface Run {
  session: ProviderSession
  events: AdapterEvent[]
  logs: string[]
  reportPath: string
  next<K extends AdapterEvent['type']>(type: K, pred?: (e: Extract<AdapterEvent, { type: K }>) => boolean): Promise<Extract<AdapterEvent, { type: K }>>
  exited: Promise<Extract<AdapterEvent, { type: 'exit' }>>
  report(): { head: { argv: string[]; cwd: string; env: Record<string, string | null> }; stdin: any[] }
}

function run(
  fixture: string,
  opts: Partial<StartOptions> = {},
  fakeArgs: string[] = [],
  adapterOpts: { killDelayMs?: number; controlTimeoutMs?: number; killFallbackMs?: number } = {},
): Run {
  const dir = tmp()
  const reportPath = join(dir, 'report.ndjson')
  const logs: string[] = []
  const adapter = createClaudeAdapter(
    { command: process.execPath, prefixArgs: [fake, '--fixture', isAbsolute(fixture) ? fixture : join(fixtures, fixture), '--report', reportPath, ...fakeArgs] },
    { log: (m) => logs.push(m), mcpTempDir: join(dir, 'mcp'), ...adapterOpts },
  )
  const events: AdapterEvent[] = []
  const waiters: { type: string; pred?: (e: any) => boolean; resolve: (e: any) => void }[] = []
  const start: StartOptions = { cwd: dir, model: null, effort: null, permissionMode: 'ask', sessionId: SID, resume: false, ...opts }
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
    reportPath,
    next,
    exited: next('exit'),
    report() {
      const lines = readFileSync(reportPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      return { head: lines[0], stdin: lines.slice(1).map((l) => JSON.parse(l.stdin)) }
    },
  }
}

const userText = (name: string): string => load(name).find((l) => l.dir === 'in' && l.msg.type === 'user')!.msg.message.content
const controlResponses = (stdin: any[]) => stdin.filter((m) => m.type === 'control_response')

const dashboardMcp = { name: 'agent_dashboard_0123456789abcdef01234567',
  url: 'http://127.0.0.1:1234/mcp/synthetic', bearerToken: 'synthetic-dashboard-test-value-0001' }

it('injects only on verified parent paths', { timeout: T }, async () => {
  for (const resume of [false, true]) {
    const parent = run('session-mcp.ndjson', { resume, mcp: dashboardMcp, disableNativeSubagents: true })
    await parent.next('init')
    const { argv } = parent.report().head
    expect(argv).not.toContain('--strict-mcp-config')
    expect(argv.join(' ')).not.toContain(dashboardMcp.bearerToken)
    const index = argv.indexOf('--mcp-config')
    expect(index).toBeGreaterThan(-1)
    const config = argv[index + 1]
    expect(config.startsWith(join(parent.report().head.cwd, 'mcp'))).toBe(true)
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ mcpServers: {
      [dashboardMcp.name]: { type: 'http', url: dashboardMcp.url, headers: { Authorization: `Bearer ${dashboardMcp.bearerToken}` } },
    } })
    if (process.platform !== 'win32') expect(statSync(config).mode & 0o777).toBe(0o600)
    expect(argv).toEqual(expect.arrayContaining(['--disallowedTools', 'Task,Agent']))
    parent.session.send('first')
    const foreign = await parent.next('approval.request', e => e.ask.id === 'foreign')
    parent.session.respond(foreign.ask.id, { decision: 'deny' })
    const unlisted = await parent.next('approval.request', e => e.ask.id === 'unlisted')
    parent.session.respond(unlisted.ask.id, { decision: 'deny' })
    await parent.next('turn.end')
    expect(parent.events.filter(e => e.type === 'approval.request').map(e => e.ask.id)).toEqual(['foreign', 'unlisted'])
    for (const id of ['dashboard', 'dashboard-bare']) {
      expect(controlResponses(parent.report().stdin).find(m => m.response.request_id === id)?.response.response)
        .toEqual({ behavior: 'allow', updatedInput: {} })
    }
    parent.session.send('second')
    await vi.waitFor(() => expect(parent.events.filter(e => e.type === 'turn.end')).toHaveLength(2))
    await parent.session.close()
    expect((await parent.exited).stderrTail).toContain('[redacted]')
    expect(JSON.stringify({ events: parent.events, logs: parent.logs })).not.toContain(dashboardMcp.bearerToken)
    expect(existsSync(config)).toBe(false)
  }
  const child = run('new-session.ndjson')
  await child.next('init')
  expect(child.report().head.argv).not.toContain('--mcp-config')
})

it('removes a private MCP config when forced to kill Claude', { timeout: T }, async () => {
  const restore = mockTreeKillWithChildKill()
  try {
    const r = run('session-mcp.ndjson', { mcp: dashboardMcp }, ['--ignore-eof'], { killDelayMs: 10 })
    await r.next('init')
    const { argv } = r.report().head
    const path = argv[argv.indexOf('--mcp-config') + 1]
    const root = dirname(dirname(path))
    await cleanClaudeMcpConfigs(process.platform === 'win32' ? root.toUpperCase() : root)
    expect(existsSync(path)).toBe(true)
    await r.session.close()
    expect(existsSync(path)).toBe(false)
  } finally {
    restore()
  }
})

it('removes the private Claude config after a synchronous spawn failure', { timeout: T }, async () => {
  vi.mocked(spawn).mockImplementationOnce(() => { throw new Error('synthetic launch failure') })
  const r = run('session-mcp.ndjson', { mcp: dashboardMcp })
  await Promise.all([
    expect(r.session.setModel('haiku')).rejects.toThrow('synthetic launch failure'),
    expect(r.session.setPermissionMode('acceptEdits')).rejects.toThrow('synthetic launch failure'),
  ])
  expect(await r.exited).toMatchObject({ code: null, stderrTail: 'synthetic launch failure' })
  expect(readdirSync(join(dirname(r.reportPath), 'mcp'))).toEqual([])
})

it('queues Claude controls until MCP launch is ready', { timeout: T }, async () => {
  const r = run('set-model.ndjson', { mcp: dashboardMcp })
  await Promise.all([
    r.session.setModel('haiku'),
    r.session.setModel('sonnet'),
    r.session.setPermissionMode('acceptEdits'),
  ])
  expect(await r.next('mode')).toMatchObject({ permissionMode: 'acceptEdits' })
})

it('can stop a queued Claude prompt while preparing the MCP config', { timeout: T }, async () => {
  const r = run('session-mcp.ndjson', { mcp: dashboardMcp })
  expect(r.session.send('cancel before launch')).toBe(true)
  await r.session.interrupt()
  expect(await r.next('turn.end')).toMatchObject({ interrupted: true, ok: false })
  await r.next('init')
  await r.session.close()
  expect(r.report().stdin.some(msg => msg.type === 'user')).toBe(false)
})

it('retries EBUSY and EPERM when removing a Claude config', { timeout: T }, async () => {
  const r = run('session-mcp.ndjson', { mcp: dashboardMcp })
  await r.next('init')
  const { argv } = r.report().head
  const path = argv[argv.indexOf('--mcp-config') + 1]
  const remove = vi.mocked(unlink).mockClear()
    .mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'EBUSY' }))
    .mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'EPERM' }))
  try {
    await r.session.close()
    expect(remove.mock.calls).toEqual([[path], [path], [path]])
    expect(existsSync(path)).toBe(false)
  } finally {
    remove.mockRestore()
  }
})

it('bootstrap instructions ride the first normal prompt without a second turn', { timeout: T }, async () => {
  for (const resume of [false, true]) {
    const r = run('session-mcp.ndjson', { resume, sessionInstructions: 'Test session instructions.' })
    await r.next('init')
    const { argv } = r.report().head
    if (resume) expect(argv).not.toContain('--append-system-prompt')
    else expect(argv[argv.indexOf('--append-system-prompt') + 1]).toBe('Test session instructions.')
    expect(r.session.send('capture', { handoff: true })).toBe(false)
    r.session.send('first')
    const dashboard = await r.next('approval.request', e => e.ask.id === 'dashboard')
    const foreign = await r.next('approval.request', e => e.ask.id === 'foreign')
    const bare = await r.next('approval.request', e => e.ask.id === 'dashboard-bare')
    const unlisted = await r.next('approval.request', e => e.ask.id === 'unlisted')
    r.session.respond(dashboard.ask.id, { decision: 'deny' })
    r.session.respond(foreign.ask.id, { decision: 'deny' })
    r.session.respond(bare.ask.id, { decision: 'deny' })
    r.session.respond(unlisted.ask.id, { decision: 'deny' })
    await r.next('turn.end')
    r.session.send('second')
    await vi.waitFor(() => expect(r.events.filter(e => e.type === 'turn.end')).toHaveLength(2))
    const texts = r.report().stdin.filter(m => m.type === 'user').map(m => m.message.content)
    expect(texts).toEqual([resume ? expect.stringMatching(/Test session instructions\.[\s\S]+first$/) : 'first', 'second'])
  }
})

describe('claude adapter: spawn', () => {
  it('start args (new session)', { timeout: T }, async () => {
    const r = run('new-session.ndjson')
    await r.next('init')
    await r.session.close()
    const argv = r.report().head.argv
    const i = argv.indexOf('-p')
    expect(i).toBeGreaterThan(0)
    expect(argv.slice(i, i + 13)).toEqual([
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio',
      '--permission-mode', 'manual',
    ])
    expect(argv).toContain('--session-id')
    expect(argv[argv.indexOf('--session-id') + 1]).toBe(SID)
    expect(argv).not.toContain('--resume')
    expect(argv).not.toContain('--model')
    expect(argv).not.toContain('--effort')
  })

  it('start args (resume, model, effort, permission modes)', { timeout: T }, async () => {
    const modes = { ask: 'manual', acceptEdits: 'acceptEdits', plan: 'plan', bypass: 'bypassPermissions' } as const
    for (const [mode, wire] of Object.entries(modes)) {
      const r = run('resume.ndjson', { resume: true, model: 'haiku', effort: 'low', permissionMode: mode as keyof typeof modes })
      await r.next('init')
      await r.session.close()
      const argv = r.report().head.argv
      expect(argv[argv.indexOf('--permission-mode') + 1]).toBe(wire)
      expect(argv[argv.indexOf('--resume') + 1]).toBe(SID)
      expect(argv).not.toContain('--session-id')
      expect(argv[argv.indexOf('--model') + 1]).toBe('haiku')
      expect(argv[argv.indexOf('--effort') + 1]).toBe('low')
    }
  })

  it('rejects option values that could be read as flags', () => {
    const adapter = createClaudeAdapter({ command: process.execPath, prefixArgs: [fake] }, { log: () => {} })
    const base: StartOptions = { cwd: tmpdir(), model: null, effort: null, permissionMode: 'ask', sessionId: SID, resume: false }
    expect(() => adapter.start({ ...base, sessionId: '--dangerously-skip-permissions' }, () => {})).toThrow()
    expect(() => adapter.start({ ...base, model: '--x' }, () => {})).toThrow()
    expect(() => adapter.start({ ...base, effort: 'turbo' }, () => {})).toThrow()
    expect(() => adapter.start({ ...base, permissionMode: 'auto' as any }, () => {})).toThrow()
  })

  it('cwd with spaces and Turkish letters', { timeout: T }, async () => {
    const cwd = join(tmp(), 'ç ş ğ dir')
    mkdirSync(cwd)
    const r = run('new-session.ndjson', { cwd })
    await r.next('init')
    await r.session.close()
    expect(resolve(r.report().head.cwd).toLowerCase()).toBe(resolve(cwd).toLowerCase())
  })

  it('child env drops CLAUDECODE, CLAUDE_CODE_ENTRYPOINT and ELECTRON_RUN_AS_NODE', { timeout: T }, async () => {
    const keys = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE'] as const
    const saved = keys.map((k) => process.env[k])
    for (const k of keys) process.env[k] = '1'
    try {
      const r = run('new-session.ndjson')
      await r.next('init')
      await r.session.close()
      expect(r.report().head.env).toEqual({ CLAUDECODE: null, CLAUDE_CODE_ENTRYPOINT: null, ELECTRON_RUN_AS_NODE: null })
    } finally {
      keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])))
    }
  })

  it('missing binary gives exit with code null and does not throw', { timeout: T }, async () => {
    const adapter = createClaudeAdapter({ command: join(tmp(), 'no-such-claude.exe'), prefixArgs: [] }, { log: () => {} })
    const events: AdapterEvent[] = []
    const exited = new Promise<AdapterEvent>((res) =>
      sessions.push(
        adapter.start({ cwd: tmpdir(), model: null, effort: null, permissionMode: 'ask', sessionId: SID, resume: false }, (e) => {
          events.push(e)
          if (e.type === 'exit') res(e)
        }),
      ),
    )
    const s = sessions[sessions.length - 1]
    expect(() => s.send('hi')).not.toThrow()
    await expect(s.setModel('haiku')).rejects.toThrow()
    expect(await exited).toMatchObject({ type: 'exit', code: null })
    expect(events.filter((e) => e.type === 'exit')).toHaveLength(1)
  })
})

describe('claude adapter: stream', () => {
  it('declines live capture because a result without message_start cannot be attributed', { timeout: T }, async () => {
    const r = run('new-session.ndjson')
    await r.next('init')
    expect(r.session.send('handoff summary', { handoff: true })).toBe(false)
    expect(r.session.send(userText('new-session.ndjson'))).toBe(true)
    expect(await r.next('turn.end')).toMatchObject({ ok: true })
    expect(r.events.some(e => e.type === 'turn.start')).toBe(false)
    expect(r.report().stdin.filter(msg => msg.type === 'user')).toHaveLength(1)
  })

  it('emits init, deltas, assistant, turn.end for new-session.ndjson', { timeout: T }, async () => {
    // --keep-session-id: the fixture's own session_id differs from SID (a deliberate fork signal)
    const r = run('new-session.ndjson', {}, ['--keep-session-id'])
    const init = await r.next('init')
    expect(init.nativeId).toBe(SID)
    expect(init.model).toBeNull()
    expect(init.models.length).toBeGreaterThan(0)
    expect(init.models.find((m) => m.value === 'haiku')).toEqual({
      value: 'haiku', label: 'Haiku 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    })
    r.session.send(userText('new-session.ndjson'))
    const end = await r.next('turn.end')
    expect(end).toMatchObject({ ok: true, interrupted: false })
    expect(typeof end.durationMs).toBe('number')
    expect(typeof end.costUsd).toBe('number')
    const deltas = r.events.filter((e) => e.type === 'delta').map((e) => (e as any).text).join('')
    expect(deltas).toBe('ok')
    expect(r.events.filter((e) => e.type === 'assistant')).toEqual([{ type: 'assistant', text: 'ok' }])
    // system/init carries the fixture's session id, which differs from SID: init is emitted again (fork signal).
    const inits = r.events.filter((e) => e.type === 'init') as Extract<AdapterEvent, { type: 'init' }>[]
    expect(inits.map((e) => e.nativeId)).toEqual([SID, '00000000-0000-4000-8000-000000000004'])
    expect(inits[1].model).toBe('claude-haiku-5-5')
    expect(inits[1].models).toEqual(init.models)
    const order = r.events.map((e) => e.type).filter((t) => t !== 'delta')
    expect(order.indexOf('assistant')).toBeLessThan(order.indexOf('turn.end'))
    await r.session.close()
    expect((await r.exited).code).toBe(0)
  })

  it('tool.call and tool.result from approval-allow.ndjson', { timeout: T }, async () => {
    const r = run('approval-allow.ndjson')
    await r.next('init')
    r.session.send(userText('approval-allow.ndjson'))
    const req = await r.next('approval.request')
    expect(r.session.respond(req.ask.id, { decision: 'allow' })).toBe(true)
    await r.next('turn.end')
    const call = r.events.find((e) => e.type === 'tool.call') as Extract<AdapterEvent, { type: 'tool.call' }>
    expect(call).toMatchObject({ name: 'Write', toolUseId: req.ask.toolUseId })
    const res = r.events.find((e) => e.type === 'tool.result') as Extract<AdapterEvent, { type: 'tool.result' }>
    expect(res).toMatchObject({ toolUseId: call.toolUseId, ok: true })
    expect(res.text).toContain('File created successfully')
  })

  it('garbage lines are skipped', { timeout: T }, async () => {
    const r = run('new-session.ndjson', {}, ['--garbage'])
    await r.next('init')
    r.session.send(userText('new-session.ndjson'))
    expect(await r.next('turn.end')).toMatchObject({ ok: true })
    expect(r.events.filter((e) => e.type === 'assistant')).toEqual([{ type: 'assistant', text: 'ok' }])
    expect(r.logs.some((l) => l.includes('non-JSON'))).toBe(true)
    // unknown types (fake_argv, system/thinking_tokens) are logged once per distinct type
    expect(r.logs.filter((l) => l.includes('thinking_tokens'))).toHaveLength(1)
    expect(r.logs.filter((l) => l.includes('fake_argv'))).toHaveLength(1)
  })
})

describe('claude adapter: approvals', () => {
  it('approval round-trip: exactly one control_response', { timeout: T }, async () => {
    const r = run('approval-allow.ndjson')
    await r.next('init')
    r.session.send(userText('approval-allow.ndjson'))
    const { ask } = await r.next('approval.request')
    expect(ask).toMatchObject({
      id: '00000000-0000-4000-8000-000000000038',
      tool: 'Write',
      kind: 'tool',
      toolUseId: 'toolu_01FYQQbKuQwkBWS9dCwBNn8S',
      canAllowSession: true,
    })
    expect(r.session.respond(ask.id, { decision: 'allow' })).toBe(true)
    expect(r.session.respond(ask.id, { decision: 'allow' })).toBe(false)
    expect(r.session.respond(ask.id, { decision: 'deny' })).toBe(false)
    expect(r.session.respond('no-such-id', { decision: 'allow' })).toBe(false)
    await r.next('turn.end')
    await r.session.close()
    const responses = controlResponses(r.report().stdin)
    expect(responses).toHaveLength(1)
    expect(responses[0].response).toMatchObject({ subtype: 'success', request_id: ask.id })
    expect(responses[0].response.response).toEqual(recordedAnswers('approval-allow.ndjson')[0])
    expect(responses[0].response.response).toEqual({ behavior: 'allow', updatedInput: ask.input })
  })

  it('deny writes behavior deny with message', { timeout: T }, async () => {
    const r = run('approval-deny.ndjson')
    await r.next('init')
    r.session.send(userText('approval-deny.ndjson'))
    const { ask } = await r.next('approval.request')
    expect(r.session.respond(ask.id, { decision: 'deny', message: 'Denied by probe' })).toBe(true)
    const res = await r.next('tool.result')
    expect(res.ok).toBe(false)
    await r.next('turn.end')
    await r.session.close()
    const responses = controlResponses(r.report().stdin)
    expect(responses).toHaveLength(1)
    expect(responses[0].response.response).toEqual(recordedAnswers('approval-deny.ndjson')[0])
  })

  it('allowSession sends the session-scoped permission update', { timeout: T }, async () => {
    const r = run('allow-session.ndjson')
    await r.next('init')
    r.session.send(userText('allow-session.ndjson'))
    const { ask } = await r.next('approval.request')
    expect(ask.canAllowSession).toBe(true)
    expect(r.session.respond(ask.id, { decision: 'allowSession' })).toBe(true)
    await r.next('turn.end')
    expect(r.events.filter((e) => e.type === 'approval.request')).toHaveLength(1)
    await r.session.close()
    const responses = controlResponses(r.report().stdin)
    expect(responses).toHaveLength(1)
    expect(responses[0].response.response).toEqual(recordedAnswers('allow-session.ndjson')[0])
    expect(responses[0].response.response.updatedPermissions).toEqual([
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
    ])
  })

  it('AskUserQuestion answer', { timeout: T }, async () => {
    const r = run('ask-question.ndjson')
    await r.next('init')
    r.session.send(userText('ask-question.ndjson'))
    const { ask } = await r.next('approval.request')
    expect(ask).toMatchObject({ kind: 'question', tool: 'AskUserQuestion', canAllowSession: false })
    const recorded = recordedAnswers('ask-question.ndjson')[0]
    // a malformed answer is refused and the question stays pending
    expect(r.session.respond(ask.id, { decision: 'answer', answers: { q: 1 as any } })).toBe(false)
    expect(r.session.respond(ask.id, { decision: 'answer', answers: recorded.updatedInput.answers })).toBe(true)
    expect(r.session.respond(ask.id, { decision: 'answer', answers: recorded.updatedInput.answers })).toBe(false)
    await r.next('turn.end')
    await r.session.close()
    const responses = controlResponses(r.report().stdin)
    expect(responses).toHaveLength(1)
    expect(responses[0].response.response).toEqual(recorded)
  })

  it('ExitPlanMode is kind plan and allowed with its own input', { timeout: T }, async () => {
    const r = run('plan-exit.ndjson', { permissionMode: 'plan' })
    await r.next('init')
    r.session.send(userText('plan-exit.ndjson'))
    const first = await r.next('approval.request')
    expect(first.ask).toMatchObject({ kind: 'plan', tool: 'ExitPlanMode', canAllowSession: false })
    expect(r.session.respond(first.ask.id, { decision: 'allow' })).toBe(true)
    const second = await r.next('approval.request', (e) => e.ask.id !== first.ask.id)
    expect(second.ask.kind).toBe('tool')
    expect(r.session.respond(second.ask.id, { decision: 'allow' })).toBe(true)
    await r.next('turn.end')
    await r.session.close()
    expect(controlResponses(r.report().stdin).map((m) => m.response.response)).toEqual(recordedAnswers('plan-exit.ndjson'))
  })
})

describe('claude adapter: control', () => {
  it('interrupt resolves on the control response and turn.end has interrupted: true', { timeout: T }, async () => {
    const r = run('interrupt.ndjson')
    await r.next('init')
    r.session.send(userText('interrupt.ndjson'))
    await r.session.interrupt()
    const end = await r.next('turn.end')
    expect(end).toMatchObject({ ok: false, interrupted: true })
    const sent = r.report().stdin.filter((m) => m.type === 'control_request').map((m) => m.request.subtype)
    expect(sent).toEqual(['initialize', 'interrupt'])
    expect(r.report().stdin.every((m) => m.type !== 'control_request' || /^ad-\d+$/.test(m.request_id))).toBe(true)
  })

  it('setModel and setPermissionMode use the wire names', { timeout: T }, async () => {
    const r = run('set-model.ndjson')
    await r.next('init')
    await r.session.setModel('haiku')
    await r.session.setModel('sonnet')
    await r.session.setPermissionMode('acceptEdits')
    await r.session.setPermissionMode('ask')
    await r.session.close()
    const reqs = r.report().stdin.filter((m) => m.type === 'control_request').map((m) => m.request)
    expect(reqs).toEqual([
      { subtype: 'initialize' },
      { subtype: 'set_model', model: 'haiku' },
      { subtype: 'set_model', model: 'sonnet' },
      { subtype: 'set_permission_mode', mode: 'acceptEdits' },
      { subtype: 'set_permission_mode', mode: 'manual' },
    ])
  })

  it('a pending control request rejects on exit', { timeout: T }, async () => {
    const r = run('set-model.ndjson')
    await r.next('init')
    // set-model.ndjson expects set_model first; an interrupt is never answered
    const p = expect(r.session.interrupt()).rejects.toThrow()
    await r.session.close()
    await p
  })

  it('pending approvals are cleared on exit', { timeout: T }, async () => {
    const r = run('approval-allow.ndjson')
    await r.next('init')
    r.session.send(userText('approval-allow.ndjson'))
    const { ask } = await r.next('approval.request')
    await r.session.close()
    await r.exited
    expect(r.session.respond(ask.id, { decision: 'allow' })).toBe(false)
    expect(controlResponses(r.report().stdin)).toHaveLength(0)
  })

  it('exit mid-turn', { timeout: T }, async () => {
    const r = run('new-session.ndjson', {}, ['--exit-after', '3'])
    const exit = await r.exited
    expect(exit.code).toBe(3)
    expect(exit.stderrTail).toContain('boom')
    // writes after exit do not throw
    expect(() => r.session.send('late')).not.toThrow()
    await expect(r.session.interrupt()).rejects.toThrow()
    await r.session.close()
    expect(r.events.filter((e) => e.type === 'exit')).toHaveLength(1)
  })

  it('close() waits through the grace period when the CLI ignores EOF', { timeout: T }, async () => {
    expect(CLOSE_KILL_MS).toBe(3000)
    const r = run('new-session.ndjson', {}, ['--ignore-eof'], { killDelayMs: 300 })
    await r.next('init')
    const t0 = Date.now()
    await r.session.close()
    const elapsed = Date.now() - t0
    expect(elapsed).toBeGreaterThanOrEqual(250)
    const exit = await r.exited
    expect(exit.code === null || exit.code !== 0).toBe(true)
    // idempotent
    await r.session.close()
  })

  it('close() resolves promptly for a CLI that accepts EOF', { timeout: T }, async () => {
    const r = run('new-session.ndjson', {}, [], { killDelayMs: 10_000 })
    await r.next('init')
    const t0 = Date.now()
    await r.session.close()
    expect(Date.now() - t0).toBeLessThan(5_000)
    expect((await r.exited).code).toBe(0)
  })
})

// ---- synthetic fixtures (review findings) ----

const INIT_REQ = { dir: 'in', msg: { type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } } }
const INIT_RESP = { dir: 'out', msg: { type: 'control_response', response: { subtype: 'success', request_id: 'init-1', response: { models: [] } } } }
const USER = { dir: 'in', msg: { type: 'user', message: { role: 'user', content: 'x' } } }
const SYN_SID = '00000000-0000-4000-8000-000000000004'
const result = (isError: boolean, terminal: string) => ({
  dir: 'out',
  msg: { type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: isError, duration_ms: 1, session_id: SYN_SID, terminal_reason: terminal },
})
const canUse = (id: string, suggestions: unknown[] | undefined) => ({
  dir: 'out',
  msg: {
    type: 'control_request',
    request_id: id,
    request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'a.txt', content: 'hi' }, tool_use_id: 'toolu_x', ...(suggestions ? { permission_suggestions: suggestions } : {}) },
  },
})
const answered = (id: string) => ({ dir: 'in', msg: { type: 'control_response', response: { subtype: 'success', request_id: id } } })

function synthetic(lines: object[]): string {
  const f = join(tmp(), 'synthetic.ndjson')
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return f
}

const LOCAL = { type: 'addRules', rules: [{ toolName: 'Write' }], behavior: 'allow', destination: 'localSettings' }
const SESSION = { type: 'setMode', mode: 'acceptEdits', destination: 'session' }

describe('claude adapter: review hardening', () => {
  it('allowSession never forwards non-session suggestions', { timeout: T }, async () => {
    const f = synthetic([INIT_REQ, INIT_RESP, USER, canUse('req-1', [LOCAL]), answered('req-1'), canUse('req-2', [LOCAL, SESSION]), answered('req-2'), result(false, 'completed')])
    const r = run(f)
    await r.next('init')
    r.session.send('x')
    const a1 = await r.next('approval.request')
    expect(a1.ask.canAllowSession).toBe(false)
    expect(r.session.respond(a1.ask.id, { decision: 'allowSession' })).toBe(true)
    const a2 = await r.next('approval.request', (e) => e.ask.id === 'req-2')
    expect(a2.ask.canAllowSession).toBe(true)
    expect(r.session.respond(a2.ask.id, { decision: 'allowSession' })).toBe(true)
    await r.next('turn.end')
    await r.session.close()
    const bodies = controlResponses(r.report().stdin).map((m) => m.response.response)
    expect(bodies[0]).toEqual({ behavior: 'allow', updatedInput: { file_path: 'a.txt', content: 'hi' } })
    expect(bodies[1].updatedPermissions).toEqual([SESSION])
  })

  it('pending approvals are cleared when the turn ends', { timeout: T }, async () => {
    const f = synthetic([INIT_REQ, INIT_RESP, USER, canUse('req-1', [SESSION]), result(true, 'max_turns')])
    const r = run(f)
    await r.next('init')
    r.session.send('x')
    const { ask } = await r.next('approval.request')
    const end = await r.next('turn.end')
    expect(end.interrupted).toBe(false)
    expect(r.session.respond(ask.id, { decision: 'allow' })).toBe(false)
    await r.session.close()
    expect(controlResponses(r.report().stdin)).toHaveLength(0)
  })

  it('a rejected interrupt does not mark a later error result as interrupted', { timeout: T }, async () => {
    const f = synthetic([INIT_REQ, INIT_RESP, USER, result(true, 'max_turns')])
    const r = run(f, {}, [], { controlTimeoutMs: 150 })
    await r.next('init')
    // never answered by the fixture -> times out
    const p = r.session.interrupt()
    await expect(p).rejects.toThrow()
    // the interrupt line is still queued in the fake; the user line matches regardless
    r.session.send('x')
    expect(await r.next('turn.end')).toMatchObject({ ok: false, interrupted: false })
  })

  it('send after interrupt keeps the interrupt mark; any aborted_* terminal reason counts', { timeout: T }, async () => {
    const intReq = { dir: 'in', msg: { type: 'control_request', request_id: 'int-1', request: { subtype: 'interrupt' } } }
    const intResp = { dir: 'out', msg: { type: 'control_response', response: { subtype: 'success', request_id: 'int-1', response: {} } } }
    const user2 = { dir: 'in', msg: { type: 'user', message: { role: 'user', content: 'y' } } }
    const f = synthetic([INIT_REQ, INIT_RESP, USER, intReq, intResp, user2, result(true, 'other_error')])
    const r = run(f)
    await r.next('init')
    r.session.send('x')
    await r.session.interrupt()
    // a queued follow-up message must not erase the pending interrupt mark
    r.session.send('y')
    expect(await r.next('turn.end')).toMatchObject({ ok: false, interrupted: true })
  })

  it('an error result with terminal_reason aborted_* counts as interrupted without a request', { timeout: T }, async () => {
    const f = synthetic([INIT_REQ, INIT_RESP, USER, result(true, 'aborted_tools')])
    const r = run(f)
    await r.next('init')
    r.session.send('x')
    expect(await r.next('turn.end')).toMatchObject({ interrupted: true })
  })

  it('stderr tail never starts with a lone low surrogate', { timeout: T }, async () => {
    const f = synthetic([{ dir: 'err', raw: 'x' + '\u{1F600}'.repeat(1100) }])
    const r = run(f)
    await new Promise((res) => setTimeout(res, 300))
    await r.session.close()
    const tail = (await r.exited).stderrTail
    expect(tail.length).toBeGreaterThan(2000)
    const c = tail.charCodeAt(0)
    expect(c >= 0xdc00 && c <= 0xdfff).toBe(false)
  })

  it('exit is final: nothing is emitted or logged after it, even if a grandchild keeps stdout open', { timeout: T }, async () => {
    const r = run('new-session.ndjson', {}, ['--grandchild'])
    await r.next('init')
    const closed = r.session.close()
    const exit = await r.exited
    expect(exit.code).toBe(0)
    r.session.send('late')
    expect(r.session.respond('x', { decision: 'allow' })).toBe(false)
    await closed
    const evCount = r.events.length
    const logCount = r.logs.length
    // the grandchild writes a non-JSON line and a result line ~1.3 s after the fake exits
    await new Promise((res) => setTimeout(res, 1800))
    expect(r.events.length).toBe(evCount)
    expect(r.logs.slice(logCount)).toEqual([])
    expect(r.events[r.events.length - 1].type).toBe('exit')
  })

  it('a listener calling back into the session on exit gets no further events', { timeout: T }, async () => {
    const adapter = createClaudeAdapter(
      { command: process.execPath, prefixArgs: [fake, '--fixture', join(fixtures, 'new-session.ndjson'), '--exit-after', '1'] },
      { log: () => {} },
    )
    const events: AdapterEvent[] = []
    let s!: ProviderSession
    const done = new Promise<void>((res) => {
      s = adapter.start({ cwd: tmp(), model: null, effort: null, permissionMode: 'ask', sessionId: SID, resume: false }, (e) => {
        events.push(e)
        if (e.type === 'exit') {
          s.send('again')
          void s.close().then(() => res())
        }
      })
    })
    sessions.push(s)
    await done
    expect(events.map((e) => e.type)).toEqual(['exit'])
  })
})

describe('claude adapter: option validation', () => {
  it('rejects leading whitespace, dash and NUL in model and cwd', () => {
    const adapter = createClaudeAdapter({ command: process.execPath, prefixArgs: [fake] }, { log: () => {} })
    const base: StartOptions = { cwd: tmpdir(), model: null, effort: null, permissionMode: 'ask', sessionId: SID, resume: false }
    for (const model of [' --x', '\t-x', 'a\0b', ' haiku']) expect(() => adapter.start({ ...base, model }, () => {}), JSON.stringify(model)).toThrow()
    for (const cwd of [' ' + tmpdir(), '-x', tmpdir() + '\0']) expect(() => adapter.start({ ...base, cwd }, () => {}), JSON.stringify(cwd)).toThrow()
  })

  it('setModel rejects the same values', { timeout: T }, async () => {
    const r = run('set-model.ndjson')
    await r.next('init')
    for (const model of [' --x', 'a\0b', '-x']) await expect(r.session.setModel(model)).rejects.toThrow()
  })
})

// ---- review fixes, batch A ----

describe('claude adapter: review fixes A', () => {
  it('CLI-initiated permission mode changes are emitted as mode events (allowSession -> acceptEdits)', { timeout: T }, async () => {
    const r = run('allow-session.ndjson')
    await r.next('init')
    r.session.send(userText('allow-session.ndjson'))
    const { ask } = await r.next('approval.request')
    r.session.respond(ask.id, { decision: 'allowSession' })
    expect(await r.next('mode')).toEqual({ type: 'mode', permissionMode: 'acceptEdits' })
    await r.next('turn.end')
  })

  it('leaving plan mode after ExitPlanMode maps the wire default to ask', { timeout: T }, async () => {
    const r = run('plan-exit.ndjson', { permissionMode: 'plan' })
    await r.next('init')
    r.session.send(userText('plan-exit.ndjson'))
    const first = await r.next('approval.request')
    r.session.respond(first.ask.id, { decision: 'allow' })
    expect(await r.next('mode')).toEqual({ type: 'mode', permissionMode: 'ask' })
    const second = await r.next('approval.request', (e) => e.ask.id !== first.ask.id)
    r.session.respond(second.ask.id, { decision: 'allow' })
    await r.next('turn.end')
  })

  it('unknown wire permission modes are not emitted', { timeout: T }, async () => {
    const status = (mode: string) => ({ dir: 'out', msg: { type: 'system', subtype: 'status', status: null, permissionMode: mode, session_id: SYN_SID } })
    const f = synthetic([INIT_REQ, INIT_RESP, USER, status('someFutureMode'), status('bypassPermissions'), status('manual'), result(false, 'completed')])
    const r = run(f)
    await r.next('init')
    r.session.send('x')
    await r.next('turn.end')
    expect(r.events.filter((e) => e.type === 'mode')).toEqual([
      { type: 'mode', permissionMode: 'bypass' },
      { type: 'mode', permissionMode: 'ask' },
    ])
  })

  it('send reports false once the child exited', { timeout: T }, async () => {
    // (on Windows the grandchild does not reliably keep the pipes open, so the gap before `exit` is not asserted)
    const r = run('new-session.ndjson', {}, ['--exit-after', '1', '--grandchild'])
    await vi.waitFor(() => expect(r.session.send('late')).toBe(false), { timeout: 5000, interval: 5 })
    expect((await r.exited).code).toBe(3)
    expect(r.session.send('later')).toBe(false)
  })

  it('send returns true while the process is alive', { timeout: T }, async () => {
    const r = run('new-session.ndjson')
    await r.next('init')
    expect(r.session.send(userText('new-session.ndjson'))).toBe(true)
    await r.next('turn.end')
  })

  it('close() does not hang when kill() reports failure without an exit', { timeout: T }, async () => {
    const treeKill = mockTreeKillWithChildKill()
    const pids: number[] = []
    const kill = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (this: ChildProcess) {
      if (this.pid !== undefined) pids.push(this.pid)
      return false
    })
    try {
      const r = run('new-session.ndjson', {}, ['--ignore-eof'], { killDelayMs: 50 })
      await r.next('init')
      await r.session.close()
      expect((await r.exited).code).toBeNull()
    } finally {
      kill.mockRestore()
      treeKill()
      for (const pid of pids) try { process.kill(pid) } catch { /* gone */ }
    }
  })

  it('close() falls back to finishing when a delivered kill never produces an exit', { timeout: T }, async () => {
    const treeKill = mockTreeKillWithChildKill()
    const pids: number[] = []
    const kill = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (this: ChildProcess) {
      if (this.pid !== undefined) pids.push(this.pid)
      return true
    })
    try {
      const r = run('new-session.ndjson', {}, ['--ignore-eof'], { killDelayMs: 50, killFallbackMs: 200 })
      await r.next('init')
      const t0 = Date.now()
      await r.session.close()
      expect(Date.now() - t0).toBeGreaterThanOrEqual(200)
      expect((await r.exited).code).toBeNull()
    } finally {
      kill.mockRestore()
      treeKill()
      for (const pid of pids) try { process.kill(pid) } catch { /* gone */ }
    }
  })

  it('a known control request carrying a kind field is still handled', { timeout: T }, async () => {
    const req = canUse('req-1', undefined) as { dir: string; msg: Record<string, unknown> }
    const f = synthetic([INIT_REQ, INIT_RESP, USER, { ...req, msg: { ...req.msg, kind: 'unknown' } }, answered('req-1'), result(false, 'completed')])
    const r = run(f)
    await r.next('init')
    r.session.send('x')
    const { ask } = await r.next('approval.request')
    expect(ask.id).toBe('req-1')
    expect(r.session.respond(ask.id, { decision: 'allow' })).toBe(true)
    await r.next('turn.end')
  })

  it('a failed second interrupt keeps the mark of the first one', { timeout: T }, async () => {
    const intReq = { dir: 'in', msg: { type: 'control_request', request_id: 'int-1', request: { subtype: 'interrupt' } } }
    const intResp = { dir: 'out', msg: { type: 'control_response', response: { subtype: 'success', request_id: 'int-1', response: {} } } }
    const user2 = { dir: 'in', msg: { type: 'user', message: { role: 'user', content: 'y' } } }
    const f = synthetic([INIT_REQ, INIT_RESP, USER, intReq, intResp, user2, result(true, 'other_error')])
    const r = run(f, {}, [], { controlTimeoutMs: 300 })
    await r.next('init')
    r.session.send('x')
    await r.session.interrupt()
    // the fixture answers one interrupt only: the second one times out
    await expect(r.session.interrupt()).rejects.toThrow()
    r.session.send('y')
    expect(await r.next('turn.end')).toMatchObject({ ok: false, interrupted: true })
  })

  it('a forked session id that is not a UUID is not adopted', { timeout: T }, async () => {
    const init = { dir: 'out', msg: { type: 'system', subtype: 'init', session_id: 'not-a-uuid', model: 'claude-x', permissionMode: 'default', cwd: 'C:/w', tools: [] } }
    const f = synthetic([INIT_REQ, INIT_RESP, USER, init, result(false, 'completed')])
    const r = run(f, {}, ['--keep-session-id'])
    await r.next('init')
    r.session.send('x')
    await r.next('turn.end')
    const inits = r.events.filter((e) => e.type === 'init') as Extract<AdapterEvent, { type: 'init' }>[]
    expect(inits.map((e) => e.nativeId)).toEqual([SID, SID])
    expect(inits[1].model).toBe('claude-x')
    expect(r.logs.some((l) => l.includes('not a UUID'))).toBe(true)
  })
})

// ---- review fixes, batch A round 2 ----

describe('claude adapter: review fixes A round 2', () => {
  it('a set_permission_mode answer is reported as a mode event in wire order', { timeout: T }, async () => {
    const spm = { dir: 'in', msg: { type: 'control_request', request_id: 'spm-1', request: { subtype: 'set_permission_mode' } } }
    const status = { type: 'system', subtype: 'status', status: null, permissionMode: 'acceptEdits', session_id: SYN_SID }
    // ad-2: the adapter's id for its second control request (after initialize); both lines in one write
    const answer = { type: 'control_response', response: { subtype: 'success', request_id: 'ad-2', response: { mode: 'plan' } } }
    const spm2 = { dir: 'in', msg: { type: 'control_request', request_id: 'spm-2', request: { subtype: 'set_permission_mode' } } }
    const answer2 = { dir: 'out', msg: { type: 'control_response', response: { subtype: 'success', request_id: 'spm-2', response: { mode: 'default' } } } }
    const f = synthetic([INIT_REQ, INIT_RESP, spm, { dir: 'out', raw: JSON.stringify(answer) + '\n' + JSON.stringify(status) }, spm2, answer2])
    const r = run(f)
    await r.next('init')
    await r.session.setPermissionMode('plan')
    expect(r.events.filter((e) => e.type === 'mode')).toEqual([
      { type: 'mode', permissionMode: 'plan' },
      { type: 'mode', permissionMode: 'acceptEdits' },
    ])
    await r.session.setPermissionMode('ask')
    expect(r.events.filter((e) => e.type === 'mode').at(-1)).toEqual({ type: 'mode', permissionMode: 'ask' })
  })

  it('an exit after a delivered kill is not cut short by the kill fallback', { timeout: T }, async () => {
    const treeKill = mockTreeKillWithChildKill()
    const children: ChildProcess[] = []
    const kill = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (this: ChildProcess) {
      children.push(this)
      // the child reports its exit, but a grandchild keeps the pipes open: only the grace timer may end it
      setTimeout(() => this.emit('exit', 0, null), 20)
      return true
    })
    try {
      const r = run('new-session.ndjson', {}, ['--ignore-eof'], { killDelayMs: 20, killFallbackMs: 100 })
      await r.next('init')
      await r.session.close()
      expect((await r.exited).code).toBe(0)
      expect(r.logs.filter((l) => l.includes('no exit after kill'))).toEqual([])
    } finally {
      kill.mockRestore()
      treeKill()
      for (const c of children) try { process.kill(c.pid!) } catch { /* gone */ }
    }
  })

  it('a kill that throws ESRCH still lets close() finish', { timeout: T }, async () => {
    const treeKill = mockTreeKillWithChildKill()
    const pids: number[] = []
    const kill = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (this: ChildProcess) {
      if (this.pid !== undefined) pids.push(this.pid)
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
    })
    try {
      const r = run('new-session.ndjson', {}, ['--ignore-eof'], { killDelayMs: 20, killFallbackMs: 100 })
      await r.next('init')
      const closed = await Promise.race([r.session.close().then(() => true), new Promise((res) => setTimeout(() => res(false), 3000))])
      expect(closed).toBe(true)
      expect((await r.exited).code).toBeNull()
    } finally {
      kill.mockRestore()
      treeKill()
      for (const pid of pids) try { process.kill(pid) } catch { /* gone */ }
    }
  })
})

// ---- phase 3: provider-neutral interface ----

describe('claude adapter: phase 3', () => {
  it('reports its capabilities', () => {
    const adapter = createClaudeAdapter({ command: process.execPath, prefixArgs: [] })
    expect(adapter.capabilities).toEqual({
      permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'],
      liveModel: true, liveEffort: false, livePermissionMode: true, allowSession: true, chooseSessionId: true,
    })
    // Claude always gets its session id from the manager
    expect(() => adapter.start({ cwd: tmp(), model: null, effort: null, permissionMode: 'ask', sessionId: null, resume: false }, () => {})).toThrow(/UUID/)
  })

  it('control_cancel_request emits approval.cancelled', { timeout: T }, async () => {
    const cancel = (id: string) => ({ dir: 'out', msg: { type: 'control_cancel_request', request_id: id } })
    const second = { dir: 'in', msg: { type: 'user', message: { role: 'user', content: 'y' } } }
    const f = synthetic([INIT_REQ, INIT_RESP, USER, canUse('req-1', undefined), cancel('req-zz'), cancel('req-1'), second, result(false, 'completed')])
    const r = run(f)
    await r.next('init')
    r.session.send('x')
    const { ask } = await r.next('approval.request')
    expect(await r.next('approval.cancelled')).toEqual({ type: 'approval.cancelled', id: ask.id })
    // the CLI no longer waits for it: nothing is written
    expect(r.session.respond(ask.id, { decision: 'allow' })).toBe(false)
    r.session.send('y')
    await r.next('turn.end')
    await r.session.close()
    expect(r.events.filter((e) => e.type === 'approval.cancelled')).toHaveLength(1)
    expect(controlResponses(r.report().stdin).filter((m) => m.response.request_id === 'req-1')).toEqual([])
  })

  it('AskUserQuestion fills questions', { timeout: T }, async () => {
    const r = run('ask-question.ndjson')
    await r.next('init')
    r.session.send(userText('ask-question.ndjson'))
    const { ask } = await r.next('approval.request')
    const recorded = load('ask-question.ndjson').find((l) => l.dir === 'out' && l.msg.type === 'control_request' && l.msg.request.tool_name === 'AskUserQuestion')!
    const q = recorded.msg.request.input.questions[0]
    expect(ask.questions).toEqual([{
      id: q.question, header: q.header, question: q.question,
      options: q.options.map((o: { label: string; description: string }) => ({ label: o.label, description: o.description })),
      multiSelect: false, allowOther: true,
    }])
    // the answer keeps its phase 2 shape: answers[question id] = label
    expect(r.session.respond(ask.id, { decision: 'answer', answers: { [ask.questions![0].id]: q.options[0].label } })).toBe(true)
    await r.next('turn.end')
  })

  it('a tool approval has no questions', { timeout: T }, async () => {
    const f = synthetic([INIT_REQ, INIT_RESP, USER, canUse('req-1', undefined), answered('req-1'), result(false, 'completed')])
    const r = run(f)
    await r.next('init')
    r.session.send('x')
    const { ask } = await r.next('approval.request')
    expect(ask.questions).toBeUndefined()
    r.session.respond(ask.id, { decision: 'allow' })
    await r.next('turn.end')
  })
})

describe('claude adapter: native resume failure', () => {
  it.each([[true, 'No conversation found', true], [true, 'generic crash', false],
    [true, 'MCP session not found', false], [false, 'No conversation found', false]])(
    'classifies a failed exit with resume=%s and stderr=%s', { timeout: T }, async (resume, detail, classified) => {
      const r = run(synthetic([{ dir: 'err', raw: detail }, { dir: 'exit', code: 3 }]), { resume })
      await r.session.close()
      expect(await r.exited).toMatchObject({ code: 3 })
      expect(r.events.filter(e => e.type === 'notice')).toEqual(classified
        ? [{ type: 'notice', code: 'resumeFailed', cause: 'resume', detail: expect.stringContaining('No conversation found') }]
        : [])
      expect(r.events.at(-1)?.type).toBe('exit')
    },
  )

  it.each([true, false])('classifies an error result with resume=%s', { timeout: T }, async resume => {
    const r = run(synthetic([{ dir: 'out', msg: {
      type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Cannot resume this conversation'], session_id: SID,
    } }]), { resume })
    await r.next('turn.end')
    expect(r.events.filter(e => e.type === 'notice')).toEqual(resume
      ? [{ type: 'notice', code: 'resumeFailed', cause: 'resume', detail: expect.stringContaining('Cannot resume') }]
      : [])
    if (resume) {
      expect(await r.exited).toMatchObject({ type: 'exit' })
      expect(r.events.map(e => e.type)).toEqual(['turn.end', 'notice', 'exit'])
    }
  })

  it('classifies an error result without a session ID', { timeout: T }, async () => {
    const r = run(synthetic([{ dir: 'out', msg: {
      type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found'],
    } }, { dir: 'exit', code: 3 }]), { resume: true })
    expect(await r.next('turn.end')).toMatchObject({ ok: false })
    expect(await r.next('notice')).toMatchObject({ code: 'resumeFailed', cause: 'resume' })
    await r.exited
  })

  it('does not classify a missing executable as a failed native resume', { timeout: T }, async () => {
    const adapter = createClaudeAdapter({ command: join(tmp(), 'no-such-claude.exe'), prefixArgs: [] }, { log: () => {} })
    const events: AdapterEvent[] = []
    await new Promise<void>(resolve => {
      sessions.push(adapter.start({ cwd: tmp(), model: null, effort: null, permissionMode: 'ask', sessionId: SID, resume: true }, e => {
        events.push(e)
        if (e.type === 'exit') resolve()
      }))
    })
    expect(events).toEqual([expect.objectContaining({ type: 'exit', code: null })])
  })
})

it('recognizes an initialize RPC error that identifies a missing conversation', { timeout: T }, async () => {
  const r = run(synthetic([
    { dir: 'in', msg: { type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } } },
    { dir: 'out', msg: { type: 'control_response', response: {
      subtype: 'error', request_id: 'init', error: 'No conversation found',
    } } },
  ]), { resume: true })
  expect(await r.next('notice')).toEqual({
    type: 'notice', code: 'resumeFailed', cause: 'resume', detail: 'No conversation found',
  })
  expect(await r.exited).toMatchObject({ type: 'exit' })
})

it('does not emit a stale initialize event when the same stdout chunk rejects resume', { timeout: T }, async () => {
  const r = run(synthetic([
    { dir: 'in', msg: { type: 'control_request', request_id: 'ad-1', request: { subtype: 'initialize' } } },
    { dir: 'out', raw: [
      { type: 'control_response', response: { subtype: 'success', request_id: 'ad-1', response: {} } },
      { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found'], session_id: SID },
    ].map(row => JSON.stringify(row)).join('\n') },
  ]), { resume: true })
  await r.next('notice')
  await r.exited
  expect(r.events.map(e => e.type)).toEqual(['turn.end', 'notice', 'exit'])
})

it.each(['result', 'exit'] as const)('keeps resume detection pending after initialize on first prompt failure (%s)', { timeout: T }, async failure => {
  const r = run(synthetic([
    INIT_REQ,
    INIT_RESP,
    { dir: 'in', msg: { type: 'user' } },
    ...(failure === 'result' ? [{ dir: 'out', msg: {
      type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found'], session_id: SID,
    } }] : [{ dir: 'err', raw: 'No conversation found' }, { dir: 'exit', code: 1 }]),
  ]), { resume: true })
  expect((await r.next('init')).resumePending).toBe(true)
  expect(r.session.send('Run')).toBe(true)
  if (failure === 'result') expect(await r.next('turn.end')).toMatchObject({ ok: false })
  else {
    await vi.waitFor(() => expect(r.report().stdin.some(msg => msg.type === 'user')).toBe(true))
    await r.session.close()
    expect(await r.exited).toMatchObject({ code: 1, stderrTail: expect.stringContaining('No conversation found') })
  }
  await r.exited
  expect(r.events.filter(e => e.type === 'notice')).toEqual([
    { type: 'notice', code: 'resumeFailed', cause: 'resume', detail: expect.stringContaining('No conversation found') },
  ])
  expect(r.events.at(-1)?.type).toBe('exit')
})

it('clears resume detection after a successful turn.end', { timeout: T }, async () => {
  const r = run(synthetic([
    { dir: 'out', msg: { type: 'result', subtype: 'success', is_error: false, session_id: SID } },
    { dir: 'in', msg: { type: 'user' } },
    { dir: 'err', raw: 'No conversation found' },
    { dir: 'exit', code: 3 },
  ]), { resume: true })
  expect((await r.next('turn.end')).ok).toBe(true)
  expect(r.session.send('Run')).toBe(true)
  await vi.waitFor(() => expect(r.report().stdin.some(msg => msg.type === 'user')).toBe(true))
  await r.session.close()
  expect(await r.exited).toMatchObject({ code: 3, stderrTail: expect.stringContaining('No conversation found') })
  expect(r.events.filter(e => e.type === 'notice')).toEqual([])
})

it('does not classify a matching stderr exit after Claude confirmed the resumed conversation', { timeout: T }, async () => {
  const r = run(synthetic([
    { dir: 'out', msg: { type: 'system', subtype: 'init', session_id: SID, model: 'model', permissionMode: 'default', cwd: '/work', tools: [] } },
    { dir: 'err', raw: 'No conversation found' },
    { dir: 'exit', code: 3 },
  ]), { resume: true })
  expect((await r.next('init')).resumePending).toBeUndefined()
  await r.session.close()
  expect(r.events.filter(e => e.type === 'notice')).toEqual([])
})
