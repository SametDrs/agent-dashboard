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
