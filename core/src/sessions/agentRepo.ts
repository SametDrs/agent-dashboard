import type { AgentFailure, AgentRunView, AgentState, Role } from '../../../shared/types';
import type { AppDb } from '../db';
import { roleInputSchema } from '../roles/schema';
import type { AgentWorktree } from '../workspaces/agentWorktree';

export type WorktreeDisposition = { state: 'applying' | 'merged' | 'discarded'; revision: string; cleaned?: boolean };

export interface AgentRun {
  id: string;
  parentId: string;
  sessionId: string | null;
  workspaceId: string;
  role: Role;
  task: string;
  state: AgentState;
  result: string | null;
  error: AgentFailure | null;
  updatedAt: number;
  worktreePath: string | null;
  worktreeBaseCommit: string | null;
  worktree: AgentWorktree | null;
  worktreeReady: boolean;
  worktreeDisposition: WorktreeDisposition | null;
}

type NewAgentRun = Pick<AgentRun, 'id' | 'parentId' | 'workspaceId' | 'role' | 'task'> & {
  state: 'pending-approval' | 'starting'; now: number;
};
type AgentPatch = Partial<Pick<AgentRun, 'sessionId' | 'state' | 'result' | 'error' | 'updatedAt' | 'worktreePath' | 'worktreeBaseCommit'>>;

export interface AgentRepo {
  insert(run: NewAgentRun): void;
  get(id: string): AgentRun | null;
  getOwned(parentId: string, id: string): AgentRunView | null;
  list(): AgentRunView[];
  approvePending(id: string, now: number): boolean;
  update(id: string, patch: AgentPatch): void;
  setWorktree(id: string, tree: AgentWorktree): void;
  markWorktreeReady(id: string): void;
  setWorktreeDisposition(id: string, disposition: WorktreeDisposition | null): void;
  moveChildren(parentId: string, replacementId: string, now: number): void;
}

interface Row {
  id: string; parent_id: string; session_id: string | null; workspace_id: string;
  role_json: string; task: string; state: AgentState; result: string | null; failure: AgentFailure | null;
  updated_at: number; worktree_path: string | null; worktree_base_commit: string | null;
  worktree_location: string | null; worktree_disposition: string | null; worktree_ready: number | null;
}

const columns: Record<keyof AgentPatch, string> = {
  sessionId: 'session_id', state: 'state', result: 'result', error: 'failure', updatedAt: 'updated_at',
  worktreePath: 'worktree_path', worktreeBaseCommit: 'worktree_base_commit',
};

function read(row: unknown): AgentRun | null {
  if (!row) return null;
  const r = row as Row;
  try {
    const json = JSON.parse(r.role_json) as { id?: unknown } | null;
    const role = roleInputSchema.safeParse(json);
    if (!role.success || typeof json?.id !== 'string') return null;
    return {
      id: r.id, parentId: r.parent_id, sessionId: r.session_id, workspaceId: r.workspace_id,
      role: { ...role.data, id: json.id }, task: r.task, state: r.state, result: r.result, error: r.failure,
      updatedAt: r.updated_at, worktreePath: r.worktree_path, worktreeBaseCommit: r.worktree_base_commit,
      worktree: r.worktree_location && r.worktree_path && r.worktree_base_commit
        ? { ...JSON.parse(r.worktree_location), path: r.worktree_path, base: r.worktree_base_commit } as AgentWorktree : null,
      worktreeDisposition: r.worktree_disposition ? JSON.parse(r.worktree_disposition) as WorktreeDisposition : null,
      worktreeReady: r.worktree_ready === 1,
    };
  } catch {
    return null;
  }
}

export function agentTaskPreview(task: string): string {
  return task.slice(0, 160).replace(/[\uD800-\uDBFF]$/u, '');
}

function view(run: AgentRun): AgentRunView {
  const disposition = run.worktreeDisposition;
  const worktree = disposition?.state === 'merged' ? (disposition.cleaned ? 'merged' : 'cleanup-merge')
    : disposition?.state === 'discarded' ? (disposition.cleaned ? 'discarded' : 'cleanup-discard')
      : run.worktree ? 'review' : undefined;
  return {
    id: run.id, parentId: run.parentId, sessionId: run.sessionId, workspaceId: run.workspaceId,
    roleId: run.role.id, role: run.role.name, provider: run.role.provider,
    taskPreview: agentTaskPreview(run.task),
    state: run.state, result: run.result, error: run.error, updatedAt: run.updatedAt,
    ...(worktree && { worktree }),
  };
}

export function createAgentRepo(appDb: AppDb): AgentRepo {
  const db = appDb.raw();
  // The companion table extends existing v6 run rows without touching legacy worktree fields.
  db.exec(`CREATE TABLE IF NOT EXISTS agent_worktree_details (
    agent_id TEXT PRIMARY KEY REFERENCES agent_runs(id), worktree_location TEXT NOT NULL,
    worktree_disposition TEXT, worktree_ready INTEGER NOT NULL DEFAULT 0)`);
  const insert = db.prepare(`INSERT INTO agent_runs (id, parent_id, workspace_id, role_json, task, state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const select = `SELECT agent_runs.*, worktree_location, worktree_disposition, worktree_ready FROM agent_runs
    LEFT JOIN agent_worktree_details ON agent_id = id`;
  const get = db.prepare(`${select} WHERE id = ?`);
  const owned = db.prepare(`${select} WHERE parent_id = ? AND id = ?`);
  const list = db.prepare(`${select} ORDER BY created_at, id`);
  const savePath = db.prepare('UPDATE agent_runs SET worktree_path = ?, worktree_base_commit = ? WHERE id = ?');
  const saveLocation = db.prepare('INSERT INTO agent_worktree_details (agent_id, worktree_location) VALUES (?, ?)');
  const markReady = db.prepare('UPDATE agent_worktree_details SET worktree_ready = 1 WHERE agent_id = ?');
  const setDisposition = db.prepare('UPDATE agent_worktree_details SET worktree_disposition = ? WHERE agent_id = ?');
  const approve = db.prepare(`UPDATE agent_runs SET state = 'starting', updated_at = ?
    WHERE id = ? AND state = 'pending-approval' AND session_id IS NULL`);
  const move = db.prepare('UPDATE agent_runs SET parent_id = ?, updated_at = ? WHERE parent_id = ?');
  return {
    insert: run => { insert.run(run.id, run.parentId, run.workspaceId, JSON.stringify(run.role), run.task, run.state, run.now, run.now); },
    get: id => read(get.get(id)),
    getOwned: (parentId, id) => {
      const run = read(owned.get(parentId, id));
      return run && view(run);
    },
    list: () => list.all().map(read).filter(run => run !== null).map(view),
    approvePending: (id, now) => Number(approve.run(now, id).changes) === 1,
    update: (id, patch) => {
      const keys = (Object.keys(patch) as (keyof AgentPatch)[]).filter(k => Object.hasOwn(columns, k) && patch[k] !== undefined);
      if (!keys.length) return;
      db.prepare(`UPDATE agent_runs SET ${keys.map(key => `${columns[key]} = ?`).join(', ')} WHERE id = ?`)
        .run(...keys.map(key => patch[key] ?? null), id);
    },
    setWorktree: (id, tree) => {
      saveLocation.run(id, JSON.stringify({ original: tree.original, cwd: tree.cwd }));
      savePath.run(tree.path, tree.base, id);
    },
    markWorktreeReady: id => {
      if (Number(markReady.run(id).changes) !== 1) throw new Error('worktree-unavailable');
    },
    setWorktreeDisposition: (id, disposition) => {
      if (Number(setDisposition.run(disposition ? JSON.stringify(disposition) : null, id).changes) !== 1) {
        throw new Error('worktree-unavailable');
      }
    },
    moveChildren: (parentId, replacementId, now) => { move.run(replacementId, now, parentId); },
  };
}
