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
