import { StringDecoder } from 'node:string_decoder'

/** Splits a byte stream into lines. UTF-8 safe across chunks; strips `\r`; skips empty lines. */
export function createLineReader(onLine: (line: string) => void): { push(chunk: Buffer): void; end(): void } {
  const dec = new StringDecoder('utf8')
  let buf = ''
  const emit = (raw: string): void => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.length > 0) onLine(line)
  }
  return {
    push(chunk) {
      buf += dec.write(chunk)
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        emit(line)
      }
    },
    end() {
      buf += dec.end()
      const rest = buf
      buf = ''
      emit(rest)
    },
  }
}
