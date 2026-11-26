import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { DEFAULT_SETTINGS } from '../../shared/types';
import { loadSettings, saveSettings } from '../src/settings';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-dashboard-settings-'));
  file = join(dir, 'settings.json');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('falls back to defaults when the settings file is missing', () => {
  expect(loadSettings(file)).toEqual(DEFAULT_SETTINGS);
});

test.each(['{"stuckMinutes":', 'null', '{"stuckMinutes":"5"}'])(
  'falls back to defaults for invalid settings %s',
  (content) => {
    writeFileSync(file, content);
    expect(loadSettings(file)).toEqual(DEFAULT_SETTINGS);
  },
);

test('saves and replaces settings without leaving temporary files', () => {
  const first = { stuckMinutes: 3, limitPct: 72, agyIntervalMin: 1, agyOnlyWhenRunning: false };
  saveSettings(file, first);
  expect(loadSettings(file)).toEqual(first);

  const second = { ...first, limitPct: 95 };
  saveSettings(file, second);
  expect(loadSettings(file)).toEqual(second);
  expect(readdirSync(dir)).toEqual(['settings.json']);
});
