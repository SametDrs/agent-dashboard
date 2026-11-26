import { test, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  ClaudeTranscript, encodeCwd, findCliCalls, readClaudeSessionFile, readSubagentMeta, transcriptPath,
} from '../src/readers/claude';

const dir = path.join(__dirname, 'fixtures', 'claude');
const load = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const full = () => { const t = new ClaudeTranscript(); t.ingest(load('main.jsonl')); return t; };

test('tokens sum assistant usage per message id; input excludes cache reads', () => {
  // m1 appears on 2 lines and must count once
  expect(full().tokens()).toEqual({ input: 35, output: 26, cache: 1110 });
  expect(new ClaudeTranscript().tokens()).toBeNull();
});
test('model, task, steps, timestamps', () => {
  const t = full();
  expect(t.model()).toBe('claude-opus-5-5');
  expect(t.task()).toBe('lorem');
  expect(t.steps()).toBe(3);
  expect(t.startedAt()).toBe(Date.UTC(2026, 10, 26, 10, 0, 0));
  expect(t.lastEventAt()).toBe(Date.UTC(2026, 10, 26, 10, 0, 8));
  expect(t.finished()).toBe('done');
});
test('conv maps user/assistant text/tool_use/tool_result to ConvLine kinds; thinking omitted', () => {
  const c = full().conv();
  expect(c.map((l) => l.kind)).toEqual(['user', 'ai', 'tool', 'out', 'tool', 'out', 'tool', 'out', 'ai']);
  expect(c.map((l) => l.seq)).toEqual(c.map((_, i) => i));
  expect(c.some((l) => l.text === 'meta lorem')).toBe(false);
  expect(c[6].text).toMatch(/^Write /);
  expect(c[7].text).toBe('created');
});
test('tool_result longer than 40 lines is kept whole (UI folds it)', () => {
  const out = full().conv().find((l) => l.kind === 'out')!;
  expect(out.text.split('\n').length).toBe(46);
});
test('ingesting the same records twice is idempotent', () => {
  const t = full(); t.ingest(load('main.jsonl'));
  expect(t.conv().length).toBe(9);
  expect(t.tokens()).toEqual({ input: 35, output: 26, cache: 1110 });
});
test('openToolCall true when last tool_use has no tool_result', () => {
  const recs = load('main.jsonl');
  const t = new ClaudeTranscript();
  t.ingest(recs.slice(0, 10)); // up to the Write tool_use, no result yet
  expect(t.openToolCall()).toBe(true);
  expect(t.finished()).toBeNull();
  t.ingest(recs.slice(10));
  expect(t.openToolCall()).toBe(false);
});
test('diffs from Edit and Write produce unified diff with added/removed counts', () => {
  const d = full().diffs();
  expect(d).toHaveLength(2);
  expect(d[0]).toMatchObject({ added: 2, removed: 1 });
  expect(d[0].unified).toContain('-two');
  expect(d[0].unified).toContain('+TWO');
  expect(d[0].unified).toContain('+four');
  expect(d[1]).toMatchObject({ added: 2, removed: 0 });
});
test('findCliCalls extracts codex session id from tool_result', () => {
  const calls = findCliCalls(full());
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ provider: 'codex', resultSessionId: '01a20ff5-6039-76d2-9de9-aa1279ad3cc0', toolUseId: 'toolu_t1' });
});
test('subagent meta finished:true -> finished() === "done"', () => {
  const m = readSubagentMeta(path.join(dir, 'subagent.meta.json'))!;
  expect(m).toMatchObject({ agentType: 'coder', model: 'claude-sonnet-5-5', finished: true, toolUseId: 'toolu_t0' });
  const t = new ClaudeTranscript(); t.ingest(load('subagent.jsonl'));
  expect(t.finished()).toBe('done');
  expect(t.task()).toBe('lorem');
  expect(readSubagentMeta(path.join(dir, 'nope.json'))).toBeNull();
});
test('session file', () => {
  expect(readClaudeSessionFile(path.join(dir, 'session.json'))).toEqual({
    pid: 4242, sessionId: '11111111-1111-4111-8111-111111111111', cwd: 'C:\\Users\\u\\Desktop\\projects\\demo',
    startedAt: 1795636232789, status: 'busy', updatedAt: 1795658964278,
  });
  expect(readClaudeSessionFile(path.join(dir, 'main.jsonl'))).toBeNull();
});
test('unknown / malformed records are ignored', () => {
  const t = new ClaudeTranscript();
  t.ingest([null, 5, 'x', { type: 'assistant' }, { type: 'user', message: { content: 7 } }, { type: 'weird' }]);
  expect(t.conv()).toEqual([]);
});
test('encodeCwd', () => {
  expect(encodeCwd('C:\\Users\\u\\Desktop\\projects')).toBe('C--Users-u-Desktop-projects');
  expect(transcriptPath('P', 'C:\\Users\\u', 'sid')).toBe(path.join('P', 'C--Users-u', 'sid.jsonl'));
});
