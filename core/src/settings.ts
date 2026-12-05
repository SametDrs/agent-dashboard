import { DEFAULT_SETTINGS as sharedDefaults, MAX_SIDEBAR_FOLDERS, migrateProjectsRoot, sidebarFolderKey } from '../../shared/types';
import type { Provider, ServerSettings } from '../../shared/types';
import type { AppDb } from './db';
import { isValidShellSetting } from './terminal/shell';

export const DEFAULT_SETTINGS: ServerSettings = { ...sharedDefaults, enabledProviders: { ...sharedDefaults.enabledProviders } };
const settingsKey = 'server';
const maxMinutes = 7 * 24 * 60; // one week; keeps timers and thresholds sane
const maxPathLength = 1024;

function parseSidebarFolders(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_SIDEBAR_FOLDERS) return null;
  const folders = new Map<string, string>();
  for (const entry of value) {
    if (typeof entry !== 'string') return null;
    const path = entry.trim();
    const key = sidebarFolderKey(path);
    if (key === null) return null;
    if (!folders.has(key)) folders.set(key, path);
  }
  return [...folders.values()];
}

export function parseSettings(value: unknown, mode: 'default' | 'reject'): ServerSettings {
  const fields = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const { stuckMinutes, limitPct, agyIntervalMin, agyOnlyWhenRunning, sidebarFolders, language, theme, statuslineBridge,
    claudePath, codexPath, agyPath, enabledProviders, spawnApprovalMode, concurrentAgentLimit, nativeSubagents,
    terminalShell } = fields;
  const invalid = <K extends keyof ServerSettings>(key: K): ServerSettings[K] => {
    if (mode === 'reject') throw new RangeError(`Invalid setting: ${key}`);
    return DEFAULT_SETTINGS[key];
  };
  // '' = search PATH. Kept as given (the resolver validates it); settings saved before phase 2/3 lack them.
  const binaryPath = (key: 'claudePath' | 'codexPath' | 'agyPath', value: unknown): string =>
    typeof value === 'string' && value.length <= maxPathLength && !value.includes(String.fromCharCode(0)) ? value : invalid(key);
  const { claude, codex, agy } = typeof enabledProviders === 'object' && enabledProviders !== null && !Array.isArray(enabledProviders)
    ? enabledProviders as Record<string, unknown> : {};
  const providerEnabled = (provider: Provider, value: unknown): boolean =>
    typeof value === 'boolean' ? value : invalid('enabledProviders')[provider];

  return {
    stuckMinutes: typeof stuckMinutes === 'number' && Number.isSafeInteger(stuckMinutes) && stuckMinutes >= 1 && stuckMinutes <= maxMinutes
      ? stuckMinutes : invalid('stuckMinutes'),
    limitPct: typeof limitPct === 'number' && limitPct >= 1 && limitPct <= 100
      ? limitPct : invalid('limitPct'),
    agyIntervalMin: typeof agyIntervalMin === 'number' && Number.isFinite(agyIntervalMin) && agyIntervalMin >= 1 && agyIntervalMin <= maxMinutes
      ? agyIntervalMin : invalid('agyIntervalMin'),
    agyOnlyWhenRunning: typeof agyOnlyWhenRunning === 'boolean'
      ? agyOnlyWhenRunning : invalid('agyOnlyWhenRunning'),
    sidebarFolders: mode === 'default' && !Object.hasOwn(fields, 'sidebarFolders')
      ? migrateProjectsRoot(fields.projectsRoot) : parseSidebarFolders(sidebarFolders) ?? invalid('sidebarFolders'),
    language: language === 'en' || language === 'tr' ? language : invalid('language'),
    theme: theme === 'system' || theme === 'dark' || theme === 'light' ? theme : invalid('theme'),
    statuslineBridge: typeof statuslineBridge === 'boolean' ? statuslineBridge : invalid('statuslineBridge'),
    claudePath: binaryPath('claudePath', claudePath),
    codexPath: binaryPath('codexPath', codexPath),
    agyPath: binaryPath('agyPath', agyPath),
    enabledProviders: {
      claude: providerEnabled('claude', claude), codex: providerEnabled('codex', codex), agy: providerEnabled('agy', agy),
    },
    spawnApprovalMode: spawnApprovalMode === 'always' || spawnApprovalMode === 'threshold' || spawnApprovalMode === 'never'
      ? spawnApprovalMode : invalid('spawnApprovalMode'),
    concurrentAgentLimit: typeof concurrentAgentLimit === 'number' && Number.isInteger(concurrentAgentLimit)
      && concurrentAgentLimit >= 1 && concurrentAgentLimit <= 20 ? concurrentAgentLimit : invalid('concurrentAgentLimit'),
    nativeSubagents: typeof nativeSubagents === 'boolean' ? nativeSubagents : invalid('nativeSubagents'),
    onboardingDone: typeof fields.onboardingDone === 'boolean' ? fields.onboardingDone : invalid('onboardingDone'),
    // Settings saved before phase 9 lack it ('' = auto). A path must be absolute and exist (.exe on Windows).
    terminalShell: terminalShell === undefined && mode === 'default' ? ''
      : isValidShellSetting(terminalShell) ? terminalShell : invalid('terminalShell'),
  };
}

export function loadSettings(db: AppDb, skipOnboarding = false): ServerSettings {
  let value: unknown;
  try {
    const raw = db.getSetting(settingsKey);
    if (raw === undefined) return parseSettings({ onboardingDone: skipOnboarding }, 'default');
    value = JSON.parse(raw);
  } catch {
    return parseSettings(undefined, 'default');
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && !Object.hasOwn(value, 'onboardingDone')) {
    return parseSettings({ ...value, onboardingDone: true }, 'default');
  }
  return parseSettings(value, 'default');
}

export function saveSettings(db: AppDb, settings: ServerSettings): void {
  db.setSetting(settingsKey, JSON.stringify(settings));
}
