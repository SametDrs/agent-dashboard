import { StringDecoder } from 'node:string_decoder'

/** A line longer than this is dropped (a child that never sends a newline must not grow the buffer without bound). */
export const MAX_LINE_CHARS = 32 * 1024 * 1024

/**
 * Splits a byte stream into lines. UTF-8 safe across chunks; strips `\r`; skips empty lines.
 * An over-long line is discarded up to its next `\n`; `onOverflow` is called once per discarded line.
 */
export function createLineReader(
  onLine: (line: string) => void,
  onOverflow?: () => void,
  maxLine = MAX_LINE_CHARS,
): { push(chunk: Buffer): void; end(): void } {
  const dec = new StringDecoder('utf8')
  let buf = ''
  let skipping = false
  const emit = (raw: string): void => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.length > 0) onLine(line)
  }
  const feed = (text: string): void => {
    buf += text
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (skipping) skipping = false
      else if (line.length > maxLine) onOverflow?.()
      else emit(line)
    }
    if (skipping) buf = ''
    else if (buf.length > maxLine) {
      buf = ''
      skipping = true
      onOverflow?.()
    }
  }
  return {
    push(chunk) {
      feed(dec.write(chunk))
    },
    end() {
      buf += dec.end()
      const rest = buf
      buf = ''
      if (skipping) skipping = false
      else if (rest.length > maxLine) onOverflow?.()
      else emit(rest)
    },
  }
}
