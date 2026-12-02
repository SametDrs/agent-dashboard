import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { openAppDb } from '../src/db';
import { DatabaseSync } from '../src/util/sqlite';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agent-dashboard-db-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

function userVersion(file: string) {
  const handle = new DatabaseSync(file);
  try { return (handle.prepare('PRAGMA user_version').get() as { user_version: number }).user_version; }
  finally { handle.close(); }
}

test('openAppDb creates app.db and user_version is 3', () => {
  const nested = join(dir, 'a', 'b');
  openAppDb(nested).close();
  expect(existsSync(join(nested, 'app.db'))).toBe(true);
  expect(userVersion(join(nested, 'app.db'))).toBe(3);
});

test('setSetting/getSetting round-trip', () => {
  const db = openAppDb(dir);
  expect(db.getSetting('k')).toBeUndefined();
  db.setSetting('k', '{"a":1}');
  db.setSetting('k', '{"a":2}');
  expect(db.getSetting('k')).toBe('{"a":2}');
  db.close();
});

test('reopening keeps values', () => {
  const first = openAppDb(dir);
  first.setSetting('k', '"v"');
  first.close();
  const second = openAppDb(dir);
  expect(second.getSetting('k')).toBe('"v"');
  second.close();
});

test('opening twice on the same dir runs migrations once', () => {
  const first = openAppDb(dir);
  const second = openAppDb(dir);
  first.setSetting('k', '1');
  expect(second.getSetting('k')).toBe('1');
  expect(userVersion(join(dir, 'app.db'))).toBe(3);
  first.close();
  second.close();
});
