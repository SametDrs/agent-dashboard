import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgyAdapter } from '../src/providers/agy/adapter'
import { NeedsRestartError, type AdapterEvent, type ProviderSession, type StartOptions } from '../src/providers/types'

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
      id: '1',
      kind: 'tool',
      tool: 'execute',
      toolUseId: 'call_1',
      canAllowSession: false,
    })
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
    expect(cancelled).toEqual({ type: 'approval.cancelled', id: 'perm-9' })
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
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} } },
      { dir: 'out', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fresh' } } } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } } },
      { dir: 'exit', code: 0 },
    ])
    const r = run(fix, { resume: true, sessionId: SID })
    const init = await r.next('init')
    expect(init.nativeId).toBe(SID)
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
    expect(notice).toEqual({ type: 'notice', code: 'resumeFailed', detail: `Session not found: ${SID}` })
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
    expect(r.events.some((e) => e.type === 'turn.end')).toBe(false)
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
    await expect(rEffort.session.setEffort!('bogus')).rejects.toThrow(/Thinking level/)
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
    await r.next('turn.end')
    await r.session.close()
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
