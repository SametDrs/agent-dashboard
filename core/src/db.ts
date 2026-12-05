import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { seedStarterRoles } from './roles/repo';
import { DatabaseSync } from './util/sqlite';
import { normalizeWorkspacePath } from './workspaces/path';

export interface AppDb {
  /** Raw JSON text, or undefined when the key was never written. */
  getSetting(key: string): string | undefined;
  setSetting(key: string, json: string): void;
  /** The open handle, for repos in core/src only. */
  raw(): DatabaseSync;
  close(): void;
}

// Each entry migrates from user_version = index to index + 1.
const migrations: (string | ((db: DatabaseSync) => void))[] = [
  'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  `CREATE TABLE controlled_sessions (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, native_id TEXT NOT NULL, cwd TEXT NOT NULL,
    model TEXT, effort TEXT, permission_mode TEXT NOT NULL, parent_id TEXT, title TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ended_at INTEGER);
  CREATE TABLE chat_items (
    session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL, json TEXT NOT NULL,
    PRIMARY KEY (session_id, seq));`,
  'ALTER TABLE controlled_sessions ADD COLUMN runtime_json TEXT',
  migrateWorkspaces,
  migrateRoles,
  `ALTER TABLE controlled_sessions ADD COLUMN agent_id TEXT;
  CREATE TABLE agent_runs (
    id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, session_id TEXT UNIQUE, workspace_id TEXT NOT NULL,
    role_json TEXT NOT NULL, task TEXT NOT NULL, state TEXT NOT NULL, result TEXT, failure TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, worktree_path TEXT, worktree_base_commit TEXT);
  CREATE INDEX agent_runs_parent_id ON agent_runs (parent_id, id);
  CREATE INDEX controlled_sessions_parent_ended ON controlled_sessions (parent_id, ended_at);`,
  migrateAgentWorktrees,
  `CREATE TABLE layouts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, json TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE UNIQUE INDEX layouts_name ON layouts (name COLLATE NOCASE);`,
  `CREATE TABLE office_layouts (
    workspace_id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);`,
];

function migrateAgentWorktrees(db: DatabaseSync): void {
  const columns = `worktree_location TEXT NOT NULL, worktree_disposition TEXT,
    worktree_ready INTEGER NOT NULL DEFAULT 0`;
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_worktree_details (agent_id TEXT PRIMARY KEY, ${columns});
    CREATE TABLE agent_worktree_details_v7 (
      agent_id TEXT PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE, ${columns});
    INSERT INTO agent_worktree_details_v7
      SELECT agent_id, worktree_location, worktree_disposition, worktree_ready
      FROM agent_worktree_details JOIN agent_runs ON agent_id = id;
    DROP TABLE agent_worktree_details;
    ALTER TABLE agent_worktree_details_v7 RENAME TO agent_worktree_details;
  `);
}

function migrateRoles(db: DatabaseSync): void {
  db.exec(`CREATE TABLE roles (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, provider TEXT NOT NULL,
    model TEXT, effort TEXT, instructions TEXT NOT NULL, allowed_tools_json TEXT,
    permission_mode TEXT NOT NULL, working_folder TEXT NOT NULL, appearance_id TEXT);`);
  seedStarterRoles(db);
}

function migrateWorkspaces(db: DatabaseSync): void {
  db.exec(`CREATE TABLE workspaces (
    id TEXT PRIMARY KEY, path TEXT NOT NULL, path_key TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
  ALTER TABLE controlled_sessions ADD COLUMN workspace_id TEXT;
  ALTER TABLE controlled_sessions ADD COLUMN handoff_source_session_id TEXT;
  CREATE INDEX controlled_sessions_workspace_ended ON controlled_sessions (workspace_id, ended_at);`);

  const rows = db.prepare('SELECT id, cwd, created_at, updated_at FROM controlled_sessions ORDER BY rowid').all() as {
    id: string; cwd: unknown; created_at: number; updated_at: number;
  }[];
  const upsert = db.prepare(`INSERT INTO workspaces (id, path, path_key, name, created_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(path_key) DO UPDATE SET
      created_at = MIN(created_at, excluded.created_at),
      last_used_at = MAX(last_used_at, excluded.last_used_at)
    RETURNING id`);
  const attach = db.prepare('UPDATE controlled_sessions SET workspace_id = ? WHERE id = ?');
  for (const row of rows) {
    if (typeof row.cwd !== 'string') continue;
    const folder = normalizeWorkspacePath(row.cwd);
    if (!folder) continue;
    const name = path.parse(folder.path).base || folder.path;
    const workspace = upsert.get(randomUUID(), folder.path, folder.key, name, row.created_at, row.updated_at) as { id: string };
    attach.run(workspace.id, row.id);
  }
}

export function openAppDb(dataDir: string): AppDb {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = WAL');
    const version = () => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    for (let v = version(); v < migrations.length; v = version()) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (version() === v) {
          const migration = migrations[v];
          if (typeof migration === 'string') db.exec(migration);
          else migration(db);
          db.exec(`PRAGMA user_version = ${v + 1}`);
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* keep the original error */ }
        throw error;
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
  let get: ReturnType<DatabaseSync['prepare']>;
  let set: ReturnType<DatabaseSync['prepare']>;
  try {
    get = db.prepare('SELECT value FROM settings WHERE key = ?');
    set = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    getSetting: key => (get.get(key) as { value: string } | undefined)?.value,
    setSetting: (key, json) => { set.run(key, json); },
    raw: () => db,
    close: () => db.close(),
  };
}
