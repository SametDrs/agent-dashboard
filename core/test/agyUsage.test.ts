import { readFileSync } from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { AgyUsagePoller, parseAgyUsage } from '../src/agyUsage';

const fixture = readFileSync(new URL('./fixtures/agy/usage.txt', import.meta.url), 'utf8');
const usage = fixture.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const weeklyReset = Date.UTC(2026, 11, 2, 0, 27, 35);
const fiveHourReset = Date.UTC(2026, 10, 26, 7, 7, 36);
const fixtureWindows = {
  geminiFiveHour: { usedPct: 0, resetsAt: fiveHourReset },
  geminiWeekly: { usedPct: 0, resetsAt: weeklyReset },
  argonWeekly: null,
};
const minute = 60_000;

function setup() {
  vi.useFakeTimers();
  const run = vi.fn<() => Promise<string>>().mockResolvedValue(fixture);
  const onResult = vi.fn();
  return { run, onResult, poller: new AgyUsagePoller({ run, onResult }) };
}

afterEach(() => vi.useRealTimers());

test('parses the fixture and maps remaining percentages for Gemini and optional Argon', () => {
  expect(parseAgyUsage(usage)).toEqual(fixtureWindows);

  const sample = [
    'Gemini Models\tWeekly Limit Remaining\t75%\t2026-12-02T00:27:35Z',
    'Gemini Models\tFive Hour Limit Remaining\t12.5%\t2026-11-26T07:07:36Z',
    'Claude and GPT models\tWeekly Limit Remaining\t1%\t2026-12-02T00:27:35Z',
    'Preview Argon Models\tWeekly Limit Remaining\t20%\t2026-12-02T00:27:35Z',
    'Preview Argon Models\tFive Hour Limit Remaining\t10%\t2026-11-26T07:07:36Z',
  ].join('\n');
  expect(parseAgyUsage(sample)).toEqual({
    geminiFiveHour: { usedPct: 87.5, resetsAt: fiveHourReset },
    geminiWeekly: { usedPct: 25, resetsAt: weeklyReset },
    argonWeekly: { usedPct: 80, resetsAt: weeklyReset },
  });
});

test('parses BOM and CRLF in the saved fixture', () => {
  expect(parseAgyUsage(fixture)).toEqual(fixtureWindows);
});

test('maps epoch sentinel and unparseable reset times to null', () => {
  expect(parseAgyUsage([
    'Gemini Models\tWeekly Limit Remaining\t75%\t1970-01-01T00:00:00Z',
    'Gemini Models\tFive Hour Limit Remaining\t50%\tinvalid',
  ].join('\n'))).toEqual({
    geminiFiveHour: { usedPct: 50, resetsAt: null },
    geminiWeekly: { usedPct: 25, resetsAt: null },
    argonWeekly: null,
  });
});

test('clamps the polling interval to one minute and stops scheduled polling', async () => {
  const { run, poller } = setup();
  poller.configure(0.25, false);

  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(minute - 1);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(minute);
  expect(run).toHaveBeenCalledTimes(3);

  poller.stop();
  await vi.advanceTimersByTimeAsync(minute);
  expect(run).toHaveBeenCalledTimes(3);
});

test('polls only while agy is running when onlyWhenRunning is enabled', async () => {
  const { run, poller } = setup();
  poller.configure(1, true);
  poller.setAgyRunning(false);
  await vi.advanceTimersByTimeAsync(2 * minute);
  expect(run).not.toHaveBeenCalled();

  poller.setAgyRunning(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(minute);
  expect(run).toHaveBeenCalledTimes(2);

  poller.setAgyRunning(false);
  await vi.advanceTimersByTimeAsync(minute);
  expect(run).toHaveBeenCalledTimes(2);
});

test('a timeout keeps the last successful windows and timestamp and reports an error', async () => {
  const { run, onResult, poller } = setup();
  vi.setSystemTime(1000);
  await poller.refresh();
  expect(onResult).toHaveBeenLastCalledWith({ ...fixtureWindows, updatedAt: 1000, error: null });

  run.mockRejectedValueOnce(new Error('agy usage timed out'));
  vi.setSystemTime(1000 + minute);
  await poller.refresh();
  expect(onResult).toHaveBeenLastCalledWith({
    ...fixtureWindows,
    updatedAt: 1000,
    error: 'agy usage timed out',
  });

  vi.setSystemTime(1000 + 2 * minute);
  await poller.refresh();
  expect(onResult).toHaveBeenLastCalledWith({
    ...fixtureWindows,
    updatedAt: 1000 + 2 * minute,
    error: null,
  });
});

test('refresh runs immediately while agy is idle and delays the next scheduled poll', async () => {
  const { run, onResult, poller } = setup();
  poller.configure(1, true);
  poller.setAgyRunning(false);
  await vi.advanceTimersByTimeAsync(minute - 1);

  await poller.refresh();
  expect(run).toHaveBeenCalledTimes(1);
  expect(onResult).toHaveBeenCalledTimes(1);

  poller.setAgyRunning(true);
  await vi.advanceTimersByTimeAsync(minute - 1);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(2);
});

test('missing Gemini lines clear their windows and report an error', async () => {
  const { run, onResult, poller } = setup();
  vi.setSystemTime(1000);
  await poller.refresh();

  run.mockResolvedValueOnce(usage.split('\n').filter(line => line.startsWith('Claude')).join('\n'));
  vi.setSystemTime(1000 + minute);
  await poller.refresh();
  expect(onResult).toHaveBeenLastCalledWith({
    geminiFiveHour: null,
    geminiWeekly: null,
    argonWeekly: null,
    updatedAt: 1000,
    error: 'agy:incomplete',
  });
});
