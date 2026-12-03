import type { AppDb } from '../db';
import { PROVIDER_CAPABILITIES } from '../providers/capabilities';
import type { PermissionMode } from '../providers/types';
import { z } from 'zod';
import type { ChatItem, Provider, WorkspaceHistoryEntry } from '../../../shared/types';

const runtimeData = z.object({
  models: z.array(z.object({ value: z.string(), label: z.string() })),
  resolvedModel: z.string().nullable(),
  resolvedForModel: z.string().nullable(),
  efforts: z.array(z.string()).optional(),
  tokens: z.number().nullable(),
  contextWindow: z.number().nullable(),
  costUsd: z.number().nullable(),
  external: z.literal(true).optional(),
  reopenPending: z.literal(true).optional(),
  reopenEndedAt: z.number().optional(),
  selfHandoff: z.literal(true).optional(),
});

export type SessionRuntimeData = z.infer<typeof runtimeData>;

const chatBase = z.object({ seq: z.number().int().nonnegative(), ts: z.number() });
const chatText = { text: z.string(), truncated: z.literal(true).optional() };
const handoffCapture = z.literal(true).optional();
const chatTool = { toolUseId: z.string(), editedFiles: z.array(z.string()).optional() };
const storedChatItem = z.union([
  chatBase.extend({ kind: z.literal('user'), ...chatText, undelivered: z.literal(true).optional(), handoffCapture }),
  chatBase.extend({ kind: z.literal('assistant'), ...chatText, notice: z.literal('warning').optional(), handoffCapture }),
  chatBase.extend({ kind: z.literal('tool'), ...chatTool, name: z.string(), summary: z.string() }),
  chatBase.extend({ kind: z.literal('toolResult'), ...chatTool, ...chatText, ok: z.boolean() }),
  chatBase.extend({
    kind: z.literal('approval'), approvalId: z.string(), tool: z.string(), summary: z.string(),
    decision: z.enum(['allow', 'allowSession', 'deny', 'answer', 'cancelled']),
  }),
  chatBase.extend({
    kind: z.literal('turn'), ok: z.boolean(), interrupted: z.boolean(),
    durationMs: z.number().nullable(), costUsd: z.number().nullable(),
  }),
  chatBase.extend({
    kind: z.literal('notice'), detail: z.string().optional(),
    code: z.enum(['exited', 'resumed', 'forked', 'spawnFailed', 'resumeFailed', 'selfHandoff', 'versionMismatch', 'warning']),
  }),
  chatBase.extend({
    kind: z.literal('notice'), code: z.literal('sendFailed'), detail: z.string().optional(),
    error: z.enum(['cli-not-found', 'invalid-cwd', 'invalid-input', 'unknown-session',
      'unknown-workspace', 'ended', 'spawn-failed', 'busy', 'unsupported', 'confirm-required']).optional(),
  }),
]);

export interface SessionRecord {
  id: string;
  provider: Provider;
  nativeId: string;
  cwd: string;
  model: string | null;
  effort: string | null;
  permissionMode: PermissionMode;
  parentId: string | null;
  agentId?: string | null;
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
  transaction<T>(action: () => T): T;
  insert(rec: SessionRecord, seed?: readonly ChatItem[]): void;
  /** Deletes the session and its chat items (a create whose process never started). */
  remove(id: string): void;
  update(id: string, patch: SessionPatch): void;
  get(id: string): SessionRecord | null;
  findByNativeId(provider: Provider, nativeId: string): SessionRecord | null;
  /** Sessions with ended_at IS NULL, oldest first. */
  open(): SessionRecord[];
  openChildren(parentId: string): SessionRecord[];
  moveChildren(parentId: string, replacementId: string): void;
  history(workspaceId: string, query: string): WorkspaceHistoryEntry[];
  reopen(workspaceId: string, sessionId: string, now: number, data?: { cwd: string; runtime: SessionRuntimeData }): boolean;
  /** `item.seq` is assigned by the caller (lastSeq + 1). */
  appendItem(sessionId: string, item: ChatItem): void;
  /** -1 when the session has no items. */
  lastSeq(sessionId: string): number;
  /** Valid stored items in descending sequence order. */
  handoffItems(sessionId: string): Iterable<ChatItem>;
  /** Newest `limit` items with seq < beforeSeq (all when null), ascending. */
  page(sessionId: string, beforeSeq: number | null, limit: number): { items: ChatItem[]; hasMore: boolean };
}

const COLUMNS: Record<keyof SessionPatch, string> = {
  nativeId: 'native_id', cwd: 'cwd', model: 'model', effort: 'effort', permissionMode: 'permission_mode',
  parentId: 'parent_id', title: 'title', updatedAt: 'updated_at', endedAt: 'ended_at', runtime: 'runtime_json',
  workspaceId: 'workspace_id', handoffSourceSessionId: 'handoff_source_session_id', agentId: 'agent_id',
};

interface Row {
  id: string; provider: string; native_id: string; cwd: string; model: string | null; effort: string | null;
  permission_mode: string; parent_id: string | null; title: string; created_at: number; updated_at: number; ended_at: number | null;
  runtime_json: string | null; workspace_id: string | null; handoff_source_session_id: string | null; agent_id: string | null;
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
    ...(r.agent_id !== null && { agentId: r.agent_id }),
    ...(runtime && { runtime }),
  };
}

export function createSessionRepo(appDb: AppDb): SessionRepo {
  const db = appDb.raw();
  const ins = db.prepare(
    `INSERT INTO controlled_sessions (id, provider, native_id, cwd, model, effort, permission_mode, parent_id, title,
      created_at, updated_at, ended_at, runtime_json, workspace_id, handoff_source_session_id, agent_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const delSession = db.prepare('DELETE FROM controlled_sessions WHERE id = ?');
  const delItems = db.prepare('DELETE FROM chat_items WHERE session_id = ?');
  const get = db.prepare('SELECT * FROM controlled_sessions WHERE id = ?');
  const byNativeId = db.prepare(`SELECT * FROM controlled_sessions WHERE provider = ? AND native_id = ?
    ORDER BY ended_at IS NOT NULL, ended_at DESC, updated_at DESC, id ASC LIMIT 1`);
  const open = db.prepare('SELECT * FROM controlled_sessions WHERE ended_at IS NULL ORDER BY created_at ASC, rowid ASC');
  const children = db.prepare('SELECT * FROM controlled_sessions WHERE parent_id = ? AND ended_at IS NULL');
  const move = db.prepare('UPDATE controlled_sessions SET parent_id = ? WHERE parent_id = ?');
  const ended = db.prepare(`SELECT id, provider, native_id, title, ended_at, parent_id, agent_id FROM controlled_sessions
    WHERE workspace_id = ? AND ended_at IS NOT NULL ORDER BY ended_at DESC, id ASC`);
  const reopen = db.prepare(`UPDATE controlled_sessions SET ended_at = NULL, updated_at = ?
    WHERE workspace_id = ? AND id = ? AND ended_at IS NOT NULL`);
  const reopenWithData = db.prepare(`UPDATE controlled_sessions SET ended_at = NULL, updated_at = ?, cwd = ?, runtime_json = ?
    WHERE workspace_id = ? AND id = ? AND ended_at IS NOT NULL`);
  const append = db.prepare('INSERT INTO chat_items (session_id, seq, ts, json) VALUES (?, ?, ?, ?)');
  const last = db.prepare('SELECT MAX(seq) AS m FROM chat_items WHERE session_id = ?');
  const oldestItems = db.prepare('SELECT json FROM chat_items WHERE session_id = ? ORDER BY seq ASC');
  const newestItems = db.prepare('SELECT json FROM chat_items WHERE session_id = ? ORDER BY seq DESC');
  const pageAll = db.prepare('SELECT json FROM chat_items WHERE session_id = ? ORDER BY seq DESC LIMIT ?');
  const pageBefore = db.prepare('SELECT json FROM chat_items WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?');

  function firstUserText(sessionId: string): string | null {
    for (const row of oldestItems.iterate(sessionId)) {
      try {
        const item = JSON.parse(row.json as string) as Partial<ChatItem> | null;
        if (item?.kind === 'user' && typeof item.text === 'string') return item.text;
      } catch { /* Skip corrupt legacy items. */ }
    }
    return null;
  }

  function insert(r: SessionRecord) {
    ins.run(
      r.id, r.provider, r.nativeId, r.cwd, r.model, r.effort, r.permissionMode, r.parentId, r.title,
      r.createdAt, r.updatedAt, r.endedAt, r.runtime ? JSON.stringify(r.runtime) : null, r.workspaceId, r.handoffSourceSessionId, r.agentId ?? null,
    );
  }

  function transaction<T>(action: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
      throw error;
    }
  }

  return {
    transaction,
    insert: (r, seed) => {
      if (!seed?.length) { insert(r); return; }
      transaction(() => {
        insert(r);
        for (const item of seed) append.run(r.id, item.seq, item.ts, JSON.stringify(item));
      });
    },
    remove: id => transaction(() => {
      delItems.run(id);
      delSession.run(id);
    }),
    update: (id, patch) => {
      const keys = (Object.keys(patch) as (keyof SessionPatch)[]).filter(k => Object.hasOwn(COLUMNS, k) && patch[k] !== undefined);
      if (keys.length === 0) return;
      // Column names come from the fixed COLUMNS map, never from input.
      const sql = `UPDATE controlled_sessions SET ${keys.map(k => `${COLUMNS[k]} = ?`).join(', ')} WHERE id = ?`;
      db.prepare(sql).run(...keys.map(k => k === 'runtime' ? JSON.stringify(patch.runtime) : patch[k] as string | number | null), id);
    },
    get: id => {
      const row = get.get(id) as Row | undefined;
      return row ? toRecord(row) : null;
    },
    findByNativeId: (provider, nativeId) => {
      const row = byNativeId.get(provider, nativeId) as Row | undefined;
      return row ? toRecord(row) : null;
    },
    open: () => (open.all() as unknown as Row[]).map(toRecord),
    openChildren: id => (children.all(id) as unknown as Row[]).map(toRecord),
    moveChildren: (id, replacementId) => { move.run(replacementId, id); },
    history: (workspaceId, query) => {
      const needle = query.trim().toLowerCase();
      const entries: WorkspaceHistoryEntry[] = [];
      const rows = ended.all(workspaceId) as unknown as (Pick<Row, 'id' | 'provider' | 'native_id' | 'title' | 'parent_id' | 'agent_id'> & { ended_at: number })[];
      for (const row of rows) {
        if (!Object.hasOwn(PROVIDER_CAPABILITIES, row.provider)) continue;
        const text = firstUserText(row.id);
        if (!row.title.toLowerCase().includes(needle) && !text?.toLowerCase().includes(needle)) continue;
        entries.push({
          sessionId: row.id, provider: row.provider as Provider, title: row.title, endedAt: row.ended_at,
          parentId: row.parent_id, agentId: row.agent_id,
          firstUserText: text?.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '') ?? null,
          canResume: row.native_id !== '',
        });
      }
      return entries;
    },
    reopen: (workspaceId, sessionId, now, data) => {
      const result = data
        ? reopenWithData.run(now, data.cwd, JSON.stringify(data.runtime), workspaceId, sessionId)
        : reopen.run(now, workspaceId, sessionId);
      return Number(result.changes) > 0;
    },
    appendItem: (sessionId, item) => { append.run(sessionId, item.seq, item.ts, JSON.stringify(item)); },
    lastSeq: sessionId => ((last.get(sessionId) as { m: number | null }).m ?? -1),
    *handoffItems(sessionId) {
      for (const row of newestItems.iterate(sessionId)) {
        try {
          const item = storedChatItem.safeParse(JSON.parse(row.json as string));
          if (item.success) yield item.data;
        } catch { /* Skip invalid JSON. */ }
      }
    },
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
