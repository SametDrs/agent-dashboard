import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { DEFAULT_SETTINGS } from '../../shared/types';
import type { ServerSettings } from '../../shared/types';

export function loadSettings(file: string): ServerSettings {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }

  if (typeof value === 'object' && value !== null) {
    const { stuckMinutes, limitPct, agyIntervalMin, agyOnlyWhenRunning } = value as Record<string, unknown>;
    if (
      typeof stuckMinutes === 'number' && Number.isFinite(stuckMinutes) &&
      typeof limitPct === 'number' && Number.isFinite(limitPct) &&
      typeof agyIntervalMin === 'number' && Number.isFinite(agyIntervalMin) &&
      typeof agyOnlyWhenRunning === 'boolean'
    ) {
      return { stuckMinutes, limitPct, agyIntervalMin, agyOnlyWhenRunning };
    }
  }
  return { ...DEFAULT_SETTINGS };
}

export function saveSettings(file: string, settings: ServerSettings): void {
  const contents = JSON.stringify(settings, null, 2) + '\n';
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx');
  try {
    try {
      writeFileSync(fd, contents, 'utf8');
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
