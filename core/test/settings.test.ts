import { mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS, loadSettings, parseSettings, saveSettings } from '../src/settings';

vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
  renameSync: vi.fn(),
}));

const { renameSync: realRename } = await vi.importActual<typeof import('node:fs')>('node:fs');
const rename = vi.mocked(renameSync);

let dir: string;
let file: string;

beforeEach(() => {
  rename.mockReset().mockImplementation(realRename);
  dir = mkdtempSync(join(tmpdir(), 'agent-dashboard-settings-'));
  file = join(dir, 'settings.json');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('falls back to defaults when the settings file is missing', () => {
  expect(loadSettings(file)).toEqual(DEFAULT_SETTINGS);
  expect(loadSettings(file).projectsRoot).toBe(join(homedir(), 'Desktop', 'projects'));
});

test.each([undefined, '', ' \t ', 42])('defaults or rejects an invalid projects root %j', (projectsRoot) => {
  const settings = { ...DEFAULT_SETTINGS, projectsRoot };
  writeFileSync(file, JSON.stringify(settings));
  expect(loadSettings(file).projectsRoot).toBe(DEFAULT_SETTINGS.projectsRoot);
  expect(() => parseSettings(settings, 'reject')).toThrow('Invalid setting: projectsRoot');
});

test.each(['{"stuckMinutes":', 'null', '{"stuckMinutes":"5"}'])(
  'falls back to defaults for invalid settings %s',
  (content) => {
    writeFileSync(file, content);
    expect(loadSettings(file)).toEqual(DEFAULT_SETTINGS);
  },
);

test.each([
  [{ stuckMinutes: 3, limitPct: 101, agyOnlyWhenRunning: false }, { stuckMinutes: 3, agyOnlyWhenRunning: false }],
  [{ stuckMinutes: 1.5, limitPct: 100, agyIntervalMin: 0.5, agyOnlyWhenRunning: 'false' }, { limitPct: 100 }],
  [{ stuckMinutes: 0, limitPct: 0, agyIntervalMin: 1.5 }, { agyIntervalMin: 1.5 }],
])('defaults only missing and invalid fields in %j', (saved, valid) => {
  writeFileSync(file, JSON.stringify(saved));
  expect(loadSettings(file)).toEqual({ ...DEFAULT_SETTINGS, ...valid });
});

test('saves and replaces settings without leaving temporary files', () => {
  const first = {
    stuckMinutes: 3, limitPct: 72, agyIntervalMin: 1, agyOnlyWhenRunning: false, projectsRoot: join(dir, 'projects'),
  };
  expect(parseSettings(first, 'reject')).toEqual(first);
  saveSettings(file, first);
  expect(loadSettings(file)).toEqual(first);

  const second = { ...first, limitPct: 95 };
  saveSettings(file, second);
  expect(loadSettings(file)).toEqual(second);
  expect(readdirSync(dir)).toEqual(['settings.json']);
});

test('creates missing parent directories before saving', () => {
  const nested = join(dir, 'config', 'dashboard', 'settings.json');
  const settings = { ...DEFAULT_SETTINGS, stuckMinutes: 1 };
  saveSettings(nested, settings);
  expect(loadSettings(nested)).toEqual(settings);
});

test('retries temporary rename failures and replaces the settings file', () => {
  saveSettings(file, DEFAULT_SETTINGS);
  rename.mockClear();
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    rename.mockImplementationOnce(() => { throw Object.assign(new Error(code), { code }); });
  }

  const settings = { ...DEFAULT_SETTINGS, limitPct: 95 };
  saveSettings(file, settings);
  expect(rename).toHaveBeenCalledTimes(4);
  expect(loadSettings(file)).toEqual(settings);
  expect(readdirSync(dir)).toEqual(['settings.json']);
});

test('cleans up the temporary file after three unsuccessful rename retries', () => {
  saveSettings(file, DEFAULT_SETTINGS);
  const error = Object.assign(new Error('settings file is busy'), { code: 'EBUSY' });
  rename.mockClear().mockImplementation(() => { throw error; });

  expect(() => saveSettings(file, { ...DEFAULT_SETTINGS, limitPct: 95 })).toThrow(error);
  expect(rename).toHaveBeenCalledTimes(4);
  expect(loadSettings(file)).toEqual(DEFAULT_SETTINGS);
  expect(readdirSync(dir)).toEqual(['settings.json']);
});
