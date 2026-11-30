import { DEFAULT_SETTINGS as sharedDefaults } from '../../shared/types';
import type { ServerSettings } from '../../shared/types';
import type { AppDb } from './db';

export const DEFAULT_SETTINGS: ServerSettings = { ...sharedDefaults };
const settingsKey = 'server';

export function parseSettings(value: unknown, mode: 'default' | 'reject'): ServerSettings {
  const fields = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
  const { stuckMinutes, limitPct, agyIntervalMin, agyOnlyWhenRunning, projectsRoot, language, statuslineBridge } = fields;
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
    // '' means "no filter".
    projectsRoot: typeof projectsRoot === 'string' ? projectsRoot : invalid('projectsRoot'),
    language: language === 'en' || language === 'tr' ? language : invalid('language'),
    statuslineBridge: typeof statuslineBridge === 'boolean' ? statuslineBridge : invalid('statuslineBridge'),
  };
}

export function loadSettings(db: AppDb): ServerSettings {
  let value: unknown;
  try {
    const raw = db.getSetting(settingsKey);
    if (raw === undefined) return { ...DEFAULT_SETTINGS };
    value = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
  return parseSettings(value, 'default');
}

export function saveSettings(db: AppDb, settings: ServerSettings): void {
  db.setSetting(settingsKey, JSON.stringify(settings));
}
