export interface PbField { no: number; wire: 0 | 1 | 2 | 5; int?: bigint; bytes?: Buffer; children?: PbField[] }

// Parses buf completely or returns null (no partial results).
function parse(buf: Buffer, depth: number): PbField[] | null {
  const out: PbField[] = [];
  let p = 0;
  const varint = (): bigint | null => {
    let r = 0n, shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (p >= buf.length) return null;
      const b = buf[p++];
      r |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return r;
      shift += 7n;
    }
    return null;
  };
  while (p < buf.length) {
    const key = varint();
    if (key === null) return null;
    const no = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (no < 1) return null;
    if (wire === 0) {
      const v = varint();
      if (v === null) return null;
      out.push({ no, wire: 0, int: v });
    } else if (wire === 1) {
      if (p + 8 > buf.length) return null;
      out.push({ no, wire: 1, int: buf.readBigUInt64LE(p), bytes: buf.subarray(p, p + 8) });
      p += 8;
    } else if (wire === 5) {
      if (p + 4 > buf.length) return null;
      out.push({ no, wire: 5, int: BigInt(buf.readUInt32LE(p)), bytes: buf.subarray(p, p + 4) });
      p += 4;
    } else if (wire === 2) {
      const len = varint();
      if (len === null || len > BigInt(buf.length - p)) return null;
      const bytes = buf.subarray(p, p + Number(len));
      p += Number(len);
      const f: PbField = { no, wire: 2, bytes };
      if (depth < 6 && bytes.length > 0) {
        const ch = parse(bytes, depth + 1);
        if (ch && ch.length > 0) f.children = ch;
      }
      out.push(f);
    } else return null;
  }
  return out;
}

/** Schema-less decode. Returns [] on malformed input, never throws. */
export function decode(buf: Buffer): PbField[] {
  try { return parse(buf, 0) ?? []; } catch { return []; }
}

/** Path like "1.4.2": first matching field at each level. */
export function get(fields: PbField[], path: string): PbField | undefined {
  let cur: PbField[] | undefined = fields;
  let f: PbField | undefined;
  for (const part of path.split('.')) {
    const n = Number(part);
    f = cur?.find((x) => x.no === n);
    if (!f) return undefined;
    cur = f.children;
  }
  return f;
}

export function getAll(fields: PbField[], path: string): PbField[] {
  const parts = path.split('.').map(Number);
  let level: PbField[][] = [fields];
  let res: PbField[] = [];
  parts.forEach((n, i) => {
    res = level.flatMap((l) => l.filter((x) => x.no === n));
    if (i < parts.length - 1) level = res.map((x) => x.children ?? []);
  });
  return res;
}

export function str(f: PbField | undefined): string | null {
  return f?.wire === 2 && f.bytes ? f.bytes.toString('utf8') : null;
}
