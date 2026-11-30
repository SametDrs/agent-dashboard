import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { readStatusline } from '../src/readers/statusline';

let dir: string, file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statusline-reader-'));
  file = path.join(dir, 'fixture.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

test('maps session, limits, epoch and ISO reset times, context and file update time', () => {
  fs.writeFileSync(file, JSON.stringify({
    session_id: 'fixture',
    rate_limits: {
      five_hour: { used_percentage: 0, resets_at: 1720000000 },
      seven_day: { used_percentage: 45.5, resets_at: '2026-10-01T12:30:00+03:00' },
    },
    context_window: { used_percentage: 67 },
  }));
  fs.utimesSync(file, 1700000000, 1700000000);
  expect(readStatusline(file)).toEqual({
    sessionId: 'fixture', fiveHour: { usedPct: 0, resetsAt: 1720000000000 },
    weekly: { usedPct: 45.5, resetsAt: Date.UTC(2026, 9, 1, 9, 30) },
    contextPct: 67, at: 1700000000000,
  });
});

test('missing or invalid reset times, percentages and context stay unknown', () => {
  const write = (rate_limits: unknown) => fs.writeFileSync(file, JSON.stringify({ session_id: 'fixture', rate_limits }));
  write({ five_hour: { used_percentage: 15 }, seven_day: { used_percentage: 3, resets_at: 'bad' } });
  expect(readStatusline(file)).toMatchObject({
    fiveHour: { usedPct: 15, resetsAt: null }, weekly: { usedPct: 3, resetsAt: null }, contextPct: null,
  });
  write({ five_hour: { used_percentage: 'unknown' } });
  expect(readStatusline(file)).toMatchObject({ fiveHour: null, weekly: null, contextPct: null });
  write({ seven_day: { used_percentage: 0, resets_at: '0' } });
  expect(readStatusline(file)?.weekly).toEqual({ usedPct: 0, resetsAt: 0 });
});

test('missing file, partial JSON or invalid session ID returns null', () => {
  expect(readStatusline(file)).toBeNull();
  for (const text of ['{', 'null', '{}', '{"session_id":" "}', '{"session_id":1}']) {
    fs.writeFileSync(file, text);
    expect(readStatusline(file)).toBeNull();
  }
});

test('only published *.json snapshots are read, never a complete bridge temp', () => {
  const content = JSON.stringify({ session_id: 'fixture', context_window: { used_percentage: 5 } });
  for (const name of ['0123abcd-aaaa-bbbb-cccc-dddddddddddd.tmp', 'fixture.json.tmp', 'fixture']) {
    const other = path.join(dir, name);
    fs.writeFileSync(other, content);
    expect(readStatusline(other)).toBeNull();
  }
  fs.writeFileSync(file, content);
  expect(readStatusline(file)).toMatchObject({ sessionId: 'fixture', contextPct: 5 });
});
