import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { DailyTokens } from '../src/daily';

const today = '2025-03-11';
let tempDir: string;
let cacheFile: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'daily-tokens-'));
  cacheFile = join(tempDir, 'cache', 'daily.json');
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('totals contributions per provider and day', () => {
  const daily = new DailyTokens(cacheFile);
  daily.update('claude-a', 1, { '2025-03-10': 5, [today]: 10 }, 'claude');
  daily.update('claude-b', 2, { [today]: 20 }, 'claude');
  daily.update('codex-a', 3, { '2025-03-10': 40, [today]: 30 }, 'codex');
  daily.update('agy-a', 4, { [today]: 50 }, 'agy');

  expect(daily.last7(today).slice(-2)).toEqual([
    { day: '2025-03-10', claude: 5, codex: 40, agy: 0 },
    { day: today, claude: 30, codex: 30, agy: 50 },
  ]);
});

test('updating the same file replaces its contribution', () => {
  const daily = new DailyTokens(cacheFile);
  daily.update('session-a', 1, { '2025-03-10': 8, [today]: 10 }, 'claude');
  daily.update('session-b', 1, { [today]: 7 }, 'claude');
  daily.update('session-a', 2, { [today]: 4 }, 'claude');

  expect(daily.last7(today).slice(-2)).toEqual([
    { day: '2025-03-10', claude: 0, codex: 0, agy: 0 },
    { day: today, claude: 11, codex: 0, agy: 0 },
  ]);
});

test('isFresh requires a cached file with the same mtime', () => {
  const daily = new DailyTokens(cacheFile);
  daily.update('session', 12.5, { [today]: 10 }, 'codex');

  expect(daily.isFresh('session', 12.5)).toBe(true);
  expect(daily.isFresh('session', 13)).toBe(false);
  expect(daily.isFresh('missing', 12.5)).toBe(false);
});

test('last7 fills seven calendar days ending today and excludes future days', () => {
  const daily = new DailyTokens(cacheFile);
  daily.update('session', 1, { '2024-02-29': 17, '2024-03-04': 19 }, 'agy');

  expect(daily.last7('2024-03-03')).toEqual([
    { day: '2024-02-26', claude: 0, codex: 0, agy: 0 },
    { day: '2024-02-27', claude: 0, codex: 0, agy: 0 },
    { day: '2024-02-28', claude: 0, codex: 0, agy: 0 },
    { day: '2024-02-29', claude: 0, codex: 0, agy: 17 },
    { day: '2024-03-01', claude: 0, codex: 0, agy: 0 },
    { day: '2024-03-02', claude: 0, codex: 0, agy: 0 },
    { day: '2024-03-03', claude: 0, codex: 0, agy: 0 },
  ]);
});

test('prunes files whose newest day is more than seven days before today', async () => {
  const daily = new DailyTokens(cacheFile);
  daily.update('expired', 100, { '2025-03-03': 10, '2025-03-01': 5 }, 'claude');
  daily.update('boundary', 1, { '2025-03-04': 20 }, 'codex');
  daily.update('retained', 2, { '2025-03-05': 30, '2025-03-01': 5 }, 'agy');

  expect(daily.last7(today)[0]).toEqual({ day: '2025-03-05', claude: 0, codex: 0, agy: 30 });
  expect(daily.isFresh('expired', 100)).toBe(false);
  expect(daily.isFresh('boundary', 1)).toBe(true);
  expect(daily.isFresh('retained', 2)).toBe(true);
  await daily.save();
  expect(new DailyTokens(cacheFile).isFresh('expired', 100)).toBe(false);
});

test('save creates the cache directory and restores contributions and mtimes', async () => {
  const daily = new DailyTokens(cacheFile);
  daily.update('session', 41, { [today]: 25 }, 'codex');
  await daily.save();

  const restored = new DailyTokens(cacheFile);
  expect(restored.isFresh('session', 41)).toBe(true);
  expect(restored.last7(today).at(-1)).toEqual({ day: today, claude: 0, codex: 25, agy: 0 });

  restored.update('session', 42, { [today]: 30 }, 'codex');
  await restored.save();
  expect(new DailyTokens(cacheFile).last7(today).at(-1)?.codex).toBe(30);
});

test('starts empty when the cache file is missing', () => {
  const daily = new DailyTokens(cacheFile);

  expect(daily.isFresh('session', 1)).toBe(false);
  expect(daily.last7(today).every(({ claude, codex, agy }) => claude === 0 && codex === 0 && agy === 0)).toBe(true);
});

test.each(['{', 'null', '{"session":{"mtime":1,"provider":"unknown","perDay":{"2025-03-11":50}}}'])(
  'starts empty with corrupt cache contents %s', async (contents) => {
    await mkdir(dirname(cacheFile));
    await writeFile(cacheFile, contents);

    const daily = new DailyTokens(cacheFile);
    expect(daily.isFresh('session', 1)).toBe(false);
    expect(daily.last7(today).at(-1)).toEqual({ day: today, claude: 0, codex: 0, agy: 0 });
  },
);
