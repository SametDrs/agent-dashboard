import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { openAppDb, type AppDb } from '../src/db';
import { createSessionRepo } from '../src/sessions/repo';
import { existingWorkspacePath, normalizeWorkspacePath } from '../src/workspaces/path';
import { createWorkspaceRepo } from '../src/workspaces/repo';

let dir: string;
let db: AppDb | undefined;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agent-dashboard-workspaces-')); });
afterEach(() => {
  db?.close();
  db = undefined;
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('workspace paths preserve roots and POSIX case', () => {
  const winA = normalizeWorkspacePath('C:/Work/Demo/', 'win32')!;
  const winB = normalizeWorkspacePath('c:\\work\\demo\\.\\', 'win32')!;
  expect(winA.path).toBe('C:\\Work\\Demo');
  expect(winA.key).toBe(winB.key);
  expect(normalizeWorkspacePath('C:/', 'win32')).toEqual({ path: 'C:\\', key: 'c:\\' });
  expect(normalizeWorkspacePath('//Server/Share', 'win32')).toEqual({ path: '\\\\Server\\Share\\', key: '\\\\server\\share\\' });
  expect(normalizeWorkspacePath('\\\\server\\share\\folder\\..\\', 'win32')?.key).toBe('\\\\server\\share\\');

  const posixA = normalizeWorkspacePath('/work/Demo/', 'linux')!;
  const posixB = normalizeWorkspacePath('/work/demo', 'linux')!;
  expect(posixA.path).toBe('/work/Demo');
  expect(posixA.key).not.toBe(posixB.key);
  expect(normalizeWorkspacePath('/', 'linux')).toEqual({ path: '/', key: '/' });
  expect(normalizeWorkspacePath('work/demo', 'linux')).toBeNull();
  expect(normalizeWorkspacePath('C:work\\demo', 'win32')).toBeNull();
  expect(normalizeWorkspacePath('/work/\0demo', 'linux')).toBeNull();
});

test.each(['\\work\\demo', '/work/demo', '\\', '\\\\server', '\\\\server\\'])(
  'win32 rejects paths without a drive or UNC share (%j)',
  folder => expect(normalizeWorkspacePath(folder, 'win32')).toBeNull(),
);

test('live workspace paths must be existing directories', () => {
  const file = join(dir, 'file.txt');
  writeFileSync(file, 'fixture');
  expect(existingWorkspacePath(dir)).toEqual(normalizeWorkspacePath(dir));
  expect(existingWorkspacePath(file)).toBeNull();
  expect(existingWorkspacePath(join(dir, 'missing'))).toBeNull();
});

test('archive refuses an open session and re-add preserves the name', () => {
  db = openAppDb(dir);
  const workspaces = createWorkspaceRepo(db);
  const sessions = createSessionRepo(db);
  const folder = existingWorkspacePath(dir)!;
  const workspace = workspaces.upsert(folder, 10);
  const { id } = workspace;
  expect(workspace).toEqual({ id, path: folder.path, name: basename(folder.path), createdAt: 10, lastUsedAt: 10, archived: false });
  expect(workspaces.get(id)).toEqual(workspace);
  expect(workspaces.list()).toEqual([workspace]);
  expect(workspaces.archive('missing')).toBe('missing');
  expect(workspaces.rename('missing', 'Renamed')).toBeNull();
  sessions.insert({
    id: 'session', provider: 'claude', nativeId: 'native-session', cwd: folder.path, model: null, effort: null,
    permissionMode: 'ask', parentId: null, title: '', createdAt: 11, updatedAt: 11, endedAt: null,
    workspaceId: id, handoffSourceSessionId: null,
  });
  expect(workspaces.archive(id)).toBe('busy');
  expect(workspaces.get(id)?.archived).toBe(false);
  expect(workspaces.rename(id, 'Renamed')?.name).toBe('Renamed');
  workspaces.touch(id, 15);
  expect(workspaces.get(id)?.lastUsedAt).toBe(15);
  sessions.update('session', { endedAt: 16 });
  expect(workspaces.archive(id)).toBe('archived');
  expect(workspaces.get(id)?.archived).toBe(true);
  expect(workspaces.upsert(folder, 20)).toEqual({ ...workspace, name: 'Renamed', lastUsedAt: 20 });
});
