import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { openAppDb, type AppDb } from '../src/db';
import { createLayoutRepo } from '../src/layouts/repo';

let dir: string;
let db: AppDb;
const doc = { v: 1, dock: { custom: ['opaque', { nested: true }] } } as const;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-dashboard-layout-'));
  db = openAppDb(dir);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('saves, renames, deletes and lists layouts', () => {
  const repo = createLayoutRepo(db);
  const { id } = repo.save(null, ' Office ', doc);
  expect(repo.list()).toEqual([{ id, name: 'Office', updatedAt: expect.any(Number) }]);
  expect(repo.get(id)).toEqual(doc);
  expect(() => repo.save(null, 'office', doc)).toThrow(expect.objectContaining({ code: 'layout-name-taken' }));
  expect(() => repo.save(null, 'Étage', doc)).not.toThrow();
  expect(() => repo.save(null, 'étage', doc)).toThrow(expect.objectContaining({ code: 'layout-name-taken' }));
  repo.rename(id, 'Work');
  expect(repo.list()).toContainEqual({ id, name: 'Work', updatedAt: expect.any(Number) });
  const updated = { v: 1, dock: { changed: true } } as const;
  expect(repo.save(id, 'Work', updated).id).toBe(id);
  expect(repo.get(id)).toEqual(updated);
  repo.delete(id);
  expect(repo.get(id)).toBeNull();
  expect(repo.list()).not.toContainEqual(expect.objectContaining({ id }));
});

test('rejects oversized docs, bad names and the 51st layout', () => {
  const repo = createLayoutRepo(db);
  const overhead = Buffer.byteLength(JSON.stringify({ v: 1, dock: { text: '' } }));
  const text = 'é'.repeat((256 * 1024 - overhead) / 2);
  const boundary = { v: 1, dock: { text: text.padEnd(256 * 1024 - overhead - text.length, 'a') } } as const;
  repo.save(null, 'Boundary', boundary);
  expect(() => repo.save(null, 'Large', { v: 1, dock: { text: boundary.dock.text + 'é' } }))
    .toThrow(expect.objectContaining({ code: 'layout-too-large' }));
  expect(() => repo.save(null, '   ', doc)).toThrow(expect.objectContaining({ code: 'layout-name-invalid' }));
  expect(() => repo.save(null, 'x'.repeat(65), doc)).toThrow(expect.objectContaining({ code: 'layout-name-invalid' }));
  for (let i = 1; i < 50; i++) repo.save(null, `Layout ${i}`, doc);
  expect(() => repo.save(null, 'Overflow', doc)).toThrow(expect.objectContaining({ code: 'layout-limit' }));
  expect(repo.list()).toHaveLength(50);
});

test('rejects a layout name with a control character', () => {
  const repo = createLayoutRepo(db);
  expect(() => repo.save(null, 'Office\n', doc)).toThrow(expect.objectContaining({ code: 'layout-name-invalid' }));
});

test('saving a layout with an unknown id returns layout-not-found', () => {
  const repo = createLayoutRepo(db);
  expect(() => repo.save('missing', 'Office', doc)).toThrow(expect.objectContaining({ code: 'layout-not-found' }));
  expect(repo.list()).toEqual([]);
});

test('renaming a layout to its own name with different case succeeds', () => {
  const repo = createLayoutRepo(db);
  const { id } = repo.save(null, 'Office', doc);
  repo.rename(id, 'OFFICE');
  expect(repo.list()).toEqual([{ id, name: 'OFFICE', updatedAt: expect.any(Number) }]);
});

test('current layout survives reopen and a corrupt settings value reads as null', () => {
  const repo = createLayoutRepo(db);
  expect(repo.getCurrent()).toBeNull();
  repo.setCurrent({ template: 'office' });
  expect(repo.getCurrent()).toEqual({ template: 'office' });
  repo.setCurrent({ doc });
  expect(repo.getCurrent()).toEqual({ doc });
  const { id } = repo.save(null, 'Office', doc);
  repo.setCurrent({ layoutId: id, doc });
  db.close();

  db = openAppDb(dir);
  const reopened = createLayoutRepo(db);
  expect(reopened.getCurrent()).toEqual({ layoutId: id, doc });
  db.setSetting('layout.current', '{bad');
  expect(reopened.getCurrent()).toBeNull();
  db.setSetting('layout.current', '{"doc":{"v":2,"dock":{}}}');
  expect(reopened.getCurrent()).toBeNull();
});
