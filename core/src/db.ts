import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from './util/sqlite';

export interface AppDb {
  /** Raw JSON text, or undefined when the key was never written. */
  getSetting(key: string): string | undefined;
  setSetting(key: string, json: string): void;
  close(): void;
}

// Each entry migrates from user_version = index to index + 1.
const migrations: string[] = [
  'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
];

export function openAppDb(dataDir: string): AppDb {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 5000');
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
        db.exec('ROLLBACK');
        throw error;
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
  const get = db.prepare('SELECT value FROM settings WHERE key = ?');
  const set = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  return {
    getSetting: key => (get.get(key) as { value: string } | undefined)?.value,
    setSetting: (key, json) => { set.run(key, json); },
    close: () => db.close(),
  };
}
