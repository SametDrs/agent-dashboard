import fs from 'node:fs';

export class JsonlTail {
  offset = 0;
  private buf = '';
  constructor(private file: string) {}

  reset(): void { this.offset = 0; this.buf = ''; }

  async readNew(): Promise<unknown[]> {
    let fh: fs.promises.FileHandle;
    try { fh = await fs.promises.open(this.file, 'r'); } catch { return []; }
    try {
      const { size } = await fh.stat();
      if (size < this.offset) this.reset();
      const len = size - this.offset;
      if (len <= 0) return [];
      const b = Buffer.alloc(len);
      const { bytesRead } = await fh.read(b, 0, len, this.offset);
      this.offset += bytesRead;
      this.buf += b.subarray(0, bytesRead).toString('utf8');
    } finally { await fh.close(); }
    const parts = this.buf.split('\n');
    this.buf = parts.pop() ?? '';
    const out: unknown[] = [];
    for (const raw of parts) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* skip malformed */ }
    }
    return out;
  }
}
