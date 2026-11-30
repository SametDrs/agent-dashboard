import fs from 'node:fs';

export class JsonlTail {
  offset = 0;
  private pending: Buffer = Buffer.alloc(0);
  private ident: string | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private file: string) {}

  reset(): void { this.offset = 0; this.pending = Buffer.alloc(0); this.ident = null; }

  /** Calls are serialized so two concurrent readers never consume the same offset. */
  readNew(): Promise<unknown[]> {
    const run = this.chain.then(() => this.doRead(), () => this.doRead());
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async doRead(): Promise<unknown[]> {
    let fh: fs.promises.FileHandle;
    try { fh = await fs.promises.open(this.file, 'r'); } catch { return []; }
    try {
      const st = await fh.stat();
      const id = `${st.ino}:${st.birthtimeMs}`;
      if (st.size < this.offset || (this.ident !== null && this.ident !== id)) this.reset();
      this.ident = id;
      const len = st.size - this.offset;
      if (len <= 0) return [];
      const b = Buffer.alloc(len);
      const { bytesRead } = await fh.read(b, 0, len, this.offset);
      this.offset += bytesRead;
      this.pending = Buffer.concat([this.pending, b.subarray(0, bytesRead)]);
    } finally { await fh.close(); }
    const out: unknown[] = [];
    let start = 0;
    for (let i = this.pending.indexOf(10, start); i !== -1; i = this.pending.indexOf(10, start)) {
      let raw = this.pending.toString('utf8', start, i);
      start = i + 1;
      if (raw.endsWith('\r')) raw = raw.slice(0, -1);
      if (!raw.trim()) continue;
      try { out.push(JSON.parse(raw)); } catch { /* skip malformed */ }
    }
    this.pending = this.pending.subarray(start);
    return out;
  }
}
