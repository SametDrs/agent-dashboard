const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const maxChunks = 1024;

/** Keeps the last `cap` UTF-16 units of terminal output for re-attach; never starts inside a surrogate pair. */
export class OutputRing {
  private chunks: string[] = [];
  private length = 0;
  private truncated = false;

  constructor(private readonly cap: number) {
    if (!Number.isSafeInteger(cap) || cap < 1) throw new RangeError('OutputRing cap must be a positive integer');
  }

  push(data: string): void {
    if (data.length === 0) return;
    this.chunks.push(data);
    this.length += data.length;
    if (this.length > this.cap) this.trim();
    if (this.chunks.length > maxChunks) this.chunks = [this.chunks.join('')];
  }

  snapshot(): { data: string; truncated: boolean } {
    return { data: this.chunks.join(''), truncated: this.truncated };
  }

  private trim(): void {
    this.truncated = true;
    let excess = this.length - this.cap;
    while (excess > 0 && this.chunks.length > 0) {
      const first = this.chunks[0];
      if (first.length <= excess) {
        this.chunks.shift();
        this.length -= first.length;
        excess -= first.length;
      } else {
        this.chunks[0] = first.slice(excess);
        this.length -= excess;
        excess = 0;
      }
    }
    // Dropping the half of a pair would leave a lone low surrogate at the start: drop it too.
    while (this.chunks.length > 0 && isLowSurrogate(this.chunks[0].charCodeAt(0))) {
      const rest = this.chunks[0].slice(1);
      this.length -= 1;
      if (rest.length === 0) this.chunks.shift();
      else this.chunks[0] = rest;
    }
  }
}
