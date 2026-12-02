import type { AppDb } from '../db';
import type { PermissionMode } from '../providers/types';
import { z } from 'zod';
import type { ChatItem, Provider } from '../../../shared/types';

const runtimeData = z.object({
  models: z.array(z.object({ value: z.string(), label: z.string() })),
  resolvedModel: z.string().nullable(),
  resolvedForModel: z.string().nullable(),
  efforts: z.array(z.string()).optional(),
  tokens: z.number().nullable(),
  contextWindow: z.number().nullable(),
  costUsd: z.number().nullable(),
});

export type SessionRuntimeData = z.infer<typeof runtimeData>;

export interface SessionRecord {
  id: string;
  provider: Provider;
  nativeId: string;
  cwd: string;
  model: string | null;
  effort: string | null;
  permissionMode: PermissionMode;
  parentId: string | null;
  title: string;
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
  workspaceId: string | null;
  handoffSourceSessionId: string | null;
  runtime?: SessionRuntimeData;
}

export type SessionPatch = Partial<Omit<SessionRecord, 'id' | 'provider' | 'createdAt'>>;

export interface SessionRepo {
  insert(rec: SessionRecord): void;
  /** Deletes the session and its chat items (a create whose process never started). */
  remove(id: string): void;
  update(id: string, patch: SessionPatch): void;
  /** Sessions with ended_at IS NULL, oldest first. */
  open(): SessionRecord[];
  /** `item.seq` is assigned by the caller (lastSeq + 1). */
  appendItem(sessionId: string, item: ChatItem): void;
  /** -1 when the session has no items. */
  lastSeq(sessionId: string): number;
  /** Newest `limit` items with seq < beforeSeq (all when null), ascending. */
  page(sessionId: string, beforeSeq: number | null, limit: number): { items: ChatItem[]; hasMore: boolean };
}

const COLUMNS: Record<keyof SessionPatch, string> = {
  nativeId: 'native_id', cwd: 'cwd', model: 'model', effort: 'effort', permissionMode: 'permission_mode',
  parentId: 'parent_id', title: 'title', updatedAt: 'updated_at', endedAt: 'ended_at', runtime: 'runtime_json',
  workspaceId: 'workspace_id', handoffSourceSessionId: 'handoff_source_session_id',
};

interface Row {
  id: string; provider: string; native_id: string; cwd: string; model: string | null; effort: string | null;
  permission_mode: string; parent_id: string | null; title: string; created_at: number; updated_at: number; ended_at: number | null;
  runtime_json: string | null; workspace_id: string | null; handoff_source_session_id: string | null;
}

function readRuntime(json: string | null): SessionRuntimeData | undefined {
  if (json === null) return;
  try {
    const result = runtimeData.safeParse(JSON.parse(json));
    if (result.success) return result.data;
  } catch { /* Ignore corrupt metadata. */ }
}

function toRecord(r: Row): SessionRecord {
  const runtime = readRuntime(r.runtime_json);
  return {
    id: r.id, provider: r.provider as Provider, nativeId: r.native_id, cwd: r.cwd, model: r.model, effort: r.effort,
    permissionMode: r.permission_mode as PermissionMode, parentId: r.parent_id, title: r.title,
    createdAt: r.created_at, updatedAt: r.updated_at, endedAt: r.ended_at,
    workspaceId: r.workspace_id, handoffSourceSessionId: r.handoff_source_session_id,
    ...(runtime && { runtime }),
  };
}

export function createSessionRepo(appDb: AppDb): SessionRepo {
  const db = appDb.raw();
  const ins = db.prepare(
    `INSERT INTO controlled_sessions (id, provider, native_id, cwd, model, effort, permission_mode, parent_id, title,
      created_at, updated_at, ended_at, runtime_json, workspace_id, handoff_source_session_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const delSession = db.prepare('DELETE FROM controlled_sessions WHERE id = ?');
  const delItems = db.prepare('DELETE FROM chat_items WHERE session_id = ?');
  const open = db.prepare('SELECT * FROM controlled_sessions WHERE ended_at IS NULL ORDER BY created_at ASC, rowid ASC');
  const append = db.prepare('INSERT INTO chat_items (session_id, seq, ts, json) VALUES (?, ?, ?, ?)');
  const last = db.prepare('SELECT MAX(seq) AS m FROM chat_items WHERE session_id = ?');
  const pageAll = db.prepare('SELECT json FROM chat_items WHERE session_id = ? ORDER BY seq DESC LIMIT ?');
  const pageBefore = db.prepare('SELECT json FROM chat_items WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?');
  return {
    insert: r => {
      ins.run(
        r.id, r.provider, r.nativeId, r.cwd, r.model, r.effort, r.permissionMode, r.parentId, r.title,
        r.createdAt, r.updatedAt, r.endedAt, r.runtime ? JSON.stringify(r.runtime) : null, r.workspaceId, r.handoffSourceSessionId,
      );
    },
    remove: id => {
      db.exec('BEGIN IMMEDIATE');
      try {
        delItems.run(id);
        delSession.run(id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    update: (id, patch) => {
      const keys = (Object.keys(patch) as (keyof SessionPatch)[]).filter(k => Object.hasOwn(COLUMNS, k) && patch[k] !== undefined);
      if (keys.length === 0) return;
      // Column names come from the fixed COLUMNS map, never from input.
      const sql = `UPDATE controlled_sessions SET ${keys.map(k => `${COLUMNS[k]} = ?`).join(', ')} WHERE id = ?`;
      db.prepare(sql).run(...keys.map(k => k === 'runtime' ? JSON.stringify(patch.runtime) : patch[k] as string | number | null), id);
    },
    open: () => (open.all() as unknown as Row[]).map(toRecord),
    appendItem: (sessionId, item) => { append.run(sessionId, item.seq, item.ts, JSON.stringify(item)); },
    lastSeq: sessionId => ((last.get(sessionId) as { m: number | null }).m ?? -1),
    page: (sessionId, beforeSeq, limit) => {
      const rows = (beforeSeq === null ? pageAll.all(sessionId, limit + 1) : pageBefore.all(sessionId, beforeSeq, limit + 1)) as unknown as { json: string }[];
      const hasMore = rows.length > limit;
      const items: ChatItem[] = [];
      for (const r of rows.slice(0, limit).reverse()) {
        // A corrupt row is skipped: one bad item must not make the whole history unreadable.
        try {
          const item: unknown = JSON.parse(r.json);
          if (item && typeof item === 'object') items.push(item as ChatItem);
        } catch { /* skip */ }
      }
      return { items, hasMore };
    },
  };
}
