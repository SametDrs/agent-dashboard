import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Workspace } from '../../../shared/types';
import type { AppDb } from '../db';
import type { NormalizedWorkspacePath } from './path';

export interface WorkspaceRepo {
  list(): Workspace[];
  get(id: string): Workspace | null;
  upsert(folder: NormalizedWorkspacePath, now: number): Workspace;
  attachSession(sessionId: string, folder: NormalizedWorkspacePath, now: number): string;
  attachSession(sessionId: string, folder: NormalizedWorkspacePath, now: number, commit: (workspaceId: string) => boolean): string | null;
  rename(id: string, name: string): Workspace | null;
  archive(id: string): 'archived' | 'missing' | 'busy';
  touch(id: string, now: number): void;
}

interface WorkspaceRow {
  id: string;
  path: string;
  name: string;
  created_at: number;
  last_used_at: number;
  archived: number;
}

function toWorkspace(row: WorkspaceRow): Workspace {
  return {
    id: row.id, path: row.path, name: row.name, createdAt: row.created_at,
    lastUsedAt: row.last_used_at, archived: row.archived !== 0,
  };
}

export function createWorkspaceRepo(appDb: AppDb): WorkspaceRepo {
  const db = appDb.raw();
  const list = db.prepare('SELECT * FROM workspaces ORDER BY last_used_at DESC, id ASC');
  const get = db.prepare('SELECT * FROM workspaces WHERE id = ?');
  const upsertStmt = db.prepare(`INSERT INTO workspaces (id, path, path_key, name, created_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(path_key) DO UPDATE SET last_used_at = excluded.last_used_at, archived = 0
    RETURNING *`);
  const attach = db.prepare('UPDATE controlled_sessions SET workspace_id = ? WHERE id = ?');
  const rename = db.prepare('UPDATE workspaces SET name = ? WHERE id = ? RETURNING *');
  const archive = db.prepare(`UPDATE workspaces SET archived = 1 WHERE id = ? AND NOT EXISTS (
    SELECT 1 FROM controlled_sessions WHERE workspace_id = workspaces.id AND ended_at IS NULL
  ) RETURNING id`);
  const touch = db.prepare('UPDATE workspaces SET last_used_at = ? WHERE id = ?');

  function upsert(folder: NormalizedWorkspacePath, now: number): Workspace {
    const name = path.parse(folder.path).base || folder.path;
    const row = upsertStmt.get(randomUUID(), folder.path, folder.key, name, now, now) as unknown as WorkspaceRow;
    return toWorkspace(row);
  }

  function attachSession(sessionId: string, folder: NormalizedWorkspacePath, now: number): string;
  function attachSession(sessionId: string, folder: NormalizedWorkspacePath, now: number, commit: (workspaceId: string) => boolean): string | null;
  function attachSession(sessionId: string, folder: NormalizedWorkspacePath, now: number, commit?: (workspaceId: string) => boolean): string | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      const { id } = upsert(folder, now);
      if (!attach.run(id, sessionId).changes) throw new Error('Session is missing');
      if (commit && !commit(id)) {
        db.exec('ROLLBACK');
        return null;
      }
      db.exec('COMMIT');
      return id;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* keep the original error */ }
      throw error;
    }
  }

  return {
    list: () => (list.all() as unknown as WorkspaceRow[]).map(toWorkspace),
    get: id => {
      const row = get.get(id) as WorkspaceRow | undefined;
      return row ? toWorkspace(row) : null;
    },
    upsert,
    attachSession,
    rename: (id, name) => {
      const row = rename.get(name, id) as WorkspaceRow | undefined;
      return row ? toWorkspace(row) : null;
    },
    archive: id => {
      if (archive.get(id)) return 'archived';
      return get.get(id) ? 'busy' : 'missing';
    },
    touch: (id, now) => { touch.run(now, id); },
  };
}
