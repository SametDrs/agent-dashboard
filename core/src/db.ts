import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from './util/sqlite';

export interface AppDb {
  /** Raw JSON text, or undefined when the key was never written. */
  getSetting(key: string): string | undefined;
  setSetting(key: string, json: string): void;
  /** The open handle, for repos in core/src only. */
  raw(): DatabaseSync;
  close(): void;
}

// Each entry migrates from user_version = index to index + 1.
const migrations: string[] = [
  'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  `CREATE TABLE controlled_sessions (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, native_id TEXT NOT NULL, cwd TEXT NOT NULL,
    model TEXT, effort TEXT, permission_mode TEXT NOT NULL, parent_id TEXT, title TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ended_at INTEGER);
  CREATE TABLE chat_items (
    session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL, json TEXT NOT NULL,
    PRIMARY KEY (session_id, seq));`,
  'ALTER TABLE controlled_sessions ADD COLUMN runtime_json TEXT',
];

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
          db.exec(migrations[v]);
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
