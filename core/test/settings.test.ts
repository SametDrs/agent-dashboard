import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { statSync } from 'node:fs';
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, statSync: vi.fn(fs.statSync) };
});
import { openAppDb, type AppDb } from '../src/db';
import { DEFAULT_SETTINGS, loadSettings, parseSettings, saveSettings } from '../src/settings';

let dir: string;
let db: AppDb;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agent-dashboard-settings-')); db = openAppDb(dir); });
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

test('falls back to defaults when nothing is stored', () => {
  expect(loadSettings(db)).toEqual(DEFAULT_SETTINGS);
});

test('parses sidebarFolders and migrates projectsRoot', () => {
  expect(DEFAULT_SETTINGS.sidebarFolders).toEqual([]);
  const { sidebarFolders: _, ...legacy } = DEFAULT_SETTINGS;
  const stored = { ...legacy, projectsRoot: '  C:/sample/project  ' };
  db.setSetting('server', JSON.stringify(stored));
  expect(loadSettings(db).sidebarFolders).toEqual(['C:/sample/project']);
  db.setSetting('server', JSON.stringify({ ...stored, sidebarFolders: [] }));
  expect(loadSettings(db).sidebarFolders).toEqual([]);

  const parse = (sidebarFolders: unknown) => parseSettings({ ...DEFAULT_SETTINGS, sidebarFolders }, 'reject').sidebarFolders;
  expect(parse(['  C:/sample/Project  ', 'c:\\SAMPLE\\project\\', 'D:/another'])).toEqual(['C:/sample/Project', 'D:/another']);
  const maxPath = 'C:/' + 'a'.repeat(1021);
  const fifty = Array.from({ length: 50 }, (_, index) => `C:/sample/folder-${index}`);
  expect(parse([maxPath])).toEqual([maxPath]);
  expect(parse(fifty)).toEqual(fifty);
  for (const invalid of [null, 'C:/sample', [3], [' '], ['relative/path'], ['C:relative'], ['C:/nul\0folder'],
    [maxPath + 'a'], [...fifty, 'C:/extra']]) {
    expect(() => parse(invalid)).toThrow('Invalid setting: sidebarFolders');
    db.setSetting('server', JSON.stringify({ ...DEFAULT_SETTINGS, sidebarFolders: invalid }));
    expect(loadSettings(db).sidebarFolders).toEqual([]);
  }
});

test('keeps POSIX folders with literal backslashes distinct', () => {
  const sidebarFolders = ['/repo/a\\b', '/repo/a/b', '/repo/a\\B'];
  expect(parseSettings({ ...DEFAULT_SETTINGS, sidebarFolders }, 'reject').sidebarFolders).toEqual(sidebarFolders);
});

test('deduplicates UNC paths with repeated server and share separators', () => {
  const path = '\\\\Server\\\\Share\\repo';
  const sidebarFolders = [path, '//server/share/REPO', '\\\\server\\share\\other'];
  expect(parseSettings({ ...DEFAULT_SETTINGS, sidebarFolders }, 'reject').sidebarFolders).toEqual([path, sidebarFolders[2]]);
});

test('accepts and migrates POSIX paths with redundant leading slashes', () => {
  const path = '///tmp/project';
  const sidebarFolders = [path, '/tmp/project'];
  expect(parseSettings({ ...DEFAULT_SETTINGS, sidebarFolders }, 'reject').sidebarFolders).toEqual([path]);
  db.setSetting('server', JSON.stringify({ projectsRoot: path }));
  expect(loadSettings(db).sidebarFolders).toEqual([path]);
});

test("default settings: language 'en', statuslineBridge false, sidebarFolders []", () => {
  expect(DEFAULT_SETTINGS).toMatchObject({ language: 'en', statuslineBridge: false, sidebarFolders: [] });
});

test.each([['language', 'de'], ['statuslineBridge', 'yes'], ['claudePath', 5], ['claudePath', 'x'.repeat(1025)], ['claudePath', 'a' + String.fromCharCode(0) + 'b']])('rejects invalid %s', (key, value) => {
  expect(() => parseSettings({ ...DEFAULT_SETTINGS, [key]: value }, 'reject')).toThrow(`Invalid setting: ${key}`);
});

test('missing theme reads as system', () => {
  expect(DEFAULT_SETTINGS.theme).toBe('system');
  db.setSetting('server', JSON.stringify({ language: 'tr' }));
  expect(loadSettings(db).theme).toBe('system');
  expect(parseSettings({ ...DEFAULT_SETTINGS, theme: 'sepia' }, 'default').theme).toBe('system');
});

test('invalid theme is rejected in reject mode', () => {
  for (const theme of ['sepia', 5, null, 'Dark']) {
    expect(() => parseSettings({ ...DEFAULT_SETTINGS, theme }, 'reject')).toThrow('Invalid setting: theme');
  }
});

test('theme round-trips', () => {
  for (const theme of ['system', 'dark', 'light'] as const) {
    saveSettings(db, { ...DEFAULT_SETTINGS, theme });
    expect(loadSettings(db).theme).toBe(theme);
  }
});

test.each(['{"stuckMinutes":', 'null', '[]', '"x"', '{"onboardingDone":"yes"}'])('falls back to defaults for invalid settings %s, onboarding done', content => {
  db.setSetting('server', content);
  expect(loadSettings(db)).toEqual({ ...DEFAULT_SETTINGS, onboardingDone: true });
});

test.each([
  ['workspaces', "INSERT INTO workspaces (id, path, path_key, name, created_at, last_used_at) VALUES ('w', 'C:/w', 'c:/w', 'w', 1, 1)"],
  ['sessions', "INSERT INTO controlled_sessions (id, provider, native_id, cwd, permission_mode, created_at, updated_at) VALUES ('s', 'claude', 'n', 'C:/w', 'ask', 1, 1)"],
  ['layouts', "INSERT INTO layouts (id, name, json, created_at, updated_at) VALUES ('l', 'l', '{}', 1, 1)"],
  ['office layouts', "INSERT INTO office_layouts (workspace_id, json, updated_at) VALUES ('w', '{}', 1)"],
  ['agent runs', "INSERT INTO agent_runs (id, parent_id, workspace_id, role_json, task, state, created_at, updated_at) VALUES ('a', 'p', 'w', '{}', 't', 'done', 1, 1)"],
  ['catalog cache', "INSERT INTO settings (key, value) VALUES ('models.cache', '{}')"],
  ['current layout', "INSERT INTO settings (key, value) VALUES ('layout.current', '{}')"],
])('a db with %s but no settings row is not fresh: onboarding reads done and is persisted', (_name, sql) => {
  db.raw().exec(sql);
  expect(loadSettings(db)).toEqual({ ...DEFAULT_SETTINGS, onboardingDone: true });
  expect(JSON.parse(db.getSetting('server')!)).toEqual({ ...DEFAULT_SETTINGS, onboardingDone: true });
  expect(loadSettings(db, true).onboardingDone).toBe(true);
});

test('a fresh db is not persisted on load and starter roles do not count as data', () => {
  expect(loadSettings(db).onboardingDone).toBe(false);
  expect(db.getSetting('server')).toBeUndefined();
});

test('fresh db reads onboardingDone false unless skipped', () => {
  expect(loadSettings(db).onboardingDone).toBe(false);
  expect(loadSettings(db, true).onboardingDone).toBe(true);
  saveSettings(db, DEFAULT_SETTINGS);
  expect(loadSettings(db, true).onboardingDone).toBe(false);
});

test('existing settings without onboardingDone read as done', () => {
  db.setSetting('server', '{"stuckMinutes":"5"}');
  expect(loadSettings(db)).toEqual({ ...DEFAULT_SETTINGS, onboardingDone: true });
  expect(() => parseSettings({ ...DEFAULT_SETTINGS, onboardingDone: 'true' }, 'reject')).toThrow('onboardingDone');
});

test.each([
  [{ stuckMinutes: 3, limitPct: 101, agyOnlyWhenRunning: false }, { stuckMinutes: 3, agyOnlyWhenRunning: false }],
  [{ stuckMinutes: 1.5, limitPct: 100, agyIntervalMin: 0.5, agyOnlyWhenRunning: 'false' }, { limitPct: 100 }],
  [{ stuckMinutes: 0, limitPct: 0, agyIntervalMin: 1.5, language: 'tr' }, { agyIntervalMin: 1.5, language: 'tr' }],
])('defaults only missing and invalid fields in %j', (saved, valid) => {
  db.setSetting('server', JSON.stringify(saved));
  expect(loadSettings(db)).toEqual({ ...DEFAULT_SETTINGS, onboardingDone: true, ...valid });
});

test('saves and replaces settings', () => {
  const first = { ...DEFAULT_SETTINGS, stuckMinutes: 3, limitPct: 72, language: 'tr' as const, sidebarFolders: [join(dir, 'projects')] };
  expect(parseSettings(first, 'reject')).toEqual(first);
  saveSettings(db, first);
  expect(loadSettings(db)).toEqual(first);
  const second = { ...first, limitPct: 95, statuslineBridge: true };
  saveSettings(db, second);
  expect(loadSettings(db)).toEqual(second);
});

test('rejects array settings', () => {
  expect(() => parseSettings([], 'reject')).toThrow('Invalid setting');
  expect(parseSettings(Object.assign([], DEFAULT_SETTINGS), 'default')).toEqual(DEFAULT_SETTINGS);
});

test.each([['stuckMinutes', 2 ** 53], ['stuckMinutes', 1e9], ['agyIntervalMin', 1e9], ['agyIntervalMin', Infinity]])(
  'rejects out-of-range %s=%s', (key, value) => {
    expect(() => parseSettings({ ...DEFAULT_SETTINGS, [key]: value }, 'reject')).toThrow(`Invalid setting: ${key}`);
  });

test('claudePath defaults to empty, keeps a valid path as given and survives a reload', () => {
  expect(DEFAULT_SETTINGS.claudePath).toBe('');
  db.setSetting('server', JSON.stringify({ stuckMinutes: 3 }));
  expect(loadSettings(db).claudePath).toBe('');
  const withPath = { ...DEFAULT_SETTINGS, claudePath: ' C:/tools/claude.exe' };
  expect(parseSettings(withPath, 'reject').claudePath).toBe(' C:/tools/claude.exe');
  expect(parseSettings({ ...DEFAULT_SETTINGS, claudePath: 'x'.repeat(1024) }, 'reject').claudePath).toHaveLength(1024);
  saveSettings(db, withPath);
  expect(loadSettings(db)).toEqual(withPath);
});

test('codexPath/agyPath parse and default', () => {
  expect(DEFAULT_SETTINGS).toMatchObject({ codexPath: '', agyPath: '' });
  // settings saved before phase 3 lack them
  db.setSetting('server', JSON.stringify({ ...DEFAULT_SETTINGS, codexPath: undefined, agyPath: undefined, claudePath: 'C:/c.exe' }));
  expect(loadSettings(db)).toMatchObject({ codexPath: '', agyPath: '', claudePath: 'C:/c.exe' });
  const withPaths = { ...DEFAULT_SETTINGS, codexPath: 'C:/tools/codex.exe', agyPath: ' D:/agy/agy.exe' };
  expect(parseSettings(withPaths, 'reject')).toEqual(withPaths);
  saveSettings(db, withPaths);
  expect(loadSettings(db)).toEqual(withPaths);
  for (const key of ['codexPath', 'agyPath'] as const) {
    expect(parseSettings({ ...DEFAULT_SETTINGS, [key]: 'x'.repeat(1024) }, 'reject')[key]).toHaveLength(1024);
    for (const bad of [5, 'x'.repeat(1025), 'a' + String.fromCharCode(0) + 'b']) {
      expect(() => parseSettings({ ...DEFAULT_SETTINGS, [key]: bad }, 'reject')).toThrow(`Invalid setting: ${key}`);
      expect(parseSettings({ ...DEFAULT_SETTINGS, [key]: bad }, 'default')[key]).toBe('');
    }
  }
});

test('legacy settings gain provider and spawn defaults', () => {
  db.setSetting('server', JSON.stringify({ language: 'tr' }));
  expect(loadSettings(db)).toMatchObject({
    language: 'tr', enabledProviders: { claude: true, codex: true, agy: true },
    spawnApprovalMode: 'never', concurrentAgentLimit: 5, nativeSubagents: true,
  });
});

test('defaults only missing and invalid provider flags in stored settings', () => {
  db.setSetting('server', JSON.stringify({ ...DEFAULT_SETTINGS, enabledProviders: { claude: false, agy: 'no' } }));
  expect(loadSettings(db).enabledProviders).toEqual({ claude: false, codex: true, agy: true });
});

test.each([
  ['enabledProviders', { claude: true, codex: 'no', agy: false }],
  ['enabledProviders', { claude: true, codex: true }],
  ['spawnApprovalMode', 'sometimes'], ['nativeSubagents', 0],
  ['concurrentAgentLimit', 0], ['concurrentAgentLimit', 21], ['concurrentAgentLimit', 5.5],
])('rejects invalid role setting %s=%j', (key, value) => {
  expect(() => parseSettings({ ...DEFAULT_SETTINGS, [key]: value }, 'reject')).toThrow(`Invalid setting: ${key}`);
});

test('provider and spawn settings round-trip at the concurrency bounds', () => {
  const settings = { ...DEFAULT_SETTINGS, enabledProviders: { claude: false, codex: true, agy: false },
    spawnApprovalMode: 'threshold' as const, concurrentAgentLimit: 1, nativeSubagents: false };
  expect(parseSettings(settings, 'reject')).toEqual(settings);
  saveSettings(db, settings);
  expect(loadSettings(db)).toEqual(settings);
  expect(parseSettings({ ...settings, concurrentAgentLimit: 20 }, 'reject').concurrentAgentLimit).toBe(20);
});

test.skipIf(process.platform !== 'win32')('terminalShell rejects network paths before filesystem access', () => {
  const probe = vi.mocked(statSync).mockImplementation(() => { throw new Error('unexpected stat'); });
  try {
    probe.mockClear();
    const settings = { ...DEFAULT_SETTINGS, terminalShell: '//host/share/shell.exe' };
    expect(() => parseSettings(settings, 'reject')).toThrow('Invalid setting: terminalShell');
    expect(parseSettings(settings, 'default').terminalShell).toBe('');
    expect(probe).not.toHaveBeenCalled();
  } finally { probe.mockReset(); }
});

test('terminalShell defaults to empty and rejects relative paths', () => {
  expect(DEFAULT_SETTINGS.terminalShell).toBe('');
  db.setSetting('server', JSON.stringify({ language: 'tr' }));
  expect(loadSettings(db).terminalShell).toBe('');
  // an absolute, existing executable (the node binary itself; .exe on Windows)
  expect(parseSettings({ ...DEFAULT_SETTINGS, terminalShell: process.execPath }, 'reject').terminalShell).toBe(process.execPath);
  const missing = process.platform === 'win32' ? 'C:\\no-such-dir\\shell.exe' : '/no-such-dir/shell';
  const bad: unknown[] = [5, 'bash', 'bin/bash', '.\\pwsh.exe', 'C:pwsh.exe', missing, 'x'.repeat(1025),
    process.execPath + String.fromCharCode(0)];
  if (process.platform === 'win32') bad.push(process.execPath.replace(/\.exe$/i, '.cmd'), process.execPath.replace(/\.exe$/i, ''));
  for (const value of bad) {
    expect(() => parseSettings({ ...DEFAULT_SETTINGS, terminalShell: value }, 'reject'), String(value)).toThrow('Invalid setting: terminalShell');
    expect(parseSettings({ ...DEFAULT_SETTINGS, terminalShell: value }, 'default').terminalShell).toBe('');
  }
});

test('notifications default on and keep valid partial flags', () => {
  expect(DEFAULT_SETTINGS.notifications).toEqual({ approval: true, agentDone: true, agentError: true, stuck: true });
  expect(parseSettings({}, 'default').notifications).toEqual(DEFAULT_SETTINGS.notifications);
  expect(parseSettings({ notifications: { approval: false, stuck: 'no' } }, 'default').notifications)
    .toEqual({ approval: false, agentDone: true, agentError: true, stuck: true });
  expect(() => parseSettings({ ...DEFAULT_SETTINGS, notifications: { ...DEFAULT_SETTINGS.notifications, stuck: 1 } }, 'reject'))
    .toThrow('Invalid setting: notifications');
  const off = { ...DEFAULT_SETTINGS, notifications: { approval: false, agentDone: false, agentError: true, stuck: false } };
  expect(parseSettings(off, 'reject')).toEqual(off);
});
