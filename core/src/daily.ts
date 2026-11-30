import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DailyTokens as DailyEntry, Provider } from '../../shared/types';

interface FileTokens {
  mtime: number;
  perDay: Record<string, number>;
  provider: Provider;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFileTokens(value: unknown): value is FileTokens {
  if (!isRecord(value)) return false;
  const { mtime, perDay, provider } = value;
  return (provider === 'claude' || provider === 'codex' || provider === 'agy')
    && typeof mtime === 'number' && Number.isFinite(mtime)
    && isRecord(perDay) && Object.entries(perDay).every(([day, tokens]) =>
      /^\d{4}-\d{2}-\d{2}$/.test(day) && typeof tokens === 'number' && Number.isFinite(tokens));
}

export class DailyTokens {
  private readonly files = new Map<string, FileTokens>();
  private pendingSave = Promise.resolve();

  constructor(private readonly cacheFile: string) {
    try {
      const cache: unknown = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (!isRecord(cache)) return;

      const files: [string, FileTokens][] = [];
      for (const [key, value] of Object.entries(cache)) {
        if (!isFileTokens(value)) return;
        files.push([key, value]);
      }
      this.files = new Map(files);
    } catch {
      // The cache can be rebuilt from source files.
    }
  }

  update(fileKey: string, mtime: number, perDay: Record<string, number>, provider: Provider): void {
    this.files.set(fileKey, { mtime, perDay: { ...perDay }, provider });
  }

  isFresh(fileKey: string, mtime: number): boolean {
    return this.files.get(fileKey)?.mtime === mtime;
  }

  perDay(fileKey: string): Record<string, number> {
    return { ...this.files.get(fileKey)?.perDay };
  }

  last7(today: string): DailyEntry[] {
    // Day keys already represent local dates. UTC arithmetic keeps their calendar shifts independent of DST.
    const date = new Date(`${today}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() - 7);
    const cutoff = date.toISOString().slice(0, 10);
    const totals = Array.from({ length: 7 }, (): DailyEntry => {
      date.setUTCDate(date.getUTCDate() + 1);
      return { day: date.toISOString().slice(0, 10), claude: 0, codex: 0, agy: 0 };
    });

    for (const [fileKey, { perDay, provider }] of this.files) {
      const days = Object.keys(perDay);
      if (days.length > 0 && days.every(day => day < cutoff)) {
        this.files.delete(fileKey);
        continue;
      }
      for (const entry of totals) {
        entry[provider] += perDay[entry.day] ?? 0;
      }
    }
    return totals;
  }

  save(): Promise<void> {
    const contents = JSON.stringify(Object.fromEntries(this.files));
    const save = this.pendingSave.then(() => this.writeCache(contents));
    this.pendingSave = save.catch(() => {});
    return save;
  }

  private async writeCache(contents: string): Promise<void> {
    await mkdir(dirname(this.cacheFile), { recursive: true });
    const temp = `${this.cacheFile}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, contents, 'utf8');
      await rename(temp, this.cacheFile);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }
}
