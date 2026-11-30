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
