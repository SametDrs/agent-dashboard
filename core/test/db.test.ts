import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { openAppDb } from '../src/db';
import { createSessionRepo } from '../src/sessions/repo';
import { DatabaseSync } from '../src/util/sqlite';
import type { ChatItem } from '../../shared/types';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agent-dashboard-db-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

function userVersion(file: string) {
  const handle = new DatabaseSync(file);
  try { return (handle.prepare('PRAGMA user_version').get() as { user_version: number }).user_version; }
  finally { handle.close(); }
}

function createV3Schema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE controlled_sessions (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, native_id TEXT NOT NULL, cwd TEXT NOT NULL,
      model TEXT, effort TEXT, permission_mode TEXT NOT NULL, parent_id TEXT, title TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ended_at INTEGER, runtime_json TEXT);
    CREATE TABLE chat_items (
      session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY (session_id, seq));
    PRAGMA user_version = 3;
  `);
}

const v5SessionColumns = `id, provider, native_id, cwd, model, effort, permission_mode, parent_id, title,
  created_at, updated_at, ended_at, runtime_json, workspace_id, handoff_source_session_id`;

test('openAppDb creates app.db and user_version is 9', () => {
  const nested = join(dir, 'a', 'b');
  openAppDb(nested).close();
  expect(existsSync(join(nested, 'app.db'))).toBe(true);
  expect(userVersion(join(nested, 'app.db'))).toBe(9);
});

test('workspace path_key is the only unique path column', () => {
  const db = openAppDb(dir);
  try {
    const columns = db.raw().prepare(`SELECT columns.name FROM pragma_index_list('workspaces') AS indexes
      JOIN pragma_index_info(indexes.name) AS columns
      WHERE indexes."unique" = 1 AND columns.name IN ('path', 'path_key')
      ORDER BY columns.name`).all();
    expect(columns).toEqual([{ name: 'path_key' }]);
  } finally {
    db.close();
  }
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
  expect(userVersion(join(dir, 'app.db'))).toBe(9);
  first.close();
  second.close();
});

test('v3 attaches open and ended rows by cwd', () => {
  const file = join(dir, 'app.db');
  const folder = join(dir, 'Missing-Workspace');
  const alternate = process.platform === 'win32'
    ? `${folder.replace(/Missing-Workspace$/, 'missing-workspace').replaceAll('\\', '/')}/`
    : `${folder}/./`;
  const oldHistory: ChatItem[] = [
    { kind: 'user', seq: 0, ts: 6, text: 'Start here' },
    { kind: 'user', seq: 1, ts: 7, text: 'Keep the transcript' },
  ];
  const runtime = '{"models":[],"resolvedModel":null,"resolvedForModel":null,"tokens":8,"contextWindow":null,"costUsd":null}';
  const legacy = new DatabaseSync(file);
  try {
    createV3Schema(legacy);
    legacy.exec(`INSERT INTO settings VALUES ('k', '"remembered"');`);
    const insert = legacy.prepare(`INSERT INTO controlled_sessions
      (id, provider, native_id, cwd, permission_mode, title, created_at, updated_at, ended_at, runtime_json)
      VALUES (?, 'claude', ?, ?, 'ask', ?, ?, ?, ?, ?)`);
    insert.run('open', 'native-open', folder, 'Open', 20, 35, null, runtime);
    insert.run('ended', 'native-ended', alternate, 'Ended', 10, 40, 40, null);
    insert.run('malformed', 'native-malformed', 'relative/folder', 'Malformed', 30, 50, 50, null);
    const append = legacy.prepare('INSERT INTO chat_items (session_id, seq, ts, json) VALUES (?, ?, ?, ?)');
    for (const item of oldHistory) append.run('ended', item.seq, item.ts, JSON.stringify(item));
  } finally {
    legacy.close();
  }

  const db = openAppDb(dir);
  try {
    const version = userVersion(file);
    expect(version).toBe(9);
    const rows = db.raw().prepare(`SELECT id, native_id AS nativeId, cwd, title, ended_at AS endedAt,
      runtime_json AS runtime, workspace_id AS workspaceId, handoff_source_session_id AS handoffSourceSessionId
      FROM controlled_sessions WHERE id IN ('open', 'ended') ORDER BY id DESC`).all();
    expect(new Set(rows.map(r => r.workspaceId)).size).toBe(1);
    expect(rows[0].workspaceId).toEqual(expect.any(String));
    expect(rows).toMatchObject([
      { id: 'open', nativeId: 'native-open', cwd: folder, title: 'Open', endedAt: null, runtime, handoffSourceSessionId: null },
      { id: 'ended', nativeId: 'native-ended', cwd: alternate, title: 'Ended', endedAt: 40, runtime: null, handoffSourceSessionId: null },
    ]);
    expect(db.raw().prepare("SELECT cwd, workspace_id AS workspaceId FROM controlled_sessions WHERE id = 'malformed'").get())
      .toEqual({ cwd: 'relative/folder', workspaceId: null });
    expect(db.raw().prepare('SELECT id, created_at AS createdAt, last_used_at AS lastUsedAt FROM workspaces').all())
      .toEqual([{ id: rows[0].workspaceId, createdAt: 10, lastUsedAt: 40 }]);
    expect(existsSync(folder)).toBe(false);
    expect(db.getSetting('k')).toBe('"remembered"');
    const repo = createSessionRepo(db);
    expect(repo.open()[0].workspaceId).toBe(rows[0].workspaceId);
    const history = repo.page('ended', null, 10).items;
    expect(history).toEqual(oldHistory);
  } finally {
    db.close();
  }
});

test('v4 migration seeds roles once and preserves existing data', () => {
  const file = join(dir, 'app.db');
  const tables = ['settings', 'workspaces', 'controlled_sessions', 'chat_items'];
  const readRows = (handle: DatabaseSync) => tables.map(table =>
    handle.prepare(`SELECT ${table === 'controlled_sessions' ? v5SessionColumns : '*'} FROM ${table}`).all());
  const legacy = new DatabaseSync(file);
  const legacyRows = (() => {
    try {
      createV3Schema(legacy);
      legacy.exec(`CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, path TEXT NOT NULL, path_key TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
        ALTER TABLE controlled_sessions ADD COLUMN workspace_id TEXT;
        ALTER TABLE controlled_sessions ADD COLUMN handoff_source_session_id TEXT;
        CREATE INDEX controlled_sessions_workspace_ended ON controlled_sessions (workspace_id, ended_at);
        PRAGMA user_version = 4;
        INSERT INTO settings VALUES ('server', '{"language":"tr"}');
        INSERT INTO controlled_sessions (id, provider, native_id, cwd, permission_mode, created_at, updated_at, workspace_id)
          VALUES ('session', 'claude', 'native', 'work', 'ask', 1, 2, 'workspace');
        INSERT INTO chat_items VALUES ('session', 0, 2, '{"kind":"user","seq":0,"ts":2,"text":"Keep this"}');`);
      legacy.prepare('INSERT INTO workspaces VALUES (?, ?, ?, ?, ?, ?, ?)').run('workspace', dir, dir, 'Work', 1, 2, 0);
      return readRows(legacy);
    } finally {
      legacy.close();
    }
  })();

  const db = openAppDb(dir);
  const names = (handle: DatabaseSync) => handle.prepare('SELECT name FROM roles ORDER BY name').all().map(row => row.name);
  const starters = ['coder', 'coder-critical', 'researcher', 'reviewer', 'reviewer-critical', 'scout'];
  try {
    expect(userVersion(file)).toBe(9);
    expect(readRows(db.raw())).toEqual(legacyRows);
    expect(names(db.raw())).toEqual(starters);
    db.raw().prepare('DELETE FROM roles WHERE name = ?').run('scout');
  } finally {
    db.close();
  }
  const reopened = openAppDb(dir);
  try {
    expect(names(reopened.raw())).toEqual(starters.slice(0, -1));
    expect(readRows(reopened.raw())).toEqual(legacyRows);
  } finally {
    reopened.close();
  }
});

test('v4 rolls back after a backfill failure on the second session', () => {
  const file = join(dir, 'app.db');
  const legacy = new DatabaseSync(file);
  try {
    createV3Schema(legacy);
    const insert = legacy.prepare(`INSERT INTO controlled_sessions
      (id, provider, native_id, cwd, permission_mode, created_at, updated_at)
      VALUES (?, 'claude', ?, ?, 'ask', 10, 20)`);
    insert.run('first', 'native-first', join(dir, 'first'));
    insert.run('second', 'native-second', join(dir, 'second'));
    legacy.exec(`CREATE TRIGGER fail_second_attachment BEFORE UPDATE ON controlled_sessions
      WHEN OLD.id = 'second'
      BEGIN
        SELECT RAISE(ABORT, 'v4 test failure after first attachment')
        WHERE EXISTS (SELECT 1 FROM controlled_sessions WHERE id = 'first' AND workspace_id IS NOT NULL);
      END;`);
  } finally {
    legacy.close();
  }

  expect(() => openAppDb(dir).close()).toThrow('v4 test failure after first attachment');
  expect(userVersion(file)).toBe(3);

  const restored = new DatabaseSync(file);
  try {
    expect(restored.prepare(`SELECT name FROM sqlite_schema
      WHERE name IN ('workspaces', 'controlled_sessions_workspace_ended')`).all()).toEqual([]);
    const columns = restored.prepare('PRAGMA table_info(controlled_sessions)').all().map(column => column.name);
    expect(columns).not.toContain('workspace_id');
    expect(columns).not.toContain('handoff_source_session_id');
    expect(restored.prepare('SELECT id FROM controlled_sessions ORDER BY rowid').all())
      .toEqual([{ id: 'first' }, { id: 'second' }]);
  } finally {
    restored.close();
  }
});

test('v6 upgrades a populated v5 database without changing existing rows', () => {
  const file = join(dir, 'app.db');
  const old = new DatabaseSync(file);
  const tables = ['settings', 'workspaces', 'roles', 'controlled_sessions', 'chat_items'];
  const rows = (db: DatabaseSync) => tables.map(table =>
    db.prepare(`SELECT ${table === 'controlled_sessions' ? v5SessionColumns : '*'} FROM ${table} ORDER BY rowid`).all());
  let before: ReturnType<typeof rows>;
  try {
    createV3Schema(old);
    old.exec(`CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, path TEXT NOT NULL, path_key TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
      ALTER TABLE controlled_sessions ADD COLUMN workspace_id TEXT;
      ALTER TABLE controlled_sessions ADD COLUMN handoff_source_session_id TEXT;
      CREATE INDEX controlled_sessions_workspace_ended ON controlled_sessions (workspace_id, ended_at);
      CREATE TABLE roles (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, provider TEXT NOT NULL,
        model TEXT, effort TEXT, instructions TEXT NOT NULL, allowed_tools_json TEXT, permission_mode TEXT NOT NULL,
        working_folder TEXT NOT NULL, appearance_id TEXT);
      INSERT INTO roles (id, name, name_key, provider, instructions, permission_mode, working_folder)
        VALUES ('role', 'custom', 'custom', 'claude', 'Review changes', 'ask', 'shared');
      INSERT INTO settings VALUES ('server', '{"language":"tr"}');
      INSERT INTO controlled_sessions (id, provider, native_id, cwd, permission_mode, created_at, updated_at,
        ended_at, parent_id, workspace_id, handoff_source_session_id) VALUES
        ('parent', 'claude', 'native-parent', 'work', 'ask', 1, 2, NULL, NULL, 'workspace', NULL),
        ('child', 'claude', 'native-child', 'work', 'ask', 1, 2, 3, 'parent', 'workspace', 'original');
      INSERT INTO chat_items VALUES ('child', 0, 2, '{"kind":"user","seq":0,"ts":2,"text":"Keep this"}');
      PRAGMA user_version = 5;`);
    old.prepare('INSERT INTO workspaces VALUES (?, ?, ?, ?, ?, ?, ?)').run('workspace', dir, dir, 'Work', 1, 2, 0);
    before = rows(old);
    old.exec('CREATE INDEX controlled_sessions_parent_ended ON workspaces (id)');
  } finally {
    old.close();
  }

  expect(() => openAppDb(dir).close()).toThrow(/controlled_sessions_parent_ended/);
  expect(userVersion(file)).toBe(5);
  const rolledBack = new DatabaseSync(file);
  try {
    expect(rows(rolledBack)).toEqual(before);
    expect(rolledBack.prepare("SELECT name FROM sqlite_schema WHERE name = 'agent_runs'").get()).toBeUndefined();
    expect(rolledBack.prepare("SELECT name FROM pragma_table_info('controlled_sessions') WHERE name = 'agent_id'").get()).toBeUndefined();
    rolledBack.exec('DROP INDEX controlled_sessions_parent_ended');
  } finally {
    rolledBack.close();
  }
  const upgraded = openAppDb(dir);
  try {
    expect(userVersion(file)).toBe(9);
    expect(rows(upgraded.raw())).toEqual(before);
    expect(upgraded.raw().prepare('SELECT agent_id FROM controlled_sessions').all()).toEqual([{ agent_id: null }, { agent_id: null }]);
    expect(upgraded.raw().prepare('SELECT * FROM agent_runs').all()).toEqual([]);
    expect(upgraded.raw().prepare("SELECT name FROM pragma_index_info('controlled_sessions_parent_ended')").all())
      .toEqual([{ name: 'parent_id' }, { name: 'ended_at' }]);
  } finally {
    upgraded.close();
  }
});

test.each([false, true])('v7 preserves populated v6 rows and cascades agent deletion (legacy worktree table: %s)', legacyWorktrees => {
  const file = join(dir, 'app.db');
  const legacy = openAppDb(dir);
  const readRuns = (db: DatabaseSync) => db.prepare('SELECT * FROM agent_runs ORDER BY id').all();
  const readWorktrees = (db: DatabaseSync) =>
    db.prepare('SELECT * FROM agent_worktree_details ORDER BY agent_id').all();
  let runs: ReturnType<typeof readRuns>;
  let worktrees: ReturnType<typeof readWorktrees> = [];
  try {
    const raw = legacy.raw();
    legacy.setSetting('server', '{"language":"tr"}');
    raw.exec(`DROP TABLE agent_worktree_details;
      DROP TABLE layouts; DROP TABLE office_layouts;
      PRAGMA user_version = 6;
      INSERT INTO agent_runs (id, parent_id, workspace_id, role_json, task, state, created_at, updated_at)
        VALUES ('first', 'parent', 'workspace', '{}', 'First task', 'running', 1, 2),
               ('second', 'parent', 'workspace', '{}', 'Second task', 'running', 3, 4);`);
    runs = readRuns(raw);
    if (legacyWorktrees) {
      raw.exec(`CREATE TABLE agent_worktree_details (
        agent_id TEXT PRIMARY KEY, worktree_location TEXT NOT NULL,
        worktree_disposition TEXT, worktree_ready INTEGER NOT NULL DEFAULT 0);
        INSERT INTO agent_worktree_details VALUES ('first', 'managed', 'keep', 1),
                                                  ('second', 'managed', NULL, 0);`);
      worktrees = readWorktrees(raw);
    }
  } finally {
    legacy.close();
  }

  const upgraded = openAppDb(dir);
  try {
    const raw = upgraded.raw();
    expect(userVersion(file)).toBe(9);
    expect(upgraded.getSetting('server')).toBe('{"language":"tr"}');
    expect(readRuns(raw)).toEqual(runs);
    expect(readWorktrees(raw)).toEqual(worktrees);
    expect(raw.prepare('PRAGMA foreign_key_list(agent_worktree_details)').all()).toMatchObject([
      { table: 'agent_runs', from: 'agent_id', to: 'id', on_delete: 'CASCADE' },
    ]);
    if (!legacyWorktrees) {
      raw.exec(`INSERT INTO agent_worktree_details (agent_id, worktree_location)
        VALUES ('first', 'managed'), ('second', 'managed');`);
    }
    const remainingWorktree = readWorktrees(raw)[1];
    raw.prepare('DELETE FROM agent_runs WHERE id = ?').run('first');
    expect(readRuns(raw)).toEqual([runs[1]]);
    expect(readWorktrees(raw)).toEqual([remainingWorktree]);
  } finally {
    upgraded.close();
  }
});

test('migration 8 creates layouts and keeps existing data', () => {
  const legacy = openAppDb(dir);
  try {
    legacy.raw().exec('DROP TABLE IF EXISTS layouts; DROP TABLE IF EXISTS office_layouts; PRAGMA user_version = 7;');
    legacy.setSetting('server', '{"language":"tr"}');
  } finally {
    legacy.close();
  }

  const upgraded = openAppDb(dir);
  try {
    expect(userVersion(join(dir, 'app.db'))).toBe(9);
    expect(upgraded.getSetting('server')).toBe('{"language":"tr"}');
    const raw = upgraded.raw();
    expect(raw.prepare('SELECT id, name, json, created_at, updated_at FROM layouts').all()).toEqual([]);
    const insert = raw.prepare('INSERT INTO layouts VALUES (?, ?, ?, ?, ?)');
    insert.run('first', 'Office', '{}', 1, 1);
    expect(() => insert.run('second', 'OFFICE', '{}', 2, 2)).toThrow(/UNIQUE/);
  } finally {
    upgraded.close();
  }
});

test('migration 9 adds office_layouts and keeps earlier data', () => {
  const legacy = openAppDb(dir);
  try {
    legacy.raw().exec('DROP TABLE IF EXISTS office_layouts; PRAGMA user_version = 8;');
    legacy.setSetting('server', '{"language":"tr"}');
    legacy.raw().prepare('INSERT INTO layouts VALUES (?, ?, ?, ?, ?)').run('first', 'Office', '{}', 1, 1);
  } finally {
    legacy.close();
  }

  const upgraded = openAppDb(dir);
  try {
    expect(userVersion(join(dir, 'app.db'))).toBe(9);
    expect(upgraded.getSetting('server')).toBe('{"language":"tr"}');
    const raw = upgraded.raw();
    expect(raw.prepare('SELECT id, name FROM layouts').all()).toEqual([{ id: 'first', name: 'Office' }]);
    expect(raw.prepare('SELECT workspace_id, json, updated_at FROM office_layouts').all()).toEqual([]);
    const insert = raw.prepare('INSERT INTO office_layouts VALUES (?, ?, ?)');
    insert.run('ws1', '{}', 1);
    expect(() => insert.run('ws1', '{}', 2)).toThrow(/UNIQUE|PRIMARY/);
  } finally {
    upgraded.close();
  }
});
