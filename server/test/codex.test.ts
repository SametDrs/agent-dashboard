import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { CodexRollout } from '../src/readers/codex';

const cwd = 'C:\\Users\\u\\Desktop\\projects\\x';
const start = Date.UTC(2026, 10, 26, 10);
const records = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex', 'rollout.jsonl'), 'utf8')
  .trimEnd().split('\n').map((line) => JSON.parse(line));

function rollout(input: unknown[] = records): CodexRollout {
  const r = new CodexRollout();
  r.ingest(input);
  return r;
}

test('meta from session_meta', () => {
  const r = rollout();
  expect(r.meta()).toEqual({
    sessionId: '11111111-1111-4111-8111-111111111111',
    cwd, ts: start, originator: 'codex_exec', source: 'exec',
  });
  expect(r.startedAt()).toBe(start);
  expect(r.model()).toBe('codex-fixture');
  expect(r.task()).toBe('lorem');
  const { id, ...payload } = records[0].payload;
  expect(rollout([{ ...records[0], payload: { ...payload, session_id: id } }]).meta()).toEqual(r.meta());
});

test('limits from last token_count: primary=5h (300), secondary=weekly (10080)', () => {
  const r = rollout(records.slice(0, 6));
  const first = r.limits();
  expect(first).toMatchObject({ fiveHour: { usedPct: 3 }, weekly: { usedPct: 4 } });
  r.ingest(records.slice(6));
  expect(r.limits()).toMatchObject({ fiveHour: { usedPct: 22 }, weekly: { usedPct: 14 }, at: start + 10_000 });
  expect(rollout().limits()).toEqual(r.limits());
});

test('resets_at seconds become milliseconds since epoch', () => {
  expect(rollout().limits()).toMatchObject({
    fiveHour: { resetsAt: 1795683600000 },
    weekly: { resetsAt: 1796259600000 },
  });
  const r = rollout([{ type: 'event_msg', timestamp: records[5].timestamp, payload: {
    type: 'token_count',
    rate_limits: { primary: { window_minutes: 60, used_percent: 99 }, secondary: { window_minutes: 10080, used_percent: 0 } },
  } }]);
  expect(r.limits()).toEqual({ fiveHour: null, weekly: { usedPct: 0, resetsAt: null }, at: start + 3000 });
});

test('tokens exclude cached input and count the reasoning already included in output', () => {
  const r = rollout(records.slice(0, 6));
  expect(r.tokens()).toEqual({ input: 75, cache: 25, output: 30 });
  r.ingest(records.slice(6));
  expect(r.tokens()).toEqual({ input: 100, cache: 40, output: 36 });
  expect(rollout([]).tokens()).toBeNull();
});

test('unknown event type is ignored and replay leaves the transcript unchanged', () => {
  const r = rollout(records.slice(0, 7));
  expect(r.openToolCall()).toBe(true);
  r.ingest(records.slice(7));
  expect(r.openToolCall()).toBe(false);
  expect(r.now()).toBe('done');
  const lines = r.conv().slice();
  expect(lines.map(({ kind, text }) => [kind, text])).toEqual([
    ['user', 'lorem'], ['tool', 'exec_command echo lorem'], ['out', 'lorem'],
    ['tool', 'echo ipsum'], ['out', 'ipsum'], ['tool', 'apply_patch'], ['ai', 'done'],
  ]);
  expect(lines.map(({ seq }) => seq)).toEqual(lines.map((_, i) => i));
  r.ingest([null, 0, { type: 'event_msg', payload: null }, {
    type: 'event_msg', timestamp: '2026-11-26T23:00:00Z', payload: { type: 'unknown_event', message: 'ignored' },
  }, ...structuredClone(records)]);
  expect(r.conv()).toEqual(lines);
  expect(r.steps()).toBe(3);
  expect(r.diffs()).toHaveLength(2);
  expect(r.lastEventAt()).toBe(start + 11_000);
});

test('apply_patch becomes FileDiff', () => {
  expect(rollout().diffs()).toEqual([
    { path: `${cwd}\\note.txt`, added: 2, removed: 1, unified: `--- a/${cwd}\\note.txt\n+++ b/${cwd}\\note.txt\n@@ -1,2 +1,3 @@\n keep\n-old\n+new\n+extra` },
    { path: `${cwd}\\added.txt`, added: 1, removed: 0, unified: `--- /dev/null\n+++ b/${cwd}\\added.txt\n@@ -0,0 +1,1 @@\n+lorem` },
  ]);
  const file = `${cwd}\\raw.txt`;
  const raw = rollout([{ type: 'response_item', payload: {
    type: 'custom_tool_call', name: 'apply_patch', call_id: '88888888-8888-4888-8888-888888888888',
    input: ['*** Begin Patch', `*** Add File: ${file}`, '+lorem', '*** End Patch'].join('\n'),
  } }]);
  expect(raw.diffs()).toEqual([
    { path: file, added: 1, removed: 0, unified: `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,1 @@\n+lorem` },
  ]);
});

test('task complete finishes done and an error finishes err', () => {
  const r = rollout(records.slice(0, -1));
  expect(r.finished()).toBeNull();
  r.ingest(records.slice(-1));
  expect(r.finished()).toBe('done');
  r.ingest([{ type: 'event_msg', timestamp: '2026-11-26T10:00:12Z', payload: { type: 'task_started' } }]);
  expect(r.finished()).toBeNull();
  r.ingest([{ type: 'event_msg', timestamp: '2026-11-26T10:00:13Z', payload: { type: 'error', message: 'synthetic error' } }]);
  expect(r.finished()).toBe('err');
});
