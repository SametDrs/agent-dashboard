import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { openAppDb, type AppDb } from '../src/db';
import { createSessionRepo, type SessionRecord } from '../src/sessions/repo';
import { createAgentRepo } from '../src/sessions/agentRepo';
import { DatabaseSync } from '../src/util/sqlite';
import type { ChatItem } from '../../shared/types';

let dir: string;
let db: AppDb | undefined;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agent-dashboard-repo-')); });
afterEach(() => {
  db?.close();
  db = undefined;
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function rec(id: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id, provider: 'claude', nativeId: `native-${id}`, cwd: join(dir, 'demo'), model: null, effort: null,
    permissionMode: 'ask', parentId: null, title: '', createdAt: 1000, updatedAt: 1000, endedAt: null,
    workspaceId: null, handoffSourceSessionId: null, ...over,
  };
}
const user = (seq: number, text = `m${seq}`): ChatItem => ({ kind: 'user', seq, ts: 10 + seq, text });

test('migrates a phase-1 db (user_version 1) without losing settings', () => {
  const raw = new DatabaseSync(join(dir, 'app.db'));
  raw.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  raw.exec(`INSERT INTO settings VALUES ('k', '"v"')`);
  raw.exec('PRAGMA user_version = 1');
  raw.close();
  db = openAppDb(dir);
  expect(db.getSetting('k')).toBe('"v"');
  const repo = createSessionRepo(db);
  repo.insert(rec('a'));
  expect(repo.open()).toEqual([rec('a')]);
  expect((db.raw().prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(9);
  expect(db.raw().prepare('SELECT COUNT(*) AS count FROM workspaces').get()).toEqual({ count: 0 });
});

test('migrates legacy worktree details, retains runs with invalid metadata and cascades deletions', () => {
  db = openAppDb(dir);
  const agents = createAgentRepo(db);
  agents.insert({ id: 'child', parentId: 'parent', workspaceId: 'workspace', task: 'Review', state: 'starting', now: 1,
    role: { id: 'role', name: 'reviewer', provider: 'claude', effort: null, model: null, instructions: '',
      allowedTools: null, permissionMode: 'ask', workingFolder: 'worktree', appearanceId: null } });
  db.raw().exec(`DROP TABLE agent_worktree_details;
    CREATE TABLE agent_worktree_details (
      agent_id TEXT PRIMARY KEY REFERENCES agent_runs(id), worktree_location TEXT NOT NULL,
      worktree_disposition TEXT, worktree_ready INTEGER NOT NULL DEFAULT 0);
    INSERT INTO agent_worktree_details VALUES ('child', 'invalid json', NULL, 1);
    DROP TABLE layouts; DROP TABLE office_layouts;
    PRAGMA user_version = 6;`);
  db.close();
  db = openAppDb(dir);
  expect(createAgentRepo(db).get('child')).toMatchObject({ id: 'child', worktree: null, error: 'worktree-unavailable' });
  db.raw().exec("DELETE FROM agent_runs WHERE id = 'child'");
  expect(db.raw().prepare('SELECT COUNT(*) AS count FROM agent_worktree_details').get()).toEqual({ count: 0 });
});

test('session links round-trip through insert and update', () => {
  db = openAppDb(dir);
  const repo = createSessionRepo(db);
  db.raw().prepare(`INSERT INTO workspaces (id, path, path_key, name, created_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run('workspace-1', dir, process.platform === 'win32' ? dir.toLowerCase() : dir, 'Demo', 1, 1);
  repo.insert(rec('source', { endedAt: 1001 }));
  const session = rec('a', { workspaceId: 'workspace-1', handoffSourceSessionId: 'source' });
  repo.insert(session);
  expect(repo.open()).toEqual([session]);
  repo.update('a', { workspaceId: null, handoffSourceSessionId: null });
  expect(repo.open()).toEqual([rec('a')]);
  repo.update('a', { workspaceId: 'workspace-1', handoffSourceSessionId: 'source' });
  expect(repo.open()).toEqual([session]);
});

test('insert/open/update; ended sessions are excluded from open()', () => {
  db = openAppDb(dir);
  const repo = createSessionRepo(db);
  repo.insert(rec('b', { createdAt: 2000 }));
  repo.insert(rec('a', { createdAt: 1000 }));
  expect(repo.open().map(r => r.id)).toEqual(['a', 'b']);
  repo.update('a', { title: 'T', model: 'haiku', effort: 'low', permissionMode: 'plan', nativeId: 'n2', updatedAt: 5 });
  expect(repo.open()[0]).toMatchObject({ id: 'a', title: 'T', model: 'haiku', effort: 'low', permissionMode: 'plan', nativeId: 'n2', updatedAt: 5, createdAt: 1000 });
  repo.update('a', { endedAt: 9 });
  expect(repo.open().map(r => r.id)).toEqual(['b']);
  repo.update('b', {});
  expect(repo.open()).toHaveLength(1);
});

test('remove deletes the session and its items only', () => {
  db = openAppDb(dir);
  const repo = createSessionRepo(db);
  repo.insert(rec('a'));
  repo.insert(rec('b'));
  repo.appendItem('a', user(0));
  repo.appendItem('b', user(0));
  repo.remove('a');
  expect(repo.open().map(r => r.id)).toEqual(['b']);
  expect(repo.lastSeq('a')).toBe(-1);
  expect(repo.lastSeq('b')).toBe(0);
});

test('page returns newest-first windows in ascending order with hasMore', () => {
  db = openAppDb(dir);
  const repo = createSessionRepo(db);
  repo.insert(rec('s'));
  expect(repo.lastSeq('s')).toBe(-1);
  expect(repo.page('s', null, 3)).toEqual({ items: [], hasMore: false });
  for (let i = 0; i < 7; i++) repo.appendItem('s', user(i));
  expect(repo.lastSeq('s')).toBe(6);
  const p1 = repo.page('s', null, 3);
  expect(p1.items.map(i => i.seq)).toEqual([4, 5, 6]);
  expect(p1.hasMore).toBe(true);
  const p2 = repo.page('s', 4, 3);
  expect(p2.items.map(i => i.seq)).toEqual([1, 2, 3]);
  expect(p2.hasMore).toBe(true);
  const p3 = repo.page('s', 1, 3);
  expect(p3.items.map(i => i.seq)).toEqual([0]);
  expect(p3.hasMore).toBe(false);
  expect(repo.page('s', null, 7).hasMore).toBe(false);
  repo.insert(rec('t'));
  expect(repo.lastSeq('t')).toBe(-1);
});

test('non-ASCII text round-trips', () => {
  db = openAppDb(dir);
  const repo = createSessionRepo(db);
  const cwd = join(dir, 'Çalışma klasörü', 'ğüşiöç');
  repo.insert(rec('u', { cwd, title: 'Başlık 🚀' }));
  const text = 'Merhaba dünya, İstanbul ŞĞÜ 😀 日本語';
  repo.appendItem('u', user(0, text));
  repo.appendItem('u', { kind: 'notice', seq: 1, ts: 1, code: 'spawnFailed', detail: 'hata: ığ' });
  expect(repo.page('u', null, 10).items[0]).toMatchObject({ kind: 'user', text });
  expect(repo.open()[0]).toMatchObject({ cwd, title: 'Başlık 🚀' });
});

test('page skips a corrupt row instead of throwing', () => {
  db = openAppDb(dir);
  const repo = createSessionRepo(db);
  repo.insert(rec('a'));
  repo.appendItem('a', user(0));
  db.raw().prepare('INSERT INTO chat_items (session_id, seq, ts, json) VALUES (?, ?, ?, ?)').run('a', 1, 1, '{not json');
  repo.appendItem('a', user(2));
  expect(repo.page('a', null, 10).items.map(i => i.seq)).toEqual([0, 2]);
});

test('history searches only ended rows in the specified workspace', () => {
  db = openAppDb(dir);
  const repo = createSessionRepo(db);
  const workspaceId = 'workspace-1';
  const titleMatch = 'title-match';
  const firstUserMatch = 'first-user-match';
  const preview = 'x'.repeat(160);
  repo.insert(rec(titleMatch, { workspaceId, title: 'A NEEDLE', endedAt: 2000 }));
  repo.insert(rec(firstUserMatch, { workspaceId, endedAt: 1900 }));
  repo.insert(rec('later-user', { workspaceId, endedAt: 1900 }));
  repo.insert(rec('no-native-id', { workspaceId, endedAt: 1800, nativeId: '' }));
  repo.insert(rec('open', { workspaceId, title: 'needle' }));
  repo.insert(rec('other-workspace', { workspaceId: 'workspace-2', title: 'needle', endedAt: 2100 }));
  const insertChat = db.raw().prepare('INSERT INTO chat_items (session_id, seq, ts, json) VALUES (?, ?, ?, ?)');
  insertChat.run(firstUserMatch, 0, 10, '{not json');
  insertChat.run(firstUserMatch, 1, 11, JSON.stringify({ kind: 'user', seq: 1, ts: 11, text: 7 }));
  repo.appendItem(firstUserMatch, user(2, `${preview} Needle`));
  repo.appendItem('later-user', user(0, 'first prompt'));
  repo.appendItem('later-user', user(1, 'needle'));

  const ids = (query: string) => repo.history(workspaceId, query).map(entry => entry.sessionId);
  expect(ids('needle')).toEqual([titleMatch, firstUserMatch]);
  expect(ids('  NeEdLe  ')).toEqual([titleMatch, firstUserMatch]);
  expect(ids('')).toEqual([titleMatch, firstUserMatch, 'later-user', 'no-native-id']);
  expect(repo.history(workspaceId, 'needle')[1]).toEqual({
    sessionId: firstUserMatch, provider: 'claude', title: '', firstUserText: preview, endedAt: 1900, canResume: true,
    parentId: null, agentId: null,
  });
  expect(repo.history(workspaceId, '').at(-1)).toMatchObject({ firstUserText: null, canResume: false });

  expect(repo.reopen('workspace-2', firstUserMatch, 3000)).toBe(false);
  expect(repo.get(firstUserMatch)?.endedAt).toBe(1900);
  expect(repo.reopen(workspaceId, firstUserMatch, 3000)).toBe(true);
  expect(repo.reopen(workspaceId, firstUserMatch, 4000)).toBe(false);
  expect(repo.get(firstUserMatch)).toMatchObject({ endedAt: null, updatedAt: 3000 });
  expect(ids('needle')).toEqual([titleMatch]);
  expect(repo.lastSeq(firstUserMatch)).toBe(2);
  expect(repo.get('missing')).toBeNull();
});

test('history skips ended sessions with unknown providers', () => {
  db = openAppDb(dir);
  const repo = createSessionRepo(db);
  const workspaceId = 'workspace-1';
  repo.insert(rec('known', { workspaceId, endedAt: 1000 }));
  repo.insert(rec('unknown', { workspaceId, endedAt: 2000 }));
  repo.insert(rec('inherited', { workspaceId, endedAt: 3000 }));
  const setProvider = db.raw().prepare('UPDATE controlled_sessions SET provider = ? WHERE id = ?');
  setProvider.run('unknown-provider', 'unknown');
  setProvider.run('constructor', 'inherited');

  expect(repo.history(workspaceId, '')).toMatchObject([{ sessionId: 'known', provider: 'claude', canResume: true }]);
});

test('remove rolls back both deletes when one fails', () => {
  db = openAppDb(dir);
  const repo = createSessionRepo(db);
  repo.insert(rec('a'));
  repo.appendItem('a', user(0));
  db.raw().exec('CREATE TRIGGER no_del BEFORE DELETE ON controlled_sessions BEGIN SELECT RAISE(ABORT, \'no\'); END');
  expect(() => repo.remove('a')).toThrow();
  expect(repo.page('a', null, 10).items).toHaveLength(1);
  expect(repo.open()).toHaveLength(1);
});

test('update ignores inherited property names', () => {
  db = openAppDb(dir);
  const repo = createSessionRepo(db);
  repo.insert(rec('a'));
  expect(() => repo.update('a', { toString: 'x', title: 'T' } as never)).not.toThrow();
  expect(repo.open()[0].title).toBe('T');
});

test('handoff streams newest sequence first and skips corrupt and unsupported rows', () => {
  db = openAppDb(dir);
  const repo = createSessionRepo(db);
  repo.insert(rec('source', { endedAt: 2000 }));
  repo.insert(rec('other'));
  repo.appendItem('source', user(0, 'first'));
  repo.appendItem('other', user(0, 'other session'));
  const insert = db.raw().prepare('INSERT INTO chat_items (session_id, seq, ts, json) VALUES (?, ?, ?, ?)');
  insert.run('source', 1, 4, '{invalid');
  insert.run('source', 2, 3, JSON.stringify({ seq: 2, ts: 3, kind: 'unknown', text: 'unsupported' }));
  insert.run('source', 3, 2, JSON.stringify({ seq: 3, ts: 2, kind: 'user', text: 3 }));
  insert.run('source', 4, 1, JSON.stringify({ seq: 4, ts: 1, kind: 'toolResult', toolUseId: 'a', ok: 'true', text: '' }));
  repo.appendItem('source', { seq: 5, ts: 0, kind: 'tool', toolUseId: 'b', name: 'Edit', summary: 'legacy.ts' });
  expect([...repo.handoffItems('source')]).toMatchObject([
    { seq: 5, kind: 'tool', summary: 'legacy.ts' },
    { seq: 0, kind: 'user', text: 'first' },
  ]);
  expect([...repo.handoffItems('missing')]).toEqual([]);
});

test('native lookup is provider-specific and prefers an open row over ended history', () => {
  db = openAppDb(dir);
  const repo = createSessionRepo(db);
  const nativeId = 'reader-session-id';
  const ended = rec('ended', { nativeId, endedAt: 300 });
  const open = rec('open', { nativeId, runtime: { models: [], resolvedModel: null, resolvedForModel: null, tokens: null, contextWindow: null, costUsd: null, external: true } });
  repo.insert(ended);
  repo.insert(rec('other-provider', { provider: 'codex', nativeId }));
  expect(repo.findByNativeId('claude', nativeId)).toEqual(ended);
  repo.insert(open);
  expect(repo.findByNativeId('claude', nativeId)).toEqual(open);
  expect(repo.findByNativeId('agy', nativeId)).toBeNull();
});
