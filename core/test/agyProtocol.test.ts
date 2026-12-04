import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AGY_MODE_WIRE,
  extractDiffs,
  extractEfforts,
  extractModels,
  formatToolContent,
  parseInitializeResult,
  parsePromptResult,
  parseRequestPermission,
  parseSessionResult,
  parseSessionUpdate,
  parseSetConfigOptionResult,
  supportsLoad,
  supportsResume,
  WIRE_AGY_MODE,
} from '../src/providers/agy/protocol'

const dir = join(__dirname, 'fixtures', 'agy-acp')
type FixLine = { dir: string; msg?: any; raw?: string; code?: number }

function load(name: string): FixLine[] {
  return readFileSync(join(dir, name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}

const files = readdirSync(dir).filter((f) => f.endsWith('.ndjson'))

describe('agy ACP protocol on recorded fixtures', () => {
  it('has all recorded fixtures', () => {
    expect(files.length).toBeGreaterThanOrEqual(10)
  })

  it('every fixture parses cleanly with no unknown updates', () => {
    for (const f of files) {
      const lines = load(f)
      const methodsById = new Map<string | number, string>()
      for (const l of lines) {
        if (l.dir === 'in' && l.msg?.method && l.msg.id !== undefined) {
          methodsById.set(l.msg.id, l.msg.method)
          continue
        }
        if (l.dir !== 'out' || !l.msg) continue
        const msg = l.msg
        if (msg.method === 'session/update') {
          const parsed = parseSessionUpdate(msg.params)
          expect(parsed.known, `${f}: unknown update ${JSON.stringify(msg.params?.update?.sessionUpdate)}`).toBe(true)
        } else if (msg.method === 'session/request_permission') {
          const parsed = parseRequestPermission(msg.params)
          expect(parsed, `${f}: invalid request_permission`).not.toBeNull()
          expect(parsed!.options.length).toBeGreaterThan(0)
        } else if (msg.id !== undefined && 'result' in msg) {
          const method = methodsById.get(msg.id)
          if (method === 'initialize') {
            const init = parseInitializeResult(msg.result)
            expect(init, `${f}: initialize`).not.toBeNull()
            expect(init!.protocolVersion).toBe(1)
            expect(supportsLoad(init!)).toBe(true)
            // The synthetic MCP load fixture exercises an agent that only advertises session/load.
            expect(supportsResume(init!), `${f}: supports resume`).toBe(f !== 'session-mcp-load.ndjson')
          } else if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
            if (f === 'session-mcp-load.ndjson') {
              // The synthetic MCP load fixture answers session/load with an empty result,
              // which ACP allows; the hub test relies on that minimal shape.
              expect(msg.result).toEqual({})
              continue
            }
            const sess = parseSessionResult(msg.result)
            expect(sess, `${f}: ${method}`).not.toBeNull()
            expect(sess!.sessionId).toBeTruthy()
            expect(extractModels(sess!).length).toBeGreaterThan(0)
            expect(extractEfforts(sess!.configOptions)).toEqual(['low', 'medium', 'high', 'xhigh'])
          } else if (method === 'session/prompt') {
            const pr = parsePromptResult(msg.result)
            expect(pr, `${f}: session/prompt`).not.toBeNull()
            expect(['end_turn', 'cancelled']).toContain(pr!.stopReason)
          } else if (method === 'session/set_config_option') {
            const cfg = parseSetConfigOptionResult(msg.result)
            expect(cfg, `${f}: session/set_config_option`).not.toBeNull()
            expect(cfg!.configOptions?.length).toBeGreaterThan(0)
          } else if (method === 'session/set_model' || method === 'session/set_mode') {
            expect(msg.result).toEqual({})
          }
        } else if (msg.id !== undefined && 'error' in msg) {
          expect(typeof msg.error.code).toBe('number')
          expect(typeof msg.error.message).toBe('string')
        }
      }
    }
  })

  it('extracts diff content and text content from tool_call_update', () => {
    const editLines = load('edit-no-prompt.ndjson').filter((l) => l.dir === 'out' && l.msg?.method === 'session/update')
    const completed = editLines.find((l) => l.msg.params?.update?.sessionUpdate === 'tool_call_update' && l.msg.params?.update?.status === 'completed')!
    const parsed = parseSessionUpdate(completed.msg.params)
    expect(parsed.known).toBe(true)
    if (parsed.known && parsed.update.sessionUpdate === 'tool_call_update') {
      const diffs = extractDiffs(parsed.update.content)
      expect(diffs).toEqual([{ path: '/C:/work/demo/note.txt', oldText: 'hello\n', newText: 'hello\n' }])
      const text = formatToolContent(parsed.update.content, parsed.update.rawOutput)
      expect(text).toContain('/C:/work/demo/note.txt')
      expect(text).toContain('hello')
    }

    const allowLines = load('permission-allow.ndjson').filter((l) => l.dir === 'out' && l.msg?.method === 'session/update')
    const shellDone = allowLines.find((l) => l.msg.params?.update?.sessionUpdate === 'tool_call_update' && l.msg.params?.update?.status === 'completed')!
    const parsedShell = parseSessionUpdate(shellDone.msg.params)
    expect(parsedShell.known).toBe(true)
    if (parsedShell.known && parsedShell.update.sessionUpdate === 'tool_call_update') {
      expect(formatToolContent(parsedShell.update.content, parsedShell.update.rawOutput)).toContain('Command exited with code 0.')
    }
  })

  it('maps permission modes cleanly and ignores auto', () => {
    expect(AGY_MODE_WIRE).toEqual({ ask: 'default', acceptEdits: 'accept-edits', plan: 'plan' })
    expect(WIRE_AGY_MODE['default']).toBe('ask')
    expect(WIRE_AGY_MODE['accept-edits']).toBe('acceptEdits')
    expect(WIRE_AGY_MODE['plan']).toBe('plan')
    expect(WIRE_AGY_MODE['auto']).toBeUndefined()
  })

  it('handles unknown sessionUpdate kinds and malformed params safely', () => {
    expect(parseSessionUpdate({ sessionId: 's1', update: { sessionUpdate: 'brand_new_event', x: 1 } })).toMatchObject({
      known: false,
      kind: 'brand_new_event',
    })
    expect(parseSessionUpdate('not-an-object')).toMatchObject({ known: false })
    expect(parseRequestPermission({ bad: true })).toBeNull()
    expect(parseInitializeResult({})).toBeNull()
    expect(parsePromptResult({})).toBeNull()
  })
})
