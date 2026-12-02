import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseCodexOut } from '../src/providers/codex/protocol'

const dir = join(__dirname, 'fixtures', 'codex-app-server')
const consumed = new Set([
  'turn/started', 'turn/completed', 'item/started', 'item/completed', 'item/agentMessage/delta',
  'thread/tokenUsage/updated', 'serverRequest/resolved', 'error',
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
])

it.each(readdirSync(dir).filter(name => name.endsWith('.ndjson')))('parses every output in %s', name => {
  const lines = readFileSync(join(dir, name), 'utf8').trim().split('\n')
  for (const [index, line] of lines.entries()) {
    const { dir, msg, raw } = JSON.parse(line)
    if (dir !== 'out') continue
    const result = parseCodexOut(msg === undefined ? raw : JSON.stringify(msg))
    const kind = msg.method === undefined ? 'response'
      : !consumed.has(msg.method) ? 'unknown' : msg.id === undefined ? 'notification' : 'request'
    expect(result.kind, `${name}:${index + 1}`).toBe(kind)
  }
})

it('distinguishes unknown methods from malformed known messages and invalid envelopes', () => {
  expect(parseCodexOut('{"method":"future/method","params":{}}')).toMatchObject({ kind: 'unknown', method: 'future/method' })
  expect(parseCodexOut('{"id":"x","method":"future/request","params":{}}')).toMatchObject({ kind: 'unknown', method: 'future/request' })
  expect(parseCodexOut('{"method":"item/agentMessage/delta","params":{}}').kind).toBe('invalid')
  expect(parseCodexOut('{"id":1,"result":{},"error":{"code":-32600,"message":"invalid"}}').kind).toBe('invalid')
  expect(parseCodexOut('{broken').kind).toBe('invalid')
})

it('keeps the error message inside a failed turn completion', () => {
  const turn = { id: 'turn', status: 'failed', durationMs: null, error: { message: 'Turn failed' } }
  const params = { threadId: 'thread', turn }
  expect(parseCodexOut(JSON.stringify({ method: 'turn/completed', params }))).toMatchObject({
    kind: 'notification', method: 'turn/completed', params,
  })
})
