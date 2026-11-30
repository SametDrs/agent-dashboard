import { describe, expect, it } from 'vitest'
import { createLineReader } from '../src/providers/ndjson'

function collect() {
  const lines: string[] = []
  return { lines, reader: createLineReader((l) => lines.push(l)) }
}

describe('createLineReader', () => {
  it('splits a UTF-8 char across chunks', () => {
    const { lines, reader } = collect()
    const b = Buffer.from('{"t":"ş"}\n')
    const cut = b.indexOf(0xc5) + 1 // inside the two-byte char
    reader.push(b.subarray(0, cut))
    expect(lines).toEqual([])
    reader.push(b.subarray(cut))
    expect(lines).toEqual(['{"t":"ş"}'])
  })

  it('handles CRLF and empty lines', () => {
    const { lines, reader } = collect()
    reader.push(Buffer.from('a\r\n\r\n\nb\n'))
    expect(lines).toEqual(['a', 'b'])
  })

  it('end flushes the last line', () => {
    const { lines, reader } = collect()
    reader.push(Buffer.from('a\nb'))
    expect(lines).toEqual(['a'])
    reader.end()
    expect(lines).toEqual(['a', 'b'])
    reader.end()
    expect(lines).toEqual(['a', 'b'])
  })
})

describe('createLineReader overflow', () => {
  it('discards an over-long line up to its newline and reports once', () => {
    const lines: string[] = []
    let overflows = 0
    const reader = createLineReader((l) => lines.push(l), () => { overflows++ }, 10)
    reader.push(Buffer.from('ok\n'))
    reader.push(Buffer.from('x'.repeat(8)))
    reader.push(Buffer.from('y'.repeat(8)))
    reader.push(Buffer.from('z'.repeat(8)))
    expect(overflows).toBe(1)
    reader.push(Buffer.from('tail\nnext\n'))
    expect(lines).toEqual(['ok', 'next'])
    expect(overflows).toBe(1)
  })

  it('drops a complete over-long line and keeps the following one', () => {
    const lines: string[] = []
    let overflows = 0
    const reader = createLineReader((l) => lines.push(l), () => { overflows++ }, 10)
    reader.push(Buffer.from('x'.repeat(11) + '\nfine\n'))
    expect(lines).toEqual(['fine'])
    expect(overflows).toBe(1)
  })
})
