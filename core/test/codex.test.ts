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

test('limits retain the last valid reading for each window across partial token counts', () => {
  const r = rollout(records.slice(0, 6));
  const first = r.limits();
  expect(first).toMatchObject({ fiveHour: { usedPct: 3 }, weekly: { usedPct: 4 } });
  r.ingest(records.slice(6));
  expect(r.limits()).toMatchObject({ fiveHour: { usedPct: 22 }, weekly: { usedPct: 14 }, at: start + 10_000 });
  expect(rollout().limits()).toEqual(r.limits());

  const count = (offset: number, rate_limits: object) => ({
    type: 'event_msg', timestamp: new Date(start + offset).toISOString(),
    payload: { type: 'token_count', rate_limits },
  });
  r.ingest([count(12_000, { primary: { window_minutes: 300, used_percent: 23 } })]);
  expect(r.limits()).toMatchObject({ fiveHour: { usedPct: 23 }, weekly: { usedPct: 14 }, at: start + 12_000 });
  r.ingest([count(13_000, { secondary: { window_minutes: 10080, used_percent: 15 } })]);
  expect(r.limits()).toMatchObject({ fiveHour: { usedPct: 23 }, weekly: { usedPct: 15 }, at: start + 13_000 });
  r.ingest([count(14_000, {
    primary: { window_minutes: 60, used_percent: 99 },
    secondary: { window_minutes: 1440, used_percent: 98 },
  })]);
  expect(r.limits()).toMatchObject({ fiveHour: { usedPct: 23 }, weekly: { usedPct: 15 } });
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

test('a shell command recorded inside an exec wrapper counts as one tool step', () => {
  const r = rollout([{ type: 'response_item', payload: {
    type: 'custom_tool_call', name: 'exec', call_id: 'call_wrapper', input: 'await tools.exec_command({cmd: "echo hi"})',
  } }]);
  r.ingest([
    { type: 'event_msg', payload: { type: 'item_completed', item: {
      type: 'CommandExecution', id: 'exec-command', command: ['echo', 'hi'], aggregated_output: 'hi',
    } } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_wrapper', output: 'wrapper output' } },
  ]);
  expect(r.conv().map(({ kind, text }) => [kind, text])).toEqual([['tool', 'echo hi'], ['out', 'hi']]);
  expect(r.steps()).toBe(1);
  expect(r.openToolCall()).toBe(false);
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

function patchCall(call_id: string, ...lines: string[]) {
  return { type: 'response_item', payload: {
    type: 'custom_tool_call', name: 'apply_patch', call_id,
    input: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n'),
  } };
}

function patchEnd(call_id: string, success: boolean, changes: object) {
  return { type: 'event_msg', payload: { type: 'patch_apply_end', call_id, success, changes } };
}

test('a raw delete shows its file and structured patch changes supply the deleted contents', () => {
  const r = rollout([patchCall('call_patch', '*** Delete File: old.txt', '*** Add File: new.txt', '+new')]);
  const added = { path: 'new.txt', added: 1, removed: 0, unified: '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,1 @@\n+new' };
  expect(r.diffs()).toEqual([
    { path: 'old.txt', added: 0, removed: 0, unified: '--- a/old.txt\n+++ /dev/null' },
    added,
  ]);
  r.ingest([patchEnd('call_patch', true, {
    'old.txt': { type: 'delete', content: 'first\nsecond\n' },
    'new.txt': { type: 'add', content: 'new\n' },
  })]);
  expect(r.diffs()).toEqual([
    { path: 'old.txt', added: 0, removed: 2, unified: '--- a/old.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-first\n-second' },
    added,
  ]);
});

test('a failed patch removes its raw diff while preserving a successful change to the same file', () => {
  const r = rollout([patchEnd('call_ok', true, { 'note.txt': { type: 'add', content: 'original\n' } })]);
  const applied = r.diffs();
  r.ingest([patchCall('call_failed', '*** Update File: note.txt', '@@', '-original', '+replacement')]);
  expect(r.diffs()[0].unified).toContain('+replacement');
  r.ingest([patchEnd('call_failed', false, {
    'note.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-original\n+replacement' },
  })]);
  expect(r.diffs()).toEqual(applied);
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
