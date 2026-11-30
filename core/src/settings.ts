import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_SETTINGS as sharedDefaults } from '../../shared/types';
import type { ServerSettings } from '../../shared/types';

export const DEFAULT_SETTINGS: ServerSettings = { ...sharedDefaults, projectsRoot: join(homedir(), 'Desktop', 'projects') };

const retryableRenameErrors = new Set(['EPERM', 'EBUSY', 'EACCES']);
const renameWait = new Int32Array(new SharedArrayBuffer(4));

export function parseSettings(value: unknown, mode: 'default' | 'reject'): ServerSettings {
  const fields = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
  const { stuckMinutes, limitPct, agyIntervalMin, agyOnlyWhenRunning, projectsRoot } = fields;
  const invalid = <K extends keyof ServerSettings>(key: K): ServerSettings[K] => {
    if (mode === 'reject') throw new RangeError(`Invalid setting: ${key}`);
    return DEFAULT_SETTINGS[key];
  };

  return {
    stuckMinutes: typeof stuckMinutes === 'number' && Number.isInteger(stuckMinutes) && stuckMinutes >= 1
      ? stuckMinutes : invalid('stuckMinutes'),
    limitPct: typeof limitPct === 'number' && limitPct >= 1 && limitPct <= 100
      ? limitPct : invalid('limitPct'),
    agyIntervalMin: typeof agyIntervalMin === 'number' && Number.isFinite(agyIntervalMin) && agyIntervalMin >= 1
      ? agyIntervalMin : invalid('agyIntervalMin'),
    agyOnlyWhenRunning: typeof agyOnlyWhenRunning === 'boolean'
      ? agyOnlyWhenRunning : invalid('agyOnlyWhenRunning'),
    projectsRoot: typeof projectsRoot === 'string' && projectsRoot.trim().length > 0
      ? projectsRoot : invalid('projectsRoot'),
  };
}

export function loadSettings(file: string): ServerSettings {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }

  return parseSettings(value, 'default');
}

export function saveSettings(file: string, settings: ServerSettings): void {
  const contents = JSON.stringify(settings, null, 2) + '\n';
  const temp = `${file}.${randomUUID()}.tmp`;
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(temp, 'wx');
  try {
    try {
      writeFileSync(fd, contents, 'utf8');
    } finally {
      closeSync(fd);
    }
    for (let retries = 0; ; retries++) {
      try {
        renameSync(temp, file);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (retries >= 3 || !code || !retryableRenameErrors.has(code)) throw error;
        // Keep the retry delay synchronous for callers of saveSettings.
        Atomics.wait(renameWait, 0, 0, 20);
      }
    }
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
