import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  encodeControlRequest,
  encodeControlResponse,
  encodeUserMessage,
  isUnknown,
  parseClaudeLine,
  parseClaudeOut,
} from '../src/providers/claude/protocol'

const dir = join(__dirname, 'fixtures', 'claude-stream')
type Line = { dir: string; msg?: any }
function load(name: string): Line[] {
  return readFileSync(join(dir, name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}
const files = readdirSync(dir).filter((f) => f.endsWith('.ndjson'))
// Deliberately mapped to unknown, see the protocol.ts header.
const DELIBERATE_UNKNOWN = new Set(['system/thinking_tokens', 'system/permission_denied'])
const key = (m: any) => `${m.type}/${m.subtype ?? ''}`

describe('parseClaudeOut on recorded fixtures', () => {
  it('has fixtures', () => {
    expect(files.length).toBeGreaterThanOrEqual(9)
  })

  it('no known type becomes unknown; only the deliberate ones do', () => {
    const seenUnknown = new Set<string>()
    for (const f of files) {
      for (const l of load(f)) {
        if (l.dir !== 'out' || !l.msg) continue
        const r = parseClaudeOut(JSON.stringify(l.msg))
        if ('kind' in r && r.kind === 'unknown') seenUnknown.add(key(l.msg))
      }
    }
    for (const k of seenUnknown) expect(DELIBERATE_UNKNOWN.has(k), k).toBe(true)
  })

  it('extracts init, result, can_use_tool and the initialize models', () => {
    const lines = load('approval-allow.ndjson').filter((l) => l.dir === 'out')
    const init = parseClaudeOut(JSON.stringify(lines.find((l) => l.msg?.subtype === 'init')!.msg))
    expect(init).toMatchObject({ type: 'system', subtype: 'init', permissionMode: 'default' })
    const req = parseClaudeOut(JSON.stringify(lines.find((l) => l.msg?.type === 'control_request')!.msg))
    expect(req).toMatchObject({ type: 'control_request', request: { subtype: 'can_use_tool', tool_name: 'Write' } })
    const res = parseClaudeOut(JSON.stringify(lines.find((l) => l.msg?.type === 'result')!.msg))
    expect(res).toMatchObject({ type: 'result', subtype: 'success', is_error: false })
    const ns = load('new-session.ndjson').filter((l) => l.msg?.type === 'control_response')[0]
    const ir = parseClaudeOut(JSON.stringify(ns.msg)) as any
    expect(ir.response.subtype).toBe('success')
    expect(ir.response.response.models.length).toBeGreaterThan(0)
  })

  it('parses the interrupt result as an error result', () => {
    const l = load('interrupt.ndjson').find((x) => x.msg?.type === 'result')!
    expect(parseClaudeOut(JSON.stringify(l.msg))).toMatchObject({ subtype: 'error_during_execution', is_error: true })
  })

  it('unknown type and bad shapes are unknown, not errors', () => {
    expect(parseClaudeOut('{"type":"brand_new"}')).toMatchObject({ kind: 'unknown' })
    expect(parseClaudeOut('{"type":"result"}')).toMatchObject({ kind: 'unknown' })
    expect(parseClaudeOut('[1]')).toMatchObject({ kind: 'unknown' })
  })

  it('a known message with its own kind field stays known (tagged result)', () => {
    const line = JSON.stringify({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool' }, kind: 'unknown' })
    const tagged = parseClaudeLine(line)
    expect(tagged.known).toBe(true)
    expect(tagged.known && tagged.msg.type).toBe('control_request')
    expect(isUnknown(parseClaudeOut(line))).toBe(false)
    const unknown = parseClaudeLine('{"type":"brand_new","kind":"x"}')
    expect(unknown).toEqual({ known: false, raw: { type: 'brand_new', kind: 'x' } })
    expect(isUnknown(parseClaudeOut('{"type":"brand_new"}'))).toBe(true)
    expect(() => parseClaudeLine('not json')).toThrow(SyntaxError)
  })

  it('throws SyntaxError on non-JSON', () => {
    expect(() => parseClaudeOut('not json')).toThrow(SyntaxError)
  })

  it('ignores unknown content blocks', () => {
    const r = parseClaudeOut(
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm', content: [{ type: 'text', text: 'a' }, { type: 'future', x: 1 }] },
        parent_tool_use_id: null,
      }),
    ) as any
    expect(r.message.content).toEqual([{ type: 'text', text: 'a' }])
  })
})

describe('encoders', () => {
  it('encodeUserMessage matches the recorded in-lines', () => {
    for (const f of files) {
      for (const l of load(f)) {
        if (l.dir === 'in' && l.msg?.type === 'user') {
          expect(JSON.parse(encodeUserMessage(l.msg.message.content))).toEqual(l.msg)
        }
      }
    }
    expect(encodeUserMessage('hi').endsWith('\n')).toBe(true)
  })

  it('encodeControlRequest matches the recorded in-lines', () => {
    for (const f of files) {
      for (const l of load(f)) {
        if (l.dir === 'in' && l.msg?.type === 'control_request') {
          const s = encodeControlRequest(l.msg.request_id, l.msg.request)
          expect(s.endsWith('\n')).toBe(true)
          expect(JSON.parse(s)).toEqual(l.msg)
        }
      }
    }
  })

  it('encodeControlResponse matches every recorded in control_response', () => {
    let n = 0
    for (const f of files) {
      for (const l of load(f)) {
        if (l.dir === 'in' && l.msg?.type === 'control_response') {
          n++
          const s = encodeControlResponse(l.msg.response.request_id, l.msg.response.response)
          expect(s.endsWith('\n')).toBe(true)
          expect(JSON.parse(s)).toEqual(l.msg)
        }
      }
    }
    expect(n).toBeGreaterThan(3)
  })
})
