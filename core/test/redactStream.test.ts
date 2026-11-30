import { describe, expect, it } from 'vitest'
import { createUuidMapper, redactDeltaRuns, type Json } from '../scripts/redactStream'

const delta = (index: number, field: 'partial_json' | 'text', value: string): { [k: string]: Json } => ({
  dir: 'out',
  msg: { type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: field === 'text' ? 'text_delta' : 'input_json_delta', [field]: value } } },
})
const chunks = (lines: { [k: string]: Json }[], field: string): string[] =>
  lines.map((l) => ((l.msg as any).event.delta as any)[field] as string)

describe('redactDeltaRuns', () => {
  it('redacts a UUID split across input_json_delta chunks and keeps the chunk count', () => {
    const real = '1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d'
    const parts = ['{"p":"x-of-', real.slice(0, 8), real.slice(8, 13), real.slice(13, 22), real.slice(22), '.md"}']
    const lines = parts.map((p) => delta(1, 'partial_json', p))
    const u = createUuidMapper()
    redactDeltaRuns(lines, (s) => u.map(s))
    const out = chunks(lines, 'partial_json')
    expect(out).toHaveLength(parts.length)
    expect(out.join('')).toBe('{"p":"x-of-00000000-0000-4000-8000-000000000001.md"}')
    expect(out.join('')).not.toContain('1a2b3c4d')
  })

  it('redacts a temp-dir suffix split across text deltas', () => {
    const lines = ['Temp/probe-claude-X', 'y12Zq/b.txt'].map((p) => delta(0, 'text', p))
    redactDeltaRuns(lines, (s) => s.replace(/probe-claude-[A-Za-z0-9]{6}/g, 'probe-claude-demo00'))
    expect(chunks(lines, 'text').join('')).toBe('Temp/probe-claude-demo00/b.txt')
  })

  it('does not join across content blocks and leaves unchanged runs untouched', () => {
    const lines = [delta(0, 'text', 'abc'), delta(1, 'text', 'def')]
    redactDeltaRuns(lines, (s) => s.replace('cd', 'XX'))
    expect(chunks(lines, 'text')).toEqual(['abc', 'def'])
  })
})

describe('redactDeltaRuns (Codex app-server deltas)', () => {
  const cd = (itemId: string, value: string): { [k: string]: Json } => ({
    dir: 'out',
    msg: { method: 'item/agentMessage/delta', params: { threadId: 't', turnId: 'u', itemId, delta: value } },
  })
  it('redacts a UUID split across agent message deltas and keeps the chunk count', () => {
    const real = '1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d'
    const parts = ['id ', real.slice(0, 10), real.slice(10, 25), real.slice(25), ' done']
    const lines = parts.map((p) => cd('i1', p))
    const u = createUuidMapper()
    redactDeltaRuns(lines, (x) => u.map(x))
    const out = lines.map((l) => (l.msg as any).params.delta as string)
    expect(out).toHaveLength(parts.length)
    expect(out.join('')).toBe('id 00000000-0000-4000-8000-000000000001 done')
  })
  it('does not join deltas of different items', () => {
    const lines = [cd('a', 'abc'), cd('b', 'def')]
    redactDeltaRuns(lines, (x) => x.replace('cd', 'XX'))
    expect(lines.map((l) => (l.msg as any).params.delta)).toEqual(['abc', 'def'])
  })
})

describe('redactDeltaRuns (agy ACP chunks)', () => {
  const chunk = (text: string): { [k: string]: Json } => ({
    dir: 'out',
    msg: { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } },
  })
  it('redacts a temp-dir suffix split across agent_message_chunk text and keeps the chunk count', () => {
    const lines = ['Temp/probe-agy-X', 'y12Zq/note.txt'].map(chunk)
    redactDeltaRuns(lines, (x) => x.replace(/probe-agy-[A-Za-z0-9]{6}/g, 'demo'))
    const out = lines.map((l) => (l.msg as any).params.update.content.text as string)
    expect(out).toHaveLength(2)
    expect(out.join('')).toBe('Temp/demo/note.txt')
  })
})

describe('createUuidMapper', () => {
  it('keeps placeholders and continues numbering after existing ones', () => {
    const u = createUuidMapper('00000000-0000-4000-8000-000000000007')
    expect(u.map('00000000-0000-4000-8000-000000000003')).toBe('00000000-0000-4000-8000-000000000003')
    expect(u.map('1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d')).toBe('00000000-0000-4000-8000-000000000008')
  })
})
