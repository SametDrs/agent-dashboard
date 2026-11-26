import { test, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgyModel, readAgyConversation } from '../src/readers/agy';
import { aiStep, buildAgyDb, errStep, genRow, userStep } from './helpers/agyFixture';

let dir: string, db: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-'));
  db = path.join(dir, '11111111-2222-3333-4444-555555555555.db');
  buildAgyDb(db, {
    workspaceUri: 'file:///C:/Users/u/Desktop/projects/demo',
    gen: [genRow('gemini-4-hydrogen', 3000, 200, 0), genRow('gemini-4-hydrogen', 520, 44, 173649)],
    steps: [userStep('lorem', 1000), aiStep('thinking', 1001, { name: 'read_file', args: '{"Path":"x"}' }), errStep('boom', 1002), aiStep('all done', 1003)],
  });
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

test('readAgyConversation reads model, cwd, tokens, steps', () => {
  const c = readAgyConversation(db)!;
  expect(c.cascadeId).toBe('11111111-2222-3333-4444-555555555555');
  expect(c.model.model()).toBe('gemini-4-hydrogen');
  expect(c.cwd).toBe('C:\\Users\\u\\Desktop\\projects\\demo');
  expect(c.model.tokens()).toEqual({ input: 3520, output: 244, cache: 173649 });
  expect(c.model.task()).toBe('lorem');
  expect(c.model.steps()).toBe(4);
  expect(c.maxIdx).toBe(3);
  expect(c.model.startedAt()).toBe(1000000);
  expect(c.model.lastEventAt()).toBe(1003000);
  expect(c.model.finished()).toBe('done');
  expect(c.model.conv().map((l) => l.kind)).toEqual(['user', 'ai', 'tool', 'out', 'ai']);
});
test('locked/missing/garbage db returns null, no throw', () => {
  expect(readAgyConversation(path.join(dir, 'nope.db'))).toBeNull();
  const bad = path.join(dir, 'bad.db');
  fs.writeFileSync(bad, 'not a database at all');
  expect(readAgyConversation(bad)).toBeNull();
});
test('sinceIdx re-reads a few steps before it; maxIdx comes from rows read', () => {
  const f = path.join(dir, 'many.db');
  buildAgyDb(f, { workspaceUri: 'file:///C:/x', gen: [], steps: Array.from({ length: 10 }, (_, i) => userStep('m' + i, i + 1)) });
  const c = readAgyConversation(f, 9)!;
  expect(c.model.steps()).toBe(6); // idx 4..9
  expect(c.maxIdx).toBe(9);
  expect(readAgyConversation(db, 1)!.maxIdx).toBe(3);
});
test('step updated in place replaces by idx, no duplicates; seq unique and monotonic', () => {
  const row = (i: number, st: ReturnType<typeof aiStep>, status = 3) => ({
    idx: i, step_type: st.step_type, status, metadata: st.metadata, error_details: st.err, step_payload: st.payload,
  });
  const m = new AgyModel();
  m.ingest([row(0, userStep('lorem', 1)), row(1, aiStep('thinking', 2, { name: 'read_file', args: '{}' }), 1)]);
  expect(m.openToolCall()).toBe(true);
  m.ingest([row(1, aiStep('thinking', 2, { name: 'read_file', args: '{}' }), 3), row(2, aiStep('bye', 3))]);
  expect(m.steps()).toBe(3);
  expect(m.conv().map((l) => l.kind)).toEqual(['user', 'ai', 'tool', 'ai']);
  const seqs = m.conv().map((l) => l.seq);
  expect(new Set(seqs).size).toBe(seqs.length);
  expect([...seqs].sort((x, y) => x - y)).toEqual(seqs);
  expect(m.finished()).toBe('done');
});
test('takeRewritten flags in-place changes at or below the previous last seq, not appends', () => {
  const row = (i: number, st: ReturnType<typeof aiStep>, status = st.status) => ({
    idx: i, step_type: st.step_type, status, metadata: st.metadata, error_details: st.err, step_payload: st.payload,
  });
  const m = new AgyModel();
  const running = { ...errStep('x', 3), err: null };
  m.ingest([row(0, userStep('go', 1)), row(1, aiStep('plan', 2, { name: 'run', args: '{}' })), row(2, running, 1)]);
  expect(m.takeRewritten()).toBe(false);
  // An unchanged re-read (REREAD) plus a new step and the running step erroring in one batch: all appends.
  m.ingest([row(1, aiStep('plan', 2, { name: 'run', args: '{}' })), row(2, errStep('early', 3)), row(3, aiStep('next', 4))]);
  expect(m.takeRewritten()).toBe(false);
  expect(m.conv().map((l) => l.seq)).toEqual([0, 4, 5, 8, 12]);
  // Error text of an already sent step changes.
  m.ingest([row(2, errStep('late', 3))]);
  expect(m.takeRewritten()).toBe(true);
  expect(m.takeRewritten()).toBe(false);
  // Growing AI text of the newest sent step.
  m.ingest([row(3, aiStep('next and more', 4))]);
  expect(m.takeRewritten()).toBe(true);
  // A tool call added to the newest step lands above the last seq: append.
  m.ingest([row(3, aiStep('next and more', 4, { name: 'grep', args: '{}' }))]);
  expect(m.takeRewritten()).toBe(false);
  // A line removed at the last seq.
  m.ingest([row(3, aiStep('next and more', 4)), row(4, aiStep('tail', 5))]);
  expect(m.takeRewritten()).toBe(true);
  // A step with lines inserted below the last seq.
  m.ingest([row(6, aiStep('after gap', 7))]);
  expect(m.takeRewritten()).toBe(false);
  m.ingest([row(5, aiStep('gap', 6))]);
  expect(m.takeRewritten()).toBe(true);
  m.ingest([row(4, aiStep('tail', 9))]); // timestamp change of a sent line
  expect(m.takeRewritten()).toBe(true);
});
test('workspace URI is percent-decoded, keeps non-ASCII, stops at non-URI char', () => {
  const f = path.join(dir, 'uri.db');
  buildAgyDb(f, { workspaceUri: 'file:///C:/Users/M%C3%BCnchen/a%20b/M\u00fcnchen"zz', gen: [], steps: [userStep('x', 1)] });
  expect(readAgyConversation(f)!.cwd).toBe('C:\\Users\\M\u00fcnchen\\a b\\M\u00fcnchen');
});
test('tokens null when no usage rows', () => {
  const f = path.join(dir, 'nousage.db');
  buildAgyDb(f, { workspaceUri: 'file:///C:/x', gen: [], steps: [userStep('lorem', 1)] });
  expect(readAgyConversation(f)!.model.tokens()).toBeNull();
});
