import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { OfficeLayout } from '../../shared/types';
import { openAppDb, type AppDb } from '../src/db';
import { createOfficeLayoutRepo } from '../src/office/repo';
import { officeLayoutSchema } from '../src/office/schema';

let dir: string;
let db: AppDb;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-dashboard-office-'));
  db = openAppDb(dir);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function layout(over: Partial<OfficeLayout> = {}): OfficeLayout {
  const cols = 16, rows = 12;
  const tiles = Array.from({ length: cols * rows }, (_, i) => {
    const x = i % cols, y = Math.floor(i / cols);
    return x === 0 || y === 0 || x === cols - 1 || y === rows - 1 ? 'w' : 'f';
  }).join('');
  return {
    v: 1, cols, rows, tiles, palette: ['woodWarm', 'wallCream'],
    paint: Array.from(tiles, ch => (ch === 'w' ? 1 : 0)),
    furniture: [
      { id: 'd1', kind: 'desk', x: 2, y: 2, rot: 0, use: 'main:claude' },
      { id: 'd2', kind: 'desk', x: 5, y: 2, rot: 90, use: 'role:coder-1' },
      { id: 'p1', kind: 'plant', x: 9, y: 4, rot: 0 },
    ],
    appearances: { 'main:claude': 'char1', 'role:coder-1': 'char2' },
    ...over,
  };
}

function rawRow(workspaceId: string) {
  return db.raw().prepare('SELECT json, updated_at FROM office_layouts WHERE workspace_id = ?').get(workspaceId) as
    { json: string; updated_at: number } | undefined;
}

test('get returns null without a row', () => {
  expect(createOfficeLayoutRepo(db).get('ws1')).toBeNull();
});

test('save then get round-trips', () => {
  const repo = createOfficeLayoutRepo(db);
  repo.save('ws1', layout());
  expect(repo.get('ws1')).toEqual(layout());
  expect(repo.get('ws2')).toBeNull();
});

test('save overwrites the row', () => {
  const repo = createOfficeLayoutRepo(db);
  repo.save('ws1', layout());
  const next = layout({ furniture: [] });
  repo.save('ws1', next);
  expect(repo.get('ws1')).toEqual(next);
  expect(db.raw().prepare('SELECT COUNT(*) AS n FROM office_layouts').get()).toEqual({ n: 1 });
});

test('reset deletes the row', () => {
  const repo = createOfficeLayoutRepo(db);
  repo.save('ws1', layout());
  repo.reset('ws1');
  expect(repo.get('ws1')).toBeNull();
  expect(rawRow('ws1')).toBeUndefined();
  expect(() => repo.reset('ws1')).not.toThrow();
});

test('oversized layout is office-layout-too-large', () => {
  const repo = createOfficeLayoutRepo(db);
  const longId = (n: number) => `${'a'.repeat(60)}${String(n).padStart(4, '0')}`;
  const furniture = Array.from({ length: 400 }, (_, i) => ({
    id: longId(i), kind: 'k'.repeat(64), x: 1, y: 1, rot: 0 as const, use: `role:${'r'.repeat(128)}` as const,
  }));
  const appearances = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`role:${'r'.repeat(120)}${String(i).padStart(3, '0')}`, 'c'.repeat(64)]));
  const big = layout({ furniture, appearances });
  expect(officeLayoutSchema.safeParse(big).success).toBe(true);
  expect(() => repo.save('ws1', big)).toThrow(expect.objectContaining({ code: 'office-layout-too-large' }));
  expect(rawRow('ws1')).toBeUndefined();
});

test('a stored document above the size limit reads as corrupt', () => {
  const repo = createOfficeLayoutRepo(db);
  db.raw().prepare('INSERT INTO office_layouts VALUES (?, ?, ?)').run('ws1', JSON.stringify({ ...layout(), pad: 'x'.repeat(130 * 1024) }), 1);
  expect(() => repo.get('ws1')).toThrow(expect.objectContaining({ code: 'office-layout-corrupt' }));
});

test('unknown version reads as corrupt', () => {
  const repo = createOfficeLayoutRepo(db);
  db.raw().prepare('INSERT INTO office_layouts VALUES (?, ?, ?)').run('ws1', JSON.stringify({ ...layout(), v: 2 }), 1);
  expect(() => repo.get('ws1')).toThrow(expect.objectContaining({ code: 'office-layout-corrupt' }));
});

test('malformed json reads as corrupt', () => {
  const repo = createOfficeLayoutRepo(db);
  db.raw().prepare('INSERT INTO office_layouts VALUES (?, ?, ?)').run('ws1', '{', 1);
  expect(() => repo.get('ws1')).toThrow(expect.objectContaining({ code: 'office-layout-corrupt' }));
  // An explicit save replaces a corrupt row.
  repo.save('ws1', layout());
  expect(repo.get('ws1')).toEqual(layout());
});

test('save refuses an invalid layout with invalid-input and keeps the row', () => {
  const repo = createOfficeLayoutRepo(db);
  repo.save('ws1', layout());
  expect(() => repo.save('ws1', layout({ tiles: 'f' }))).toThrow(expect.objectContaining({ code: 'invalid-input' }));
  expect(repo.get('ws1')).toEqual(layout());
});

test('schema rejects tiles length mismatch, palette index out of range, duplicate furniture ids, furniture outside the grid, unknown keys', () => {
  const ok = (value: unknown) => officeLayoutSchema.safeParse(value).success;
  expect(ok(layout())).toBe(true);
  // tiles and paint length
  expect(ok(layout({ tiles: layout().tiles.slice(1) }))).toBe(false);
  expect(ok(layout({ paint: layout().paint.slice(1) }))).toBe(false);
  expect(ok(layout({ tiles: layout().tiles.replace('f', 'x') }))).toBe(false);
  // palette
  expect(ok(layout({ paint: layout().paint.map((_, i) => (i === 0 ? 2 : 0)) }))).toBe(false);
  expect(ok(layout({ paint: layout().paint.map((_, i) => (i === 0 ? -1 : 0)) }))).toBe(false);
  expect(ok(layout({ palette: [] }))).toBe(false);
  expect(ok(layout({ palette: Array.from({ length: 33 }, (_, i) => `p${i}`) }))).toBe(false);
  expect(ok(layout({ palette: ['bad id', 'wallCream'] }))).toBe(false);
  // furniture
  const desk = { id: 'd1', kind: 'desk', x: 2, y: 2, rot: 0 as const };
  expect(ok(layout({ furniture: [desk, { ...desk, x: 4 }] }))).toBe(false);
  expect(ok(layout({ furniture: [{ ...desk, x: 16 }] }))).toBe(false);
  expect(ok(layout({ furniture: [{ ...desk, y: 12 }] }))).toBe(false);
  expect(ok(layout({ furniture: [{ ...desk, x: -1 }] }))).toBe(false);
  expect(ok(layout({ furniture: [{ ...desk, rot: 45 as never }] }))).toBe(false);
  expect(ok(layout({ furniture: [{ ...desk, use: 'role:' as never }] }))).toBe(false);
  expect(ok(layout({ furniture: [{ ...desk, use: 'main:gpt' as never }] }))).toBe(false);
  expect(ok(layout({ furniture: [{ ...desk, use: 'spare' }] }))).toBe(true);
  expect(ok(layout({ furniture: Array.from({ length: 401 }, (_, i) => ({ ...desk, id: `f${i}` })) }))).toBe(false);
  // grid limits
  const grid = (cols: number, rows: number) => {
    const base = layout({ cols, rows });
    const tiles = 'f'.repeat(cols * rows);
    return { ...base, tiles, paint: Array.from(tiles, () => 0), furniture: [] };
  };
  expect(ok(grid(15, 12))).toBe(false);
  expect(ok(grid(16, 11))).toBe(false);
  expect(ok(grid(65, 12))).toBe(false);
  expect(ok(grid(16, 49))).toBe(false);
  // appearances
  expect(ok(layout({ appearances: { 'main:gpt': 'c' } }))).toBe(false);
  expect(ok(layout({ appearances: { 'role:x': '' } }))).toBe(false);
  expect(ok(layout({ appearances: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`role:r${i}`, 'c'])) }))).toBe(false);
  // unknown keys
  expect(ok({ ...layout(), extra: 1 })).toBe(false);
  expect(ok(layout({ furniture: [{ ...desk, extra: 1 } as never] }))).toBe(false);
});

test('schema accepts the documented maximums', () => {
  const ok = (value: unknown) => officeLayoutSchema.safeParse(value).success;
  const tiles = 'f'.repeat(64 * 48);
  const biggest = { ...layout(), cols: 64, rows: 48, tiles, paint: Array.from(tiles, () => 0) };
  expect(ok(biggest)).toBe(true);
  expect(ok({ ...biggest, palette: Array.from({ length: 32 }, (_, i) => `p${i}`) })).toBe(true);
  const furniture = Array.from({ length: 400 }, (_, i) => ({ id: `f${i}`, kind: 'plant', x: 1, y: 1, rot: 0 as const }));
  expect(ok(layout({ furniture }))).toBe(true);
  const appearances = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`role:r${i}`, 'c']));
  expect(ok(layout({ appearances }))).toBe(true);
});

test('schema checks sizes before parsing the elements', () => {
  const junk = (n: number) => Array.from({ length: n }, () => 'junk');
  const count = (value: unknown) => {
    const result = officeLayoutSchema.safeParse(value);
    return result.success ? 0 : result.error.issues.length;
  };
  expect(count({ ...layout(), furniture: junk(5000) })).toBeGreaterThan(0);
  expect(count({ ...layout(), furniture: junk(5000) })).toBeLessThanOrEqual(2);
  expect(count({ ...layout(), paint: junk(50000) })).toBeLessThanOrEqual(2);
  expect(count({ ...layout(), palette: junk(500) })).toBeLessThanOrEqual(2);
  const appearances = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`bad${i}`, 1]));
  expect(count({ ...layout(), appearances })).toBeLessThanOrEqual(2);
});

test('schema rejects oversized arrays without visiting their elements', () => {
  let visits = 0;
  const watched = <T>(items: T[]) => new Proxy(items, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/u.test(key)) visits++;
      return Reflect.get(target, key, receiver);
    },
  });
  const base = layout();
  for (const over of [
    { furniture: watched(Array.from({ length: 401 }, () => base.furniture[0] ?? { id: 'a', kind: 'desk', x: 1, y: 1, rot: 0 })) },
    { paint: watched(Array.from({ length: 64 * 48 + 1 }, () => 0)) },
    { palette: watched(Array.from({ length: 33 }, () => 'woodWarm')) },
  ]) {
    visits = 0;
    expect(officeLayoutSchema.safeParse({ ...base, ...over }).success).toBe(false);
    expect(visits).toBe(0);
  }
});
