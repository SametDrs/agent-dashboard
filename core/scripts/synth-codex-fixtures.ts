// Writes the SYNTHETIC Codex app-server turn fixtures (the real account had no credits left when the probe ran,
// see docs/superpowers/research/2026-11-30-codex-app-server-probe.md). Handshake lines are copied from the real,
// redacted recordings; the turn part is built from the generated 0.172.0 types and marked "synthetic": true.
// Usage: npx tsx core/scripts/synth-codex-fixtures.ts   (re-record with the probe once quota is back)
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ThreadItem } from '../src/providers/codex/generated/v2/ThreadItem'
import type { Turn } from '../src/providers/codex/generated/v2/Turn'
import type { ThreadTokenUsage } from '../src/providers/codex/generated/v2/ThreadTokenUsage'

type Line = { dir: 'in' | 'out' | 'note'; msg?: Record<string, unknown>; synthetic?: boolean; text?: string }

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'codex-app-server')
const read = (f: string): Line[] =>
  readFileSync(path.join(dir, f), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Line)
    .filter((l) => l.dir !== 'note')

const PREFIX = '00000000-0000-4000-8000-'
let counter = 100
const id = (): string => PREFIX + String(++counter).padStart(12, '0')
const CWD = 'C:/work/demo'
let t = 1796048600000

function make(base: Line[], note: string, tail: (threadId: string, nextReq: () => number) => Line[]): Line[] {
  const startResp = base.find((l) => l.dir === 'out' && (l.msg as any)?.result?.thread?.id)
  const threadId = (startResp!.msg as any).result.thread.id as string
  let req = (Math.max(...base.map((l) => Number((l.msg as any)?.id ?? 0))) || 0) + 1
  return [{ dir: 'note', synthetic: true, text: note }, ...base, ...tail(threadId, () => req++)]
}

const out = (method: string, params: unknown): Line => ({ dir: 'out', msg: { method, params, emittedAtMs: (t += 40) } })
const turnObj = (turnId: string, status: Turn['status'], extra: Partial<Turn> = {}): Turn => ({
  id: turnId,
  rootTurnId: turnId,
  items: [],
  itemsView: 'notLoaded',
  status,
  error: null,
  startedAt: null,
  completedAt: null,
  durationMs: null,
  ...extra,
})
const userMsg = (itemId: string, text: string): ThreadItem => ({ type: 'userMessage', id: itemId, clientId: null, content: [{ type: 'text', text, text_elements: [] }], startedAtMs: t, completedAtMs: t })
const usage: ThreadTokenUsage = {
  total: { totalTokens: 1500, inputTokens: 1200, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 100 },
  last: { totalTokens: 1500, inputTokens: 1200, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 100 },
  modelContextWindow: 258400,
}

function turnStart(rid: number, threadId: string, text: string): Line {
  return {
    dir: 'in',
    msg: { id: rid, method: 'turn/start', params: { threadId, input: [{ type: 'text', text, text_elements: [] }], model: 'gpt-6-luna', effort: 'low' } },
  }
}

/** turn/start response, thread active, turn/started, user message items. */
function open(rid: number, threadId: string, turnId: string, text: string): Line[] {
  const u = id()
  return [
    turnStart(rid, threadId, text),
    { dir: 'out', msg: { id: rid, result: { turn: turnObj(turnId, 'inProgress') } } },
    out('thread/status/changed', { threadId, status: { type: 'active', activeFlags: [] } }),
    out('turn/started', { threadId, turn: turnObj(turnId, 'inProgress', { startedAt: 1796048600 }) }),
    out('item/started', { item: userMsg(u, text), threadId, turnId, startedAtMs: t }),
    out('item/completed', { item: userMsg(u, text), threadId, turnId, completedAtMs: t }),
  ]
}

function agentReply(threadId: string, turnId: string, text: string): Line[] {
  const a = id()
  const item = (done: boolean): ThreadItem => ({ type: 'agentMessage', id: a, text: done ? text : '', phase: 'final_answer', memoryCitation: null, moderation: null, delivery: null, questions: null })
  const half = Math.ceil(text.length / 2)
  return [
    out('item/started', { item: item(false), threadId, turnId, startedAtMs: t }),
    out('item/agentMessage/delta', { threadId, turnId, itemId: a, delta: text.slice(0, half) }),
    out('item/agentMessage/delta', { threadId, turnId, itemId: a, delta: text.slice(half) }),
    out('item/completed', { item: item(true), threadId, turnId, completedAtMs: t }),
  ]
}

function close(threadId: string, turnId: string, status: Turn['status']): Line[] {
  return [
    out('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: usage }),
    out('thread/status/changed', { threadId, status: { type: 'idle' } }),
    out('turn/completed', { threadId, turn: turnObj(turnId, status, { startedAt: 1796048600, completedAt: 1796048603, durationMs: 3000 }) }),
  ]
}

const cmdItem = (itemId: string, command: string, status: 'inProgress' | 'completed' | 'declined' | 'failed', extra: Record<string, unknown> = {}): ThreadItem =>
  ({
    type: 'commandExecution',
    id: itemId,
    pluginId: null,
    scriptPath: null,
    command,
    cwd: CWD,
    processId: null,
    source: 'agent',
    status,
    commandActions: [{ type: 'unknown', command }],
    aggregatedOutput: null,
    exitCode: null,
    durationMs: null,
    ...extra,
  }) as ThreadItem

const approvalParams = (threadId: string, turnId: string, itemId: string, command: string): Record<string, unknown> => ({
  kind: 'command',
  threadId,
  turnId,
  itemId,
  startedAtMs: t,
  approvalId: null,
  environmentId: 'local',
  reason: null,
  command,
  cwd: CWD,
  commandActions: [{ type: 'unknown', command }],
})

const CMD = 'mkdir probe-out && echo hello > probe-out/a.txt'
const base = (() => {
  // everything before the (failed) real turn: initialize ... thread/start response
  const all = read('new-thread-error.ndjson')
  const i = all.findIndex((l) => l.dir === 'in' && (l.msg as any)?.method === 'turn/start')
  return all.slice(0, i)
})()
const resumeBase = read('resume-handshake.ndjson')

const files: Record<string, Line[]> = {}

files['new-thread'] = make(base, 'SYNTHETIC: handshake from the real recording, turn built from generated types', (th, next) => {
  const turnId = id()
  return [...open(next(), th, turnId, 'Reply with the single word ok. Do not use any tools.'), ...agentReply(th, turnId, 'ok'), ...close(th, turnId, 'completed')]
})

function commandApproval(decision: 'accept' | 'decline'): Line[] {
  return make(base, `SYNTHETIC: command approval, decision ${decision}`, (th, next) => {
    const turnId = id()
    const item = id()
    const srvReq = 0
    const declined = decision === 'decline'
    return [
      ...open(next(), th, turnId, `Run exactly this shell command once and then say done: ${CMD}`),
      out('item/started', { item: cmdItem(item, CMD, 'inProgress'), threadId: th, turnId, startedAtMs: t }),
      { dir: 'out', msg: { id: srvReq, method: 'item/commandExecution/requestApproval', params: approvalParams(th, turnId, item, CMD) } },
      { dir: 'in', msg: { id: srvReq, result: { decision } } },
      out('serverRequest/resolved', { threadId: th, requestId: srvReq }),
      ...(declined
        ? [out('item/completed', { item: cmdItem(item, CMD, 'declined'), threadId: th, turnId, completedAtMs: t })]
        : [
            out('item/commandExecution/outputDelta', { threadId: th, turnId, itemId: item, delta: '' }),
            out('item/completed', { item: cmdItem(item, CMD, 'completed', { aggregatedOutput: '', exitCode: 0, durationMs: 120 }), threadId: th, turnId, completedAtMs: t }),
          ]),
      ...agentReply(th, turnId, declined ? 'The command was declined.' : 'done'),
      ...close(th, turnId, 'completed'),
    ]
  })
}
files['command-approval-accept'] = commandApproval('accept')
files['command-approval-decline'] = commandApproval('decline')

files['file-change-approval'] = make(base, 'SYNTHETIC: fileChange approval (item/started carries the diff)', (th, next) => {
  const turnId = id()
  const item = id()
  const change = { path: `${CWD}/note.txt`, kind: { type: 'add' as const }, diff: 'hello\n' }
  const fc = (status: 'inProgress' | 'completed'): ThreadItem => ({ type: 'fileChange', id: item, changes: [change], status })
  return [
    ...open(next(), th, turnId, 'Create a file named note.txt containing the single line hello, using a file edit (apply_patch), not a shell command. Then say done.'),
    out('item/started', { item: fc('inProgress'), threadId: th, turnId, startedAtMs: t }),
    { dir: 'out', msg: { id: 0, method: 'item/fileChange/requestApproval', params: { threadId: th, turnId, itemId: item, startedAtMs: t, reason: null, grantRoot: null } } },
    { dir: 'in', msg: { id: 0, result: { decision: 'accept' } } },
    out('serverRequest/resolved', { threadId: th, requestId: 0 }),
    out('item/completed', { item: fc('completed'), threadId: th, turnId, completedAtMs: t }),
    ...agentReply(th, turnId, 'done'),
    ...close(th, turnId, 'completed'),
  ]
})

files['accept-for-session'] = make(base, 'SYNTHETIC: acceptForSession, the second identical command gets no prompt', (th, next) => {
  const turnId = id()
  const first = id()
  const second = id()
  const run = (item: string): Line[] => [
    out('item/started', { item: cmdItem(item, CMD, 'inProgress'), threadId: th, turnId, startedAtMs: t }),
    ...(item === first
      ? [
          { dir: 'out', msg: { id: 0, method: 'item/commandExecution/requestApproval', params: approvalParams(th, turnId, item, CMD) } } as Line,
          { dir: 'in', msg: { id: 0, result: { decision: 'acceptForSession' } } } as Line,
          out('serverRequest/resolved', { threadId: th, requestId: 0 }),
        ]
      : []),
    out('item/completed', { item: cmdItem(item, CMD, 'completed', { aggregatedOutput: '', exitCode: 0, durationMs: 90 }), threadId: th, turnId, completedAtMs: t }),
  ]
  return [...open(next(), th, turnId, `Run this exact shell command twice, as two separate tool calls, then say done: ${CMD}`), ...run(first), ...run(second), ...agentReply(th, turnId, 'done'), ...close(th, turnId, 'completed')]
})

files['interrupt'] = make(base, 'SYNTHETIC: interrupt while an approval is pending; turn/start during a turn steers it', (th, next) => {
  const turnId = id()
  const item = id()
  const startId = next()
  const steerId = next()
  const intId = next()
  return [
    ...open(startId, th, turnId, `Run exactly this shell command once and then say done: ${CMD}`),
    out('item/started', { item: cmdItem(item, CMD, 'inProgress'), threadId: th, turnId, startedAtMs: t }),
    { dir: 'out', msg: { id: 0, method: 'item/commandExecution/requestApproval', params: approvalParams(th, turnId, item, CMD) } },
    turnStart(steerId, th, 'Also mention the word banana.'),
    { dir: 'out', msg: { id: steerId, result: { turn: turnObj(turnId, 'inProgress') } } },
    { dir: 'in', msg: { id: intId, method: 'turn/interrupt', params: { threadId: th, turnId } } },
    { dir: 'out', msg: { id: intId, result: {} } },
    out('serverRequest/resolved', { threadId: th, requestId: 0 }),
    out('item/completed', { item: cmdItem(item, CMD, 'declined'), threadId: th, turnId, completedAtMs: t }),
    out('thread/status/changed', { threadId: th, status: { type: 'idle' } }),
    out('turn/completed', { threadId: th, turn: turnObj(turnId, 'interrupted', { startedAt: 1796048600, completedAt: 1796048602, durationMs: 2000 }) }),
  ]
})

files['resume'] = make(resumeBase, 'SYNTHETIC turn after a REAL thread/resume handshake (excludeTurns: true, no replayed items)', (th, next) => {
  const turnId = id()
  return [...open(next(), th, turnId, 'Reply with the single word again. Do not use any tools.'), ...agentReply(th, turnId, 'again'), ...close(th, turnId, 'completed')]
})

for (const [name, lines] of Object.entries(files)) {
  const first = { ...lines[0]! }
  first.synthetic = true
  const body = [first, ...lines.slice(1)].map((l) => JSON.stringify(l)).join('\n') + '\n'
  writeFileSync(path.join(dir, `${name}.ndjson`), body)
  console.log(`${name}.ndjson ${lines.length} lines (synthetic)`)
}
