import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { openAppDb, type AppDb } from '../src/db';
import { DEFAULT_SETTINGS, loadSettings, parseSettings, saveSettings } from '../src/settings';

let dir: string;
let db: AppDb;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agent-dashboard-settings-')); db = openAppDb(dir); });
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

test('falls back to defaults when nothing is stored', () => {
  expect(loadSettings(db)).toEqual(DEFAULT_SETTINGS);
});

test("default settings: language 'en', statuslineBridge false, projectsRoot ''", () => {
  expect(DEFAULT_SETTINGS).toMatchObject({ language: 'en', statuslineBridge: false, projectsRoot: '' });
});

test.each([undefined, 42, null])('defaults or rejects a non-string projects root %j', projectsRoot => {
  const settings = { ...DEFAULT_SETTINGS, projectsRoot };
  db.setSetting('server', JSON.stringify(settings));
  expect(loadSettings(db).projectsRoot).toBe('');
  expect(() => parseSettings(settings, 'reject')).toThrow('Invalid setting: projectsRoot');
});

test('an empty projects root is valid and means no filter', () => {
  expect(parseSettings({ ...DEFAULT_SETTINGS, projectsRoot: '' }, 'reject').projectsRoot).toBe('');
});

test.each([['language', 'de'], ['statuslineBridge', 'yes'], ['claudePath', 5], ['claudePath', 'x'.repeat(1025)], ['claudePath', 'a' + String.fromCharCode(0) + 'b']])('rejects invalid %s', (key, value) => {
  expect(() => parseSettings({ ...DEFAULT_SETTINGS, [key]: value }, 'reject')).toThrow(`Invalid setting: ${key}`);
});

test.each(['{"stuckMinutes":', 'null', '{"stuckMinutes":"5"}'])('falls back to defaults for invalid settings %s', content => {
  db.setSetting('server', content);
  expect(loadSettings(db)).toEqual(DEFAULT_SETTINGS);
});

test.each([
  [{ stuckMinutes: 3, limitPct: 101, agyOnlyWhenRunning: false }, { stuckMinutes: 3, agyOnlyWhenRunning: false }],
  [{ stuckMinutes: 1.5, limitPct: 100, agyIntervalMin: 0.5, agyOnlyWhenRunning: 'false' }, { limitPct: 100 }],
  [{ stuckMinutes: 0, limitPct: 0, agyIntervalMin: 1.5, language: 'tr' }, { agyIntervalMin: 1.5, language: 'tr' }],
])('defaults only missing and invalid fields in %j', (saved, valid) => {
  db.setSetting('server', JSON.stringify(saved));
  expect(loadSettings(db)).toEqual({ ...DEFAULT_SETTINGS, ...valid });
});

test('saves and replaces settings', () => {
  const first = { ...DEFAULT_SETTINGS, stuckMinutes: 3, limitPct: 72, language: 'tr' as const, projectsRoot: join(dir, 'projects') };
  expect(parseSettings(first, 'reject')).toEqual(first);
  saveSettings(db, first);
  expect(loadSettings(db)).toEqual(first);
  const second = { ...first, limitPct: 95, statuslineBridge: true };
  saveSettings(db, second);
  expect(loadSettings(db)).toEqual(second);
});

test('trims projectsRoot and treats whitespace-only as no filter', () => {
  expect(parseSettings({ ...DEFAULT_SETTINGS, projectsRoot: '  /x/y  ' }, 'reject').projectsRoot).toBe('/x/y');
  expect(parseSettings({ ...DEFAULT_SETTINGS, projectsRoot: '   ' }, 'reject').projectsRoot).toBe('');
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
