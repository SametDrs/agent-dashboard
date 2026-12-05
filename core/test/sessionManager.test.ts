import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ChatItem, ControlledSession, HandoffDoneMsg, Provider, ProviderCapabilities, Role, SpawnApprovalMode } from '../../shared/types';
import { openAppDb, type AppDb } from '../src/db';
import { NeedsRestartError, type AdapterEvent, type ApprovalAnswer, type PermissionMode, type ProviderAdapter, type ProviderSession, type StartOptions } from '../src/providers/types';
import type { ExternalSessionSnapshot } from '../src/sessions/external';
import { appendHandoffDiff, buildHandoffFallback, GIT_DIFF_TIMEOUT_MS, HANDOFF_TEXT_CAP } from '../src/sessions/handoffSummary';
import { approvalSummary, HANDOFF_CAPTURE_MS, SessionManager, TEXT_CAP, type CreateRequest, type SessionManagerOptions } from '../src/sessions/manager';
import { createSessionRepo, type SessionRepo } from '../src/sessions/repo';
import { createAgentRepo } from '../src/sessions/agentRepo';
import { createAgentWorktrees } from '../src/workspaces/agentWorktree';
import { SPAWN_APPROVAL_MS } from '../src/sessions/spawnPolicy';
import { existingWorkspacePath } from '../src/workspaces/path';
import * as workspacePaths from '../src/workspaces/path';
import { createWorkspaceRepo, type WorkspaceRepo } from '../src/workspaces/repo';

class FakeSession implements ProviderSession {
  readonly handoffCapture = 'ask';
  sent: string[] = [];
  responses: { id: string; answer: ApprovalAnswer }[] = [];
  interrupts = 0;
  models: string[] = [];
  modes: PermissionMode[] = [];
  efforts: string[] = [];
  setEffort?: (effort: string) => Promise<void>;
  closed = 0;
  exited = false;
  /** The child exited but its exit event is not delivered yet: writes fail. */
  dead = false;
  private capturing = false;
  private open = new Set<string>();
  constructor(private readonly onEvent: (e: AdapterEvent) => void, readonly synchronousRestartCheck = true) {}
  emit(e: AdapterEvent) {
    if (e.type === 'exit') this.exited = true;
    if (e.type === 'exit' || e.type === 'turn.end') this.capturing = false;
    if (e.type === 'turn.end') this.open.clear();
    this.onEvent(e);
  }
  init(nativeId: string, model: string | null = null) {
    this.emit({ type: 'init', nativeId, model, models: [{ value: 'opus', label: 'Opus' }] });
  }
  ask(id: string, tool: string, input: unknown, canAllowSession = false) {
    this.open.add(id);
    const kind = tool === 'AskUserQuestion' ? 'question' : tool === 'ExitPlanMode' ? 'plan' : 'tool';
    this.emit({ type: 'approval.request', ask: { id, tool, toolUseId: null, kind, input, canAllowSession } });
  }
  send(text: string, options?: { handoff?: boolean }) {
    if (this.dead || this.exited) return false;
    this.sent.push(text);
    if (options?.handoff) {
      this.capturing = true;
      this.emit({ type: 'turn.start' });
    }
    return true;
  }
  respond(id: string, answer: ApprovalAnswer) {
    if (this.exited || !this.open.has(id)) return false;
    this.open.delete(id);
    this.responses.push({ id, answer });
    return true;
  }
  async interrupt() {
    this.interrupts++;
    if (this.capturing) {
      await Promise.resolve();
      if (this.capturing) this.emit({ ...result, ok: false, interrupted: true });
    }
  }
  async setModel(model: string) { this.models.push(model); }
  async setPermissionMode(mode: PermissionMode) { this.modes.push(mode); }
  close() {
    this.closed++;
    if (!this.exited) this.emit({ type: 'exit', code: 0, stderrTail: '' });
    return Promise.resolve();
  }
}

const CLAUDE_CAPS: ProviderCapabilities = {
  permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'],
  liveModel: true, liveEffort: false, livePermissionMode: true, allowSession: true, chooseSessionId: true,
};
/** A provider that picks its own session id (Codex-like). */
const PICKS_ID: ProviderCapabilities = {
  permissionModes: ['ask', 'bypass'],
  liveModel: true, liveEffort: false, livePermissionMode: true, allowSession: true, chooseSessionId: false,
};

interface FakeOptions { provider?: Provider; capabilities?: ProviderCapabilities; efforts?: string[] }
function fakeAdapter(o: FakeOptions = {}) {
  const starts: { opts: StartOptions; session: FakeSession }[] = [];
  const ctl = { deadNext: false };
  const capabilities = o.capabilities ?? CLAUDE_CAPS;
  const adapter: ProviderAdapter = {
    provider: o.provider ?? 'claude',
    efforts: o.efforts ?? ['low', 'medium', 'high', 'xhigh', 'max'],
    capabilities,
    start(opts, onEvent) {
      const session = new FakeSession(onEvent, adapter.provider === 'claude');
      if (capabilities.liveEffort) session.setEffort = async (effort: string) => { session.efforts.push(effort); };
      // A process that exited right after the spawn, its exit event not delivered yet.
      if (ctl.deadNext) session.dead = true;
      starts.push({ opts, session });
      return session;
    },
  };
  return { adapter, starts, ctl, last: () => starts[starts.length - 1].session };
}

let dir: string;
let cwd: string;
let db: AppDb;
let repo: SessionRepo;
let workspaces: WorkspaceRepo;
let clock: number;
let published: ControlledSession[];
let chats: { sessionId: string; items: ChatItem[] }[];
let deltas: { sessionId: string; text: string }[];
let managers: SessionManager[];

type Source = ProviderAdapter | null | (() => ProviderAdapter | null);
function makeManager(adapter: Source) {
  return makeManagerWith({ claude: adapter });
}
function makeManagerWith(adapters: Partial<Record<Provider, Source>>, log = (_msg: string) => {}, workspaceChanged = () => {},
  handoffOptions: Partial<SessionManagerOptions> = {}) {
  const m = new SessionManager({
    repo, adapters: { claude: null, codex: null, agy: null, ...adapters }, now: () => ++clock,
    agents: createAgentRepo(db), workspaces, workspaceChanged,
    publish: s => { published.push(s); },
    chat: (sessionId, items) => { chats.push({ sessionId, items }); },
    delta: (sessionId, text) => { deltas.push({ sessionId, text }); },
    log,
    ...handoffOptions,
  });
  managers.push(m);
  return m;
}
const base: Omit<CreateRequest, 'cwd'> = { provider: 'claude', model: null, effort: null, permissionMode: 'ask' };
const items = (id: string) => repo.page(id, null, 1000).items;
const strip = (list: ChatItem[]) => list.map(({ seq: _s, ts: _t, ...rest }) => rest);
const lastState = (id: string) => [...published].reverse().find(s => s.id === id)!;

async function created(m: SessionManager, opts: Partial<typeof base> = {}) {
  const r = await m.create({ ...base, cwd, ...opts });
  if (!r.ok) throw new Error(`create failed: ${r.error}`);
  return r.sessionId;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dashboard-mgr-'));
  cwd = join(dir, 'proje çalışma');
  mkdirSync(cwd);
  db = openAppDb(join(dir, 'data'));
  repo = createSessionRepo(db);
  workspaces = createWorkspaceRepo(db);
  clock = 1000;
  published = [];
  chats = [];
  deltas = [];
  managers = [];
});
afterEach(async () => {
  vi.useRealTimers();
  for (const m of managers) await m.closeAll();
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('create persists and publishes starting→idle', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m, { model: 'opus', effort: 'high', permissionMode: 'acceptEdits' });
  expect(f.starts).toHaveLength(1);
  expect(f.starts[0].opts).toEqual({ cwd, model: 'opus', effort: 'high', permissionMode: 'acceptEdits', sessionId: id, resume: false });
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const [rec] = repo.open();
  expect(rec).toMatchObject({ id, nativeId: id, cwd, model: 'opus', effort: 'high', permissionMode: 'acceptEdits', title: basename(cwd), endedAt: null });
  expect(lastState(id)).toMatchObject({ status: 'starting', live: true, pending: [], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
  f.last().init(id);
  expect(lastState(id)).toMatchObject({ status: 'idle', live: true, models: [{ value: 'opus', label: 'Opus' }] });
  expect(m.list()).toEqual([lastState(id)]);
});

const summaryPrompt = 'Summarize this conversation for a developer taking over. Include the goal, decisions, work done, open work, and changed files. Reply with the summary only. Do not use tools.';
const result = { type: 'turn.end', ok: true, interrupted: false, durationMs: null, costUsd: null } as const;

const childRole: Role = {
  id: 'role', name: 'reviewer', provider: 'claude', model: null, effort: null, instructions: 'Review changes.',
  allowedTools: null, permissionMode: 'plan', workingFolder: 'shared', appearanceId: null,
};

async function spawnSetup(mode: SpawnApprovalMode = 'never', limit = 5, role: Role = childRole,
  options: Partial<SessionManagerOptions> = {}) {
  const fake = fakeAdapter();
  const agents = createAgentRepo(db);
  const manager = makeManagerWith({ claude: fake.adapter }, undefined, undefined, {
    agents, roles: () => [{ ...role, inactiveReason: null }],
    spawnSettings: () => ({ spawnApprovalMode: mode, concurrentAgentLimit: limit }),
    ...options,
  });
  const parentId = await created(manager);
  const parent = fake.last();
  parent.init(parentId);
  return { fake, agents, manager, parent, parentId, caller: { parentId, source: 'renderer' as const } };
}

test('returns the reservation id before approval and start', async () => {
  const { manager, fake, agents, parent, caller, parentId } = await spawnSetup('always');
  let unblock!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  const start = manager.startRoleChild.bind(manager);
  const launch = vi.spyOn(manager, 'startRoleChild').mockImplementationOnce(async (id, signal) => {
    await blocked;
    return start(id, signal);
  });
  const gated = manager.requestRoleSpawn(caller, 'Reviewer', 'Review the change');
  expect(gated).toMatchObject({ ok: true, state: 'pending-approval' });
  if (!gated.ok) throw new Error(gated.error);
  expect(agents.get(gated.id)).toMatchObject({ sessionId: null, parentId });
  const card = lastState(parentId).pending[0];
  expect(card).toMatchObject({ kind: 'spawn', spawn: { agentId: gated.id, reason: ['always'], bypass: false } });
  expect(fake.starts).toHaveLength(1);
  expect(manager.approve(parentId, card.id, { decision: 'allowSession' })).toBe('invalid-input');
  expect(manager.approve(parentId, card.id, { decision: 'allow' })).toBeNull();
  expect(manager.approve(parentId, card.id, { decision: 'allow' })).toBeNull();
  try {
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    expect(agents.get(gated.id)).toMatchObject({ state: 'starting', sessionId: null });
    expect(fake.starts).toHaveLength(1);
  } finally {
    unblock();
  }
  await vi.waitFor(() => expect(agents.get(gated.id)).toMatchObject({ state: 'running' }));
  expect(fake.last().sent).toEqual(['Review the change']);
  expect(parent.responses).toEqual([]);

  const ungated = await spawnSetup();
  const started = ungated.manager.requestRoleSpawn(ungated.caller, 'reviewer', 'Start now');
  expect(started).toMatchObject({ ok: true, state: 'starting' });
  if (!started.ok) throw new Error(started.error);
  expect(ungated.agents.get(started.id)?.sessionId).toBeNull();
  expect(ungated.fake.starts).toHaveLength(1);
  await vi.waitFor(() => expect(ungated.fake.last().sent).toEqual(['Start now']));
});

test('the sixth reservation asks even in never mode', async () => {
  const { manager, fake, agents, caller } = await spawnSetup();
  const otherId = await created(manager);
  fake.last().init(otherId);
  const other = { parentId: otherId, source: 'renderer' as const };
  fake.ctl.deadNext = true;
  const starts = Array.from({ length: 5 }, () => manager.requestRoleSpawn(caller, 'reviewer', 'Review'));
  expect(starts.every(start => start.ok && start.state === 'starting')).toBe(true);
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Over the parent limit')).toEqual({ ok: false, error: 'busy' });
  const extra = manager.requestRoleSpawn(other, 'reviewer', 'Over the app threshold');
  expect(extra).toMatchObject({ ok: true, state: 'pending-approval' });
  if (!extra.ok) throw new Error(extra.error);
  const card = lastState(otherId).pending[0];
  expect(card.spawn).toMatchObject({ agentId: extra.id, reason: ['capacity'] });
  await vi.waitFor(() => expect(agents.list().filter(run => run.state === 'failed')).toHaveLength(5));
  fake.ctl.deadNext = false;
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Retry')).toMatchObject({ ok: true, state: 'starting' });
  expect(manager.approve(otherId, card.id, { decision: 'deny' })).toBeNull();
  expect(agents.get(extra.id)).toMatchObject({ state: 'cancelled', error: 'approval-denied', sessionId: null });
});

test('expires and cancels spawn approval without a CLI write', async () => {
  const { manager, fake, agents, parent, parentId, caller } = await spawnSetup('always', 1);
  vi.useFakeTimers();
  try {
    expect(manager.send(parentId, 'Parent turn')).toBeNull();
    const reserve = () => {
      const accepted = manager.requestRoleSpawn(caller, 'reviewer', 'Review');
      if (!accepted.ok) throw new Error(accepted.error);
      return { id: accepted.id, card: lastState(parentId).pending[0] };
    };
    const expiring = reserve();
    parent.emit(result);
    expect(lastState(parentId).pending).toEqual([expiring.card]);
    vi.advanceTimersByTime(120_000);
    expect(agents.get(expiring.id)).toMatchObject({ state: 'cancelled', error: 'approval-expired', sessionId: null });
    expect(manager.approve(parentId, expiring.card.id, { decision: 'allow' })).toBeNull();
    const stopped = reserve();
    expect(await manager.interruptConfirmed(parentId)).toBeNull();
    expect(agents.get(stopped.id)).toMatchObject({ state: 'cancelled' });
    const exiting = manager.requestRoleSpawn({ parentId, generation: 1 }, 'reviewer', 'Review');
    if (!exiting.ok) throw new Error(exiting.error);
    parent.emit({ type: 'exit', code: 1, stderrTail: '' });
    expect(agents.get(exiting.id)).toMatchObject({ state: 'cancelled' });
    const ending = reserve();
    expect(manager.end(parentId)).toBeNull();
    expect(manager.approve(parentId, ending.card.id, { decision: 'allow' })).toBe('ended');
    expect(agents.get(ending.id)).toMatchObject({ state: 'cancelled' });
    expect(lastState(parentId).pending).toEqual([]);
    expect(strip(items(parentId)).filter(item => item.kind === 'approval')).toHaveLength(4);
    expect(parent.responses).toEqual([]);
    expect(fake.starts).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test('binds approval and deferred startup to the root generation and releases the slot', async () => {
  const { manager, fake, agents, parentId, caller } = await spawnSetup('never', 1, { ...childRole, permissionMode: 'bypass' });
  const mcp = { parentId, generation: 1 };
  const revoked = manager.requestRoleSpawn(mcp, 'reviewer', 'Review with bypass');
  if (!revoked.ok) throw new Error(revoked.error);
  expect(revoked.state).toBe('pending-approval');
  const staleCard = lastState(parentId).pending[0];
  expect(staleCard.spawn).toMatchObject({ agentId: revoked.id, bypass: true });
  manager.revokeRoleSpawns(parentId, mcp.generation);
  expect(manager.approve(parentId, staleCard.id, { decision: 'allow' })).toBeNull();
  expect(manager.requestRoleSpawn(mcp, 'reviewer', 'Revoked')).toEqual({ ok: false, error: 'ended' });
  expect(agents.get(revoked.id)).toMatchObject({ state: 'cancelled', sessionId: null });

  expect(manager.restart(parentId)).toBeNull();
  await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
  const approved = manager.requestRoleSpawn({ parentId, generation: 3 }, 'reviewer', 'Cancelled during startup');
  if (!approved.ok) throw new Error(approved.error);
  expect(manager.approve(parentId, lastState(parentId).pending[0].id, { decision: 'allow' })).toBeNull();
  expect(manager.restart(parentId)).toBeNull();
  await vi.waitFor(() => expect(fake.starts).toHaveLength(3));
  expect(agents.get(approved.id)).toMatchObject({ state: 'cancelled', sessionId: null });
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Pending at shutdown')).toMatchObject({ ok: true });
  await manager.closeAll();
  expect(agents.list().map(run => run.state)).toEqual(['cancelled', 'cancelled', 'cancelled']);
});

test('revoking an MCP lease preserves renderer approval and deferred startup on the same root', async () => {
  const { manager, fake, agents, parentId, caller } = await spawnSetup('always', 3);
  const mcp = { parentId, generation: 1 };
  const revoked = manager.requestRoleSpawn(mcp, 'reviewer', 'MCP task');
  const pending = manager.requestRoleSpawn(caller, 'reviewer', 'Renderer pending');
  const starting = manager.requestRoleSpawn(caller, 'reviewer', 'Renderer approved');
  if (!revoked.ok || !pending.ok || !starting.ok) throw new Error('Expected three reservations');
  const [mcpCard, pendingCard, startingCard] = lastState(parentId).pending;
  expect(manager.approve(parentId, startingCard.id, { decision: 'allow' })).toBeNull();

  manager.revokeRoleSpawns(parentId, mcp.generation);
  expect(manager.approve(parentId, mcpCard.id, { decision: 'allow' })).toBeNull();
  expect(agents.get(revoked.id)).toMatchObject({ state: 'cancelled', error: 'cancelled', sessionId: null });
  expect(lastState(parentId).pending).toEqual([pendingCard]);
  expect(manager.approve(parentId, pendingCard.id, { decision: 'allow' })).toBeNull();
  await vi.waitFor(() => expect([starting, pending].map(spawn => agents.get(spawn.id)?.state)).toEqual(['running', 'running']));
  expect(fake.starts.slice(1).map(({ session }) => session.sent)).toEqual([['Renderer approved'], ['Renderer pending']]);
});

test.each([0, 1])('expires approval at deadline plus %i ms before the timer fires', async lateBy => {
  vi.useFakeTimers();
  const { manager, fake, agents, caller, parentId } = await spawnSetup('always', 1);
  const accepted = manager.requestRoleSpawn(caller, 'reviewer', 'Review');
  if (!accepted.ok) throw new Error(accepted.error);
  const [card] = lastState(parentId).pending;
  clock = card.createdAt + SPAWN_APPROVAL_MS + lateBy - 1; // The injected clock advances on each read.

  expect(manager.approve(parentId, card.id, { decision: 'allow' })).toBeNull();
  expect(agents.get(accepted.id)).toMatchObject({ state: 'cancelled', error: 'approval-expired', sessionId: null });
  expect(lastState(parentId).pending).toEqual([]);
  expect(manager.approve(parentId, card.id, { decision: 'allow' })).toBeNull();
  expect(items(parentId).filter(item => item.kind === 'approval')).toEqual([
    expect.objectContaining({ approvalId: card.id, decision: 'cancelled' }),
  ]);
  await Promise.resolve();
  expect(fake.starts).toHaveLength(1);
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Slot free')).toMatchObject({ ok: true });
});

test.each([
  { action: 'end', phase: 'queued', reason: 'cancelled' },
  { action: 'end', phase: 'child publish', reason: 'cancelled' },
  { action: 'disable', phase: 'queued', reason: 'provider-disabled' },
  { action: 'disable', phase: 'child publish', reason: 'provider-disabled' },
])('$action after approval during $phase prevents the initial child write', async ({ action, phase, reason }) => {
  let onChildPublish: ((state: ControlledSession) => void) | undefined;
  const { manager, fake, agents, caller, parentId } = await spawnSetup('always', 1, childRole, {
    publish: state => { published.push(state); onChildPublish?.(state); },
  });
  const accepted = manager.requestRoleSpawn(caller, 'reviewer', 'Do not deliver');
  if (!accepted.ok) throw new Error(accepted.error);
  const [card] = lastState(parentId).pending;
  const cancel = vi.fn(() => {
    if (action === 'end') expect(manager.end(parentId)).toBeNull();
    else manager.setEnabledProviders({ claude: false, agy: true, codex: true });
  });
  if (phase === 'child publish') {
    onChildPublish = state => {
      if (state.agentId !== accepted.id) return;
      onChildPublish = undefined;
      cancel();
    };
  }
  expect(manager.approve(parentId, card.id, { decision: 'allow' })).toBeNull();
  if (phase === 'queued') cancel();

  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  expect(agents.get(accepted.id)).toMatchObject({ state: 'cancelled', error: reason });
  expect(fake.starts).toHaveLength(phase === 'queued' ? 1 : 2);
  if (phase === 'child publish') {
    expect(fake.last()).toMatchObject({ sent: [], closed: 1 });
    expect(repo.get(agents.get(accepted.id)!.sessionId!)?.endedAt).toEqual(expect.any(Number));
  }
  expect(manager.approve(parentId, card.id, { decision: 'allow' })).toBe(action === 'end' ? 'ended' : null);
});

test('unavailable worktree spawn leaves no reservation and consumes no capacity', async () => {
  const role: Role = { ...childRole, workingFolder: 'worktree' };
  const { manager, fake, agents, caller, parentId } = await spawnSetup('always', 1, role);
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Separate folder')).toEqual({ ok: false, error: 'worktree-unavailable' });
  expect(agents.list()).toEqual([]);
  expect(lastState(parentId).pending).toEqual([]);
  expect(fake.starts).toHaveLength(1);
  role.workingFolder = 'shared';
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Shared folder')).toMatchObject({ ok: true, state: 'pending-approval' });
});

test('threshold requires approval for a bypass role even with a cheap model and low effort', async () => {
  const role: Role = { ...childRole, model: 'sonnet', effort: 'low', permissionMode: 'bypass' };
  const { manager, fake, caller, parentId } = await spawnSetup('threshold', 1, role);
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Review')).toMatchObject({ ok: true, state: 'pending-approval' });
  expect(lastState(parentId).pending).toEqual([expect.objectContaining({ kind: 'spawn', spawn: expect.objectContaining({ reason: ['always'], bypass: true }) })]);
  await Promise.resolve();
  expect(fake.starts).toHaveLength(1);
});

test.each(['dormant', 'restart', 'exit'] as const)('renderer approval survives root process replacement after %s', async source => {
  const initial = await spawnSetup('always', 1);
  const { parentId, caller, agents } = initial;
  const fake = source === 'dormant' ? fakeAdapter() : initial.fake;
  let manager = initial.manager;
  if (source === 'dormant') {
    await manager.closeAll();
    manager = makeManagerWith({ claude: fake.adapter }, undefined, undefined, {
      roles: () => [{ ...childRole, inactiveReason: null }],
      spawnSettings: () => ({ spawnApprovalMode: 'always', concurrentAgentLimit: 1 }),
    });
    manager.load();
    expect(manager.list()).toContainEqual(expect.objectContaining({ id: parentId, live: false }));
  }
  const accepted = manager.requestRoleSpawn(caller, 'reviewer', 'Review after resume');
  if (!accepted.ok) throw new Error(accepted.error);
  const [card] = lastState(parentId).pending;

  if (source === 'exit') initial.parent.emit({ type: 'exit', code: 1, stderrTail: '' });
  if (source === 'restart') expect(manager.restart(parentId)).toBeNull();
  else expect(manager.send(parentId, 'Resume root')).toBeNull();
  await vi.waitFor(() => expect(fake.starts).toHaveLength(source === 'dormant' ? 1 : 2));
  expect(lastState(parentId).pending).toEqual([card]);
  expect(agents.get(accepted.id)).toMatchObject({ state: 'pending-approval', parentId, sessionId: null });
  expect(manager.approve(parentId, card.id, { decision: 'allow' })).toBeNull();
  await vi.waitFor(() => expect(agents.get(accepted.id)?.state).toBe('running'));
  expect(fake.last().sent).toEqual(['Review after resume']);
});

test('disabling the child provider cancels the card and prevents a late launch', async () => {
  const claude = fakeAdapter();
  const codex = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const role = { ...childRole, provider: 'codex' as const, permissionMode: 'ask' as const };
  const agents = createAgentRepo(db);
  let inactiveReason: 'unsupported-role-policy' | null = 'unsupported-role-policy';
  const manager = makeManagerWith({ claude: claude.adapter, codex: codex.adapter }, undefined, undefined, {
    agents, roles: () => [{ ...role, inactiveReason }],
    spawnSettings: () => ({ spawnApprovalMode: 'always', concurrentAgentLimit: 1 }),
  });
  const parentId = await created(manager);
  const caller = { parentId, source: 'renderer' as const };
  const reserve = () => manager.requestRoleSpawn(caller, 'reviewer', 'Review');
  expect(reserve()).toEqual({ ok: false, error: 'unsupported-role-policy' });
  expect(agents.list()).toEqual([]);
  inactiveReason = null;
  const accepted = reserve();
  if (!accepted.ok) throw new Error(accepted.error);
  const card = lastState(parentId).pending[0];
  manager.setEnabledProviders({ claude: true, agy: true, codex: false });
  expect(agents.get(accepted.id)).toMatchObject({ state: 'cancelled', error: 'provider-disabled' });
  expect(manager.approve(parentId, card.id, { decision: 'allow' })).toBeNull();
  expect(reserve()).toEqual({ ok: false, error: 'provider-disabled' });
  expect(agents.list()).toHaveLength(1);
  expect(codex.starts).toHaveLength(0);
  manager.setEnabledProviders({ claude: true, agy: true, codex: true });
  expect(reserve()).toMatchObject({ ok: true, state: 'pending-approval' });
});

test('a stale approval cannot revive a reservation already cancelled in storage', async () => {
  const { manager, agents, fake, caller, parentId } = await spawnSetup('always', 1);
  const accepted = manager.requestRoleSpawn(caller, 'reviewer', 'Review');
  if (!accepted.ok) throw new Error(accepted.error);
  const card = lastState(parentId).pending[0];
  agents.update(accepted.id, { state: 'cancelled', error: 'cancelled' });
  expect(manager.approve(parentId, card.id, { decision: 'allow' })).toBeNull();
  expect(agents.get(accepted.id)).toMatchObject({ state: 'cancelled', sessionId: null });
  expect(lastState(parentId).pending).toEqual([]);
  expect(items(parentId)).toContainEqual(expect.objectContaining({ kind: 'approval', decision: 'cancelled' }));
  await Promise.resolve();
  expect(fake.starts).toHaveLength(1);
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Slot free')).toMatchObject({ ok: true });
});

test('uses the reserved role snapshot and releases capacity on child process exit', async () => {
  const role = { ...childRole };
  const { manager, agents, fake, caller, parentId } = await spawnSetup('always', 1, role);
  const accepted = manager.requestRoleSpawn(caller, 'reviewer', 'First task');
  if (!accepted.ok) throw new Error(accepted.error);
  const card = lastState(parentId).pending[0];
  role.permissionMode = 'bypass';
  role.instructions = 'Updated after the reservation.';
  expect(manager.approve(parentId, card.id, { decision: 'allow' })).toBeNull();
  await vi.waitFor(() => expect(agents.get(accepted.id)?.state).toBe('running'));
  expect(fake.starts[1].opts).toMatchObject({ permissionMode: childRole.permissionMode, sessionInstructions: childRole.instructions });
  fake.last().init(agents.get(accepted.id)!.sessionId!);
  fake.last().emit({ type: 'exit', code: 1, stderrTail: '' });
  expect(agents.get(accepted.id)).toMatchObject({ state: 'failed', error: 'turn-failed' });
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Next task')).toMatchObject({ ok: true });
});

test('counts active and subsequent child turns and never allows a child to spawn', async () => {
  const { manager, agents, fake, caller } = await spawnSetup('never', 1);
  const accepted = manager.requestRoleSpawn(caller, 'reviewer', 'First task');
  if (!accepted.ok) throw new Error(accepted.error);
  await vi.waitFor(() => expect(agents.get(accepted.id)?.state).toBe('running'));
  const sessionId = agents.get(accepted.id)!.sessionId!;
  for (const source of [{ parentId: sessionId, source: 'renderer' as const }, { parentId: sessionId, generation: 1 }]) {
    expect(manager.requestRoleSpawn(source, 'reviewer', 'Nested')).toEqual({ ok: false, error: 'depth-limit' });
  }
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Busy')).toEqual({ ok: false, error: 'busy' });
  fake.last().emit(result);
  expect(manager.send(sessionId, 'Follow-up')).toBeNull();
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Still busy')).toEqual({ ok: false, error: 'busy' });
  fake.last().emit(result);
  manager.setEnabledProviders({ claude: false, agy: true, codex: true });
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Disabled')).toEqual({ ok: false, error: 'provider-disabled' });
  expect(agents.list()).toHaveLength(1);
  manager.setEnabledProviders({ claude: true, agy: true, codex: true });
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Slot free')).toMatchObject({ ok: true, state: 'starting' });
  expect(manager.send(sessionId, 'Second follow-up')).toBe('busy');
});

test('holds capacity while a child resumes and publishes init inside a follow-up send', async () => {
  const first = await spawnSetup('never', 1);
  const accepted = first.manager.requestRoleSpawn(first.caller, 'reviewer', 'First task');
  if (!accepted.ok) throw new Error(accepted.error);
  await vi.waitFor(() => expect(first.agents.get(accepted.id)?.state).toBe('running'));
  const childId = first.agents.get(accepted.id)!.sessionId!;
  first.fake.last().init(childId);
  first.fake.last().emit(result);
  await first.manager.closeAll();

  const resumed = fakeAdapter();
  const start = resumed.adapter.start;
  resumed.adapter.start = (opts, emit) => {
    const proc = start(opts, emit) as FakeSession;
    proc.init(opts.sessionId!);
    return proc;
  };
  const reentrant = vi.fn();
  const manager = makeManagerWith({ claude: resumed.adapter }, undefined, undefined, {
    roles: () => [{ ...childRole, inactiveReason: null }],
    spawnSettings: () => ({ spawnApprovalMode: 'never', concurrentAgentLimit: 1 }),
    publish: state => {
      if (state.id === childId && state.live && state.status === 'idle' && !reentrant.mock.calls.length) {
        reentrant(manager.requestRoleSpawn(first.caller, 'reviewer', 'Parallel task'));
      }
    },
  });
  manager.load();
  expect(manager.send(childId, 'Follow-up')).toBeNull();
  expect(reentrant).toHaveBeenCalledExactlyOnceWith({ ok: false, error: 'busy' });
  expect(resumed.last().sent).toEqual(['Follow-up']);
});

test('holds capacity when a child restart closes its old process', async () => {
  const { manager, agents, fake, caller } = await spawnSetup('never', 1);
  const accepted = manager.requestRoleSpawn(caller, 'reviewer', 'First task');
  if (!accepted.ok) throw new Error(accepted.error);
  await vi.waitFor(() => expect(agents.get(accepted.id)?.state).toBe('running'));
  const child = fake.last();
  const childId = agents.get(accepted.id)!.sessionId!;
  child.init(childId);
  const parallel = vi.fn();
  const close = child.close.bind(child);
  vi.spyOn(child, 'close').mockImplementationOnce(() => {
    parallel(manager.requestRoleSpawn(caller, 'reviewer', 'Parallel task'));
    return close();
  });

  expect(manager.restart(childId)).toBeNull();
  expect(parallel).toHaveBeenCalledExactlyOnceWith({ ok: false, error: 'busy' });
  expect(agents.list()).toHaveLength(1);
});

test.each(['close', 'queued setting'] as const)('a prompt queued behind NeedsRestartError holds capacity during %s', async phase => {
  const fake = fakeAdapter({ provider: 'agy', capabilities: { ...CLAUDE_CAPS, liveEffort: true } });
  const role: Role = { ...childRole, provider: 'agy' };
  const agents = createAgentRepo(db);
  let onPublish: ((state: ControlledSession) => void) | undefined;
  const manager = makeManagerWith({ claude: fakeAdapter().adapter, agy: fake.adapter }, undefined, undefined, {
    agents, roles: () => [{ ...role, inactiveReason: null }],
    spawnSettings: () => ({ spawnApprovalMode: 'never', concurrentAgentLimit: 1 }),
    publish: state => { published.push(state); onPublish?.(state); },
  });
  const caller = { parentId: await created(manager), source: 'renderer' as const };
  const accepted = manager.requestRoleSpawn(caller, 'reviewer', 'First task');
  if (!accepted.ok) throw new Error(accepted.error);
  await vi.waitFor(() => expect(agents.get(accepted.id)?.state).toBe('running'));
  const child = fake.last();
  const childId = agents.get(accepted.id)!.sessionId!;
  child.init(childId);
  child.emit(result);
  let needsRestart!: (error: Error) => void;
  child.setModel = () => new Promise((_resolve, reject) => { needsRestart = reject; });
  const setting = manager.setConfirmed(childId, { model: 'next' });
  const effort = phase === 'queued setting' ? manager.setConfirmed(childId, { effort: 'high' }) : null;
  expect(manager.send(childId, 'Queued follow-up')).toBeNull();
  expect(child.sent).toEqual(['First task']);
  const parallel = vi.fn(() => manager.requestRoleSpawn(caller, 'reviewer', 'Parallel task'));
  if (phase === 'close') {
    const close = child.close.bind(child);
    vi.spyOn(child, 'close').mockImplementationOnce(() => {
      parallel();
      return close();
    });
  } else {
    onPublish = state => {
      if (state.id !== childId || state.live || state.effort !== 'high') return;
      onPublish = undefined;
      parallel();
    };
  }

  needsRestart(new NeedsRestartError());
  expect(await setting).toBeNull();
  expect(await effort).toBeNull();
  expect(parallel).toHaveBeenCalledOnce();
  expect(parallel).toHaveReturnedWith({ ok: false, error: 'busy' });
  await vi.waitFor(() => expect(fake.last().sent).toEqual(['Queued follow-up']));
  expect(agents.list()).toHaveLength(1);
});

test('retires every pending card before Stop publishes any cancellation', async () => {
  const fake = fakeAdapter();
  const agents = createAgentRepo(db);
  let lateApproval: (() => void) | undefined;
  const manager = makeManagerWith({ claude: fake.adapter }, undefined, undefined, {
    agents, roles: () => [{ ...childRole, inactiveReason: null }],
    spawnSettings: () => ({ spawnApprovalMode: 'always', concurrentAgentLimit: 2 }),
    agentRunChanged: run => {
      if (run.state === 'cancelled' && lateApproval) {
        const approve = lateApproval;
        lateApproval = undefined;
        approve();
      }
    },
  });
  const parentId = await created(manager);
  const caller = { parentId, source: 'renderer' as const };
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'First task').ok).toBe(true);
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Second task').ok).toBe(true);
  const [first, second] = lastState(parentId).pending;
  lateApproval = () => expect(manager.approve(parentId, second.id, { decision: 'allow' })).toBeNull();

  expect(await manager.interruptConfirmed(parentId)).toBeNull();
  expect(items(parentId).filter(item => item.kind === 'approval')).toEqual([
    expect.objectContaining({ approvalId: first.id, decision: 'cancelled' }),
    expect.objectContaining({ approvalId: second.id, decision: 'cancelled' }),
  ]);
  expect(agents.list().map(run => run.state)).toEqual(['cancelled', 'cancelled']);
  expect(fake.starts).toHaveLength(1);
});

test('refuses a lease revoked during role resolution without reserving a slot', async () => {
  const fake = fakeAdapter();
  const agents = createAgentRepo(db);
  let revoke: (() => void) | undefined;
  const manager = makeManagerWith({ claude: fake.adapter }, undefined, undefined, {
    agents, roles: () => {
      revoke?.();
      return [{ ...childRole, inactiveReason: null }];
    },
  });
  const parentId = await created(manager);
  fake.last().init(parentId);
  const caller = { parentId, generation: 1 };
  revoke = () => manager.revokeRoleSpawns(parentId, caller.generation);

  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Stale task')).toEqual({ ok: false, error: 'ended' });
  expect(agents.list()).toEqual([]);
  expect(fake.starts).toHaveLength(1);
});

test('closes a child when the lease is revoked during its initial write', async () => {
  const { manager, agents, fake, parentId, caller } = await spawnSetup('never', 1);
  const start = fake.adapter.start.bind(fake.adapter);
  vi.spyOn(fake.adapter, 'start').mockImplementationOnce((options, emit) => {
    const child = start(options, emit);
    vi.spyOn(child, 'send').mockImplementationOnce(() => {
      manager.revokeRoleSpawns(parentId, 1);
      return true;
    });
    return child;
  });
  const accepted = manager.requestRoleSpawn({ parentId, generation: 1 }, 'reviewer', 'First task');
  if (!accepted.ok) throw new Error(accepted.error);

  await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
  expect(fake.last().closed).toBe(1);
  expect(agents.get(accepted.id)).toMatchObject({ state: 'cancelled', error: 'cancelled' });
  expect(manager.requestRoleSpawn(caller, 'reviewer', 'Replacement task')).toMatchObject({ ok: true, state: 'starting' });
});

function seedChild(parentId: string, id: string, role = childRole) {
  const agents = createAgentRepo(db);
  agents.insert({ id, parentId, workspaceId: repo.get(parentId)!.workspaceId!, role,
    task: 'Original child task', state: 'starting', now: ++clock });
  return agents;
}

function fixtureGit(folder: string, ...args: string[]) {
  execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'core.autocrlf=false', ...args], {
    cwd: folder, timeout: 5000, maxBuffer: 256 * 1024, windowsHide: true,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'no-config'), GIT_TERMINAL_PROMPT: '0' },
  });
  if (args[0] === 'init') fixtureGit(folder, 'config', 'core.autocrlf', 'false');
}

const separateRole: Role = { ...childRole, workingFolder: 'worktree' };
const worktreeOptions = () => ({ dataDir: join(dir, 'data') });

async function launchWorktree(subfolder = false, trackedBase = 'original\n', options: Partial<SessionManagerOptions> = {}) {
  const original = cwd;
  fixtureGit(original, 'init', '--initial-branch=main');
  if (subfolder) {
    cwd = join(original, 'src');
    mkdirSync(cwd);
  }
  writeFileSync(join(cwd, 'edited.txt'), trackedBase);
  writeFileSync(join(cwd, 'other.txt'), 'original\n');
  writeFileSync(join(original, '.gitignore'), '*.ignored\n');
  fixtureGit(original, 'add', '.');
  fixtureGit(original, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Base');
  const setup = await spawnSetup('never', 5, separateRole, { ...worktreeOptions(), ...options });
  const accepted = await setup.manager.requestRoleSpawnChecked(setup.caller, 'reviewer', 'Edit files');
  if (!accepted.ok) throw new Error(accepted.error);
  await vi.waitFor(() => expect(setup.fake.starts).toHaveLength(2), { timeout: 4000 });
  const childId = setup.agents.get(accepted.id)!.sessionId!;
  const childFolder = setup.fake.starts[1].opts.cwd;
  setup.fake.last().init(childId);
  return { ...setup, id: accepted.id, childId, childFolder };
}

test('isolated child edits leave the parent unchanged and share its workspace id', async () => {
  const { manager, fake, parentId, id, childId, childFolder } = await launchWorktree(true);
  expect(childFolder).not.toBe(cwd);
  expect(basename(childFolder)).toBe('src');
  expect(repo.get(childId)?.workspaceId).toBe(repo.get(parentId)?.workspaceId);
  writeFileSync(join(childFolder, 'edited.txt'), 'child edit\n');
  writeFileSync(join(childFolder, 'new.txt'), 'shell edit\n');
  writeFileSync(join(childFolder, 'hidden.ignored'), 'ignored\n');
  fake.last().emit({ type: 'tool.call', toolUseId: 'edit', name: 'Edit', input: { file_path: join(childFolder, 'edited.txt') } });
  fake.last().emit({ type: 'tool.result', toolUseId: 'edit', ok: true, text: '' });
  fake.last().emit({ type: 'tool.call', toolUseId: 'failed', name: 'Write', input: { file_path: 'new.txt' } });
  fake.last().emit({ type: 'tool.result', toolUseId: 'failed', ok: false, text: '' });
  fake.last().emit(result);
  expect(readFileSync(join(cwd, 'edited.txt'), 'utf8')).toBe('original\n');
  expect(existsSync(join(cwd, 'new.txt'))).toBe(false);
  expect(await manager.previewAgentWorktree(id)).toMatchObject({ ok: true, preview: {
    truncated: false, files: [{ path: 'src/edited.txt' }, { path: 'src/new.txt' }], unassigned: ['src/new.txt'],
  } });
});

test.each(['non-git', 'unborn', 'bare with a commit'])('invalid workspaces reject a separate role before provider launch (%s)', async kind => {
  if (kind === 'unborn') fixtureGit(cwd, 'init', '--initial-branch=main');
  if (kind === 'bare with a commit') {
    const seed = join(dir, 'seed');
    mkdirSync(seed);
    fixtureGit(seed, 'init', '--initial-branch=main');
    fixtureGit(seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Base');
    cpSync(join(seed, '.git'), cwd, { recursive: true });
    fixtureGit(cwd, 'config', 'core.bare', 'true');
  }
  const { manager, agents, fake, parentId } = await spawnSetup('never', 5, separateRole, worktreeOptions());
  const id = 'invalid-repo';
  seedChild(parentId, id, separateRole);
  const before = fake.starts.length;
  expect(await manager.requestRoleSpawnChecked({ parentId, source: 'renderer' }, 'reviewer', 'Edit')).toEqual({ ok: false, error: 'worktree-unavailable' });
  const rejected = await manager.startRoleChild(id, new AbortController().signal);
  expect(rejected).toEqual({ ok: false, error: 'worktree-unavailable' });
  expect(agents.get(id)?.error).toBe('worktree-unavailable');
  expect(fake.starts).toHaveLength(before);
});

async function reviewRevision(manager: SessionManager, id: string) {
  const reply = await manager.previewAgentWorktree(id);
  if (!reply.ok) throw new Error(reply.error);
  return reply.preview.revision;
}

test('rejects stale previews and preserves both folders on conflict', async () => {
  const { manager, fake, id, childFolder } = await launchWorktree();
  writeFileSync(join(childFolder, 'edited.txt'), 'first\n');
  writeFileSync(join(childFolder, 'other.txt'), 'clean change\n');
  fake.last().emit(result);
  const stale = await reviewRevision(manager, id);
  writeFileSync(join(childFolder, 'edited.txt'), 'second\n');
  expect(await manager.resolveAgentWorktree(id, stale, 'merge')).toEqual({ ok: false, error: 'worktree-stale' });
  const revision = await reviewRevision(manager, id);
  writeFileSync(join(cwd, 'edited.txt'), 'conflict\n');
  expect(await manager.resolveAgentWorktree(id, revision, 'merge')).toEqual({ ok: false, error: 'worktree-conflict', conflictPaths: ['edited.txt'] });
  expect(readFileSync(join(cwd, 'other.txt'), 'utf8')).toBe('original\n');
  expect(readFileSync(join(cwd, 'edited.txt'), 'utf8')).toBe('conflict\n');
  expect(readFileSync(join(childFolder, 'edited.txt'), 'utf8')).toBe('second\n');
});

test('retries cleanup without reapplying a merged patch', async () => {
  const block = 'a\nb\nc\noriginal\nd\ne\nf\n';
  const baseText = `lead\n${block}${'padding\n'.repeat(8)}${block}trail\n`;
  const { manager, agents, fake, id, childId, childFolder } = await launchWorktree(false, baseText);
  const text = baseText.replace('original', 'edited');
  writeFileSync(join(childFolder, 'edited.txt'), text);
  fake.last().emit(result);
  const revision = await reviewRevision(manager, id);
  const update = agents.setWorktreeDisposition.bind(agents);
  vi.spyOn(agents, 'setWorktreeDisposition').mockImplementation((agentId, disposition) => {
    if (disposition?.state === 'merged') throw new Error('Interrupted after apply');
    update(agentId, disposition);
  });
  expect(await manager.resolveAgentWorktree(id, revision, 'merge')).toEqual({ ok: false, error: 'worktree-cleanup-failed' });
  expect(readFileSync(join(cwd, 'edited.txt'), 'utf8')).toBe(text);
  expect(existsSync(childFolder)).toBe(true);
  await manager.closeAll();
  const restored = makeManagerWith({ claude: fake.adapter }, undefined, undefined, worktreeOptions());
  restored.load();
  expect(await restored.resolveAgentWorktree(id, revision, 'merge')).toEqual({ ok: true });
  expect(readFileSync(join(cwd, 'edited.txt'), 'utf8')).toBe(text);
  expect(existsSync(childFolder)).toBe(false);
  expect(restored.reopen(repo.get(childId)!.workspaceId!, childId)).toMatchObject({ ok: false, error: 'unsupported' });
  expect(restored.history(repo.get(childId)!.workspaceId!, '')).toContainEqual(expect.objectContaining({
    sessionId: childId, canResume: false, resumeUnavailableReason: 'worktree-resolved',
  }));
}, 15000);

test('preserves both folders when an original change already matches the reverse patch elsewhere', async () => {
  const block = 'a\nb\nc\noriginal\nd\ne\nf\n';
  const gap = 'padding\n'.repeat(8);
  const baseText = `lead\n${block}${gap}${block}trail\n`;
  const { manager, agents, fake, id, childFolder } = await launchWorktree(false, baseText);
  const childText = baseText.replace('original', 'edited');
  const parentText = `lead\n${block}${gap}${block.replace('original', 'edited')}trail\n`;
  writeFileSync(join(childFolder, 'edited.txt'), childText);
  writeFileSync(join(cwd, 'edited.txt'), parentText);
  fake.last().emit(result);
  const revision = await reviewRevision(manager, id);
  expect(await manager.resolveAgentWorktree(id, revision, 'merge')).toEqual({ ok: false, error: 'worktree-conflict', conflictPaths: ['edited.txt'] });
  expect(agents.get(id)?.worktreeDisposition).toBeNull();
  expect(readFileSync(join(childFolder, 'edited.txt'), 'utf8')).toBe(childText);
  expect(readFileSync(join(cwd, 'edited.txt'), 'utf8')).toBe(parentText);
});

test('an unresolved worktree survives End and shutdown until an explicit discard', async () => {
  const { manager, fake, id, childFolder, childId } = await launchWorktree();
  writeFileSync(join(childFolder, 'edited.txt'), 'Keep until discard\n');
  expect(manager.end(childId)).toBeNull();
  await manager.closeAll();
  expect(readFileSync(join(childFolder, 'edited.txt'), 'utf8')).toBe('Keep until discard\n');
  const restored = makeManagerWith({ claude: fake.adapter }, undefined, undefined, worktreeOptions());
  restored.load();
  const revision = await reviewRevision(restored, id);
  expect(await restored.resolveAgentWorktree(id, revision, 'discard')).toEqual({ ok: true });
  expect(existsSync(childFolder)).toBe(false);
  expect(readFileSync(join(cwd, 'edited.txt'), 'utf8')).toBe('original\n');
});

test('a persisted merge disposition retries cleanup after restart without reading a new patch', async () => {
  const { manager, agents, fake, id, childId, childFolder } = await launchWorktree();
  writeFileSync(join(childFolder, 'merged.txt'), 'Merged\n');
  fake.last().emit(result);
  const revision = await reviewRevision(manager, id);
  const update = agents.setWorktreeDisposition.bind(agents);
  vi.spyOn(agents, 'setWorktreeDisposition').mockImplementation((agentId, disposition) => {
    update(agentId, disposition);
    if (disposition?.state === 'merged') throw new Error('Interrupted before cleanup');
  });
  expect(await manager.resolveAgentWorktree(id, revision, 'merge')).toEqual({ ok: false, error: 'worktree-cleanup-failed' });
  expect(existsSync(childFolder)).toBe(true);
  expect(agents.get(id)?.worktreeDisposition).toEqual({ state: 'merged', revision });
  await manager.closeAll();
  const restored = makeManagerWith({ claude: fake.adapter }, undefined, undefined, worktreeOptions());
  restored.load();
  expect(restored.list().some(session => session.id === childId)).toBe(false);
  // A subsequent edit of the parent's result must neither be overwritten nor prevent cleanup.
  writeFileSync(join(cwd, 'merged.txt'), 'Parent follow-up\n');
  rmSync(childFolder, { recursive: true });
  expect(await restored.resolveAgentWorktree(id, undefined, 'merge')).toEqual({ ok: true });
  expect(await restored.resolveAgentWorktree(id, revision, 'merge')).toEqual({ ok: true });
  expect(existsSync(childFolder)).toBe(false);
  expect(readFileSync(join(cwd, 'merged.txt'), 'utf8')).toBe('Parent follow-up\n');
});

test('attributes unambiguous reader and cwd-relative tool edits across a child hand-off', async () => {
  let snapshot: ExternalSessionSnapshot | null = null;
  const { manager, fake, agents, id, childId, childFolder } = await launchWorktree(true, 'base\n', {
    externalLookup: () => snapshot,
  });
  mkdirSync(join(childFolder, 'src'));
  writeFileSync(join(childFolder, 'config.json'), 'shell edit\n');
  writeFileSync(join(childFolder, 'src', 'config.json'), 'tool edit\n');
  fake.last().emit({ type: 'tool.call', toolUseId: 'edit', name: 'Edit', input: { file_path: 'src/config.json' } });
  fake.last().emit({ type: 'tool.result', toolUseId: 'edit', ok: true, text: '' });
  writeFileSync(join(childFolder, 'edited.txt'), 'shell edit\n');
  fake.last().emit({ type: 'tool.call', toolUseId: 'outside', name: 'Edit', input: { file_path: '../../edited.txt' } });
  fake.last().emit({ type: 'tool.result', toolUseId: 'outside', ok: true, text: '' });
  fake.last().emit(result);
  const current = repo.get(childId)!;
  const replacement = '87654321-1234-4321-8123-123456789abc';
  repo.update(childId, { endedAt: ++clock });
  repo.insert({ ...current, id: replacement, nativeId: replacement, handoffSourceSessionId: childId });
  agents.update(id, { sessionId: replacement });
  writeFileSync(join(childFolder, 'other.txt'), 'reader edit\n');
  writeFileSync(join(childFolder, 'shell.txt'), 'shell edit\n');
  writeFileSync(join(childFolder, 'src', 'shell.txt'), 'another shell edit\n');
  snapshot = { targetId: `claude:${replacement}`, provider: 'claude', nativeId: replacement, cwd: childFolder,
    title: 'Child', mtime: 1, firstUserText: null, liveness: 'stopped', lines: [],
    diffs: [join(childFolder, 'other.txt'), 'src/shell.txt'].map(path => ({ path, added: 1, removed: 1, unified: '' })) };
  expect(await manager.previewAgentWorktree(id)).toMatchObject({ ok: true, preview: {
    unassigned: ['src/config.json', 'src/edited.txt', 'src/shell.txt', 'src/src/shell.txt'],
  } });
});

test.each(['clean exit', 'new start'])('a %s clears an earlier worktree close failure', async recovery => {
  const { manager, fake, id, childId } = await launchWorktree();
  const first = fake.last();
  first.emit(result);
  vi.spyOn(first, 'close').mockRejectedValueOnce(new Error('Could not close'));
  const revision = await reviewRevision(manager, id);
  expect(await manager.resolveAgentWorktree(id, revision, 'merge')).toEqual({ ok: false, error: 'worktree-unavailable' });
  if (recovery === 'clean exit') first.emit({ type: 'exit', code: 0, stderrTail: '' });
  else {
    expect(manager.restart(childId)).toBeNull();
    await vi.waitFor(() => expect(fake.starts).toHaveLength(3));
    fake.last().init(childId);
  }
  expect(await manager.resolveAgentWorktree(id, revision, 'merge')).toEqual({ ok: true });
});

test.each(['apply failure', 'interrupted apply'])('classifies partial changes after %s and preserves both folders', async failure => {
  const { manager, agents, fake, id, childFolder } = await launchWorktree();
  writeFileSync(join(childFolder, 'edited.txt'), 'first change\n');
  writeFileSync(join(childFolder, 'other.txt'), 'second change\n');
  fake.last().emit(result);
  const revision = await reviewRevision(manager, id);
  if (failure === 'interrupted apply') {
    agents.setWorktreeDisposition(id, { state: 'applying', revision });
    writeFileSync(join(cwd, 'edited.txt'), 'first change\n');
  } else {
    const persist = agents.setWorktreeDisposition.bind(agents);
    vi.spyOn(agents, 'setWorktreeDisposition').mockImplementation((agentId, disposition) => {
      persist(agentId, disposition);
      if (disposition?.state === 'applying') writeFileSync(join(cwd, 'edited.txt'), 'first change\n');
    });
  }
  expect(await manager.resolveAgentWorktree(id, revision, 'merge')).toEqual({ ok: false, error: 'worktree-partial',
    conflictPaths: ['edited.txt', 'other.txt'] });
  expect(agents.get(id)?.worktreeDisposition).toMatchObject({ state: 'partial', revision });
  expect(existsSync(childFolder)).toBe(true);
  expect(readFileSync(join(cwd, 'other.txt'), 'utf8')).toBe('original\n');
});

test('an interrupted apply with a clean forward check clears the journal and requires a new review', async () => {
  const { manager, agents, fake, id, childFolder } = await launchWorktree();
  writeFileSync(join(childFolder, 'edited.txt'), 'child edit\n');
  fake.last().emit(result);
  const revision = await reviewRevision(manager, id);
  agents.setWorktreeDisposition(id, { state: 'applying', revision });
  expect(await manager.resolveAgentWorktree(id, revision, 'merge')).toEqual({ ok: false, error: 'worktree-stale' });
  expect(agents.get(id)?.worktreeDisposition).toBeNull();
  expect(await manager.resolveAgentWorktree(id, revision, 'merge')).toEqual({ ok: false, error: 'worktree-stale' });
  expect(await reviewRevision(manager, id)).toBe(revision);
  expect(await manager.resolveAgentWorktree(id, revision, 'merge')).toEqual({ ok: true });
});

test('startup cleans interrupted allocations and stale review scratch directories', async () => {
  fixtureGit(cwd, 'init');
  fixtureGit(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Base');
  const { manager, parentId, fake } = await spawnSetup('never', 5, separateRole, worktreeOptions());
  const id = 'interrupted-allocation';
  const agents = seedChild(parentId, id, separateRole);
  const service = createAgentWorktrees(worktreeOptions().dataDir);
  const tree = await service.allocate(cwd, metadata => agents.setWorktree(id, metadata));
  const scratch = join(worktreeOptions().dataDir, 'worktrees', 'review-stale');
  mkdirSync(scratch);
  expect(agents.get(id)?.worktreeDisposition).toEqual({ state: 'allocating' });
  await manager.closeAll();
  const restored = makeManagerWith({ claude: fake.adapter }, undefined, undefined, worktreeOptions());
  restored.load();
  await restored.closeAll();
  expect(agents.get(id)?.worktree).toBeNull();
  expect(existsSync(tree.path)).toBe(false);
  expect(existsSync(scratch)).toBe(false);
});

test('a provider start failure automatically removes the unused worktree', async () => {
  fixtureGit(cwd, 'init');
  fixtureGit(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Base');
  const { manager, agents, fake, caller } = await spawnSetup('never', 5, separateRole, worktreeOptions());
  let folder!: string;
  vi.spyOn(fake.adapter, 'start').mockImplementationOnce(opts => { folder = opts.cwd; throw new Error('provider spawn failed'); });
  const spawned = await manager.requestRoleSpawnChecked(caller, 'reviewer', 'Edit files');
  if (!spawned.ok) throw new Error(spawned.error);
  await vi.waitFor(() => expect(agents.get(spawned.id)).toMatchObject({ state: 'failed', worktree: null }), { timeout: 5000 });
  expect(folder).toBeTruthy();
  expect(existsSync(folder)).toBe(false);
});

test('a second resolve waits for the same original checkout and checks against the first merge', async () => {
  const { manager, fake, agents, caller, id, childFolder } = await launchWorktree();
  const first = fake.last();
  writeFileSync(join(childFolder, 'edited.txt'), 'first change\n');
  first.emit(result);
  const second = await manager.requestRoleSpawnChecked(caller, 'reviewer', 'Second edit');
  if (!second.ok) throw new Error(second.error);
  await vi.waitFor(() => expect(fake.starts).toHaveLength(3), { timeout: 4000 });
  const next = fake.last();
  next.init(agents.get(second.id)!.sessionId!);
  writeFileSync(join(fake.starts[2].opts.cwd, 'edited.txt'), 'second change\n');
  next.emit(result);
  const [a, b] = await Promise.all([reviewRevision(manager, id), reviewRevision(manager, second.id)]);
  const release = holdClose(first);
  const merged = manager.resolveAgentWorktree(id, a, 'merge');
  const conflicting = manager.resolveAgentWorktree(second.id, b, 'merge');
  try {
    await vi.waitFor(() => expect(first.closed).toBe(1));
    expect(next.closed).toBe(0);
  } finally { release(); }
  expect(await merged).toEqual({ ok: true });
  expect(await conflicting).toEqual({ ok: false, error: 'worktree-conflict', conflictPaths: ['edited.txt'] });
  expect(readFileSync(join(cwd, 'edited.txt'), 'utf8')).toBe('first change\n');
}, 20_000);

test('allows explicit discard without a revision only when preview fails', async () => {
  const { manager, fake, id, childFolder } = await launchWorktree();
  fake.last().emit(result);
  expect(await manager.resolveAgentWorktree(id, undefined, 'discard')).toEqual({ ok: false, error: 'worktree-stale' });
  rmSync(join(childFolder, '.git'));
  expect(await manager.previewAgentWorktree(id)).toEqual({ ok: false, error: 'worktree-unavailable' });
  expect(await manager.resolveAgentWorktree(id, undefined, 'discard')).toEqual({ ok: true });
  expect(existsSync(childFolder)).toBe(false);
});

test('new sends are frozen during resolve and final validation waits for the child to close', async () => {
  const { manager, fake, id, childId, childFolder } = await launchWorktree();
  writeFileSync(join(childFolder, 'edited.txt'), 'first\n');
  fake.last().emit(result);
  const revision = await reviewRevision(manager, id);
  const release = holdClose(fake.last());
  const resolving = manager.resolveAgentWorktree(id, revision, 'merge');
  try {
    await vi.waitFor(() => expect(fake.last().closed).toBe(1));
    expect(manager.send(childId, 'Late prompt')).toBe('busy');
    expect(manager.restart(childId)).toBe('busy');
    expect(manager.set(childId, { effort: 'high' })).toBe('busy');
    expect(manager.handoff(childId, 'claude')).toBe('busy');
    expect(await manager.resolveAgentWorktree(id, revision, 'discard')).toEqual({ ok: false, error: 'busy' });
    writeFileSync(join(childFolder, 'edited.txt'), 'changed while closing\n');
  } finally {
    release();
  }
  expect(await resolving).toEqual({ ok: false, error: 'worktree-stale' });
  expect(readFileSync(join(cwd, 'edited.txt'), 'utf8')).toBe('original\n');
});

test('truncated preview blocks merge', async () => {
  const { manager, fake, id, childFolder } = await launchWorktree();
  writeFileSync(join(childFolder, 'large.txt'), 'oversized line\n'.repeat(200_000));
  fake.last().emit(result);
  const reply = await manager.previewAgentWorktree(id);
  expect(reply).toMatchObject({ ok: true, preview: { truncated: true } });
  if (!reply.ok) throw new Error(reply.error);
  expect(await manager.resolveAgentWorktree(id, reply.preview.revision, 'merge')).toEqual({ ok: false, error: 'worktree-unavailable' });
  expect(existsSync(join(cwd, 'large.txt'))).toBe(false);
  expect(existsSync(childFolder)).toBe(true);
});

test("child starts inside its parent's workspace without a second workspace row", async () => {
  const fake = fakeAdapter();
  const m = makeManager(fake.adapter);
  const parentId = await created(m);
  const agents = seedChild(parentId, 'agent');
  const start = fake.adapter.start;
  fake.adapter.start = (opts, emit) => {
    const proc = start(opts, emit) as FakeSession;
    const send = proc.send.bind(proc);
    proc.send = text => {
      expect(lastState(opts.sessionId!)).toMatchObject({ parentId, agentId: 'agent' });
      return send(text);
    };
    return proc;
  };
  const child = await m.startRoleChild('agent', new AbortController().signal);
  expect(child).toMatchObject({ ok: true });
  if (!child.ok) return;
  const workspaceId = repo.get(parentId)!.workspaceId;
  expect(repo.get(child.sessionId)).toMatchObject({ parentId, workspaceId, cwd });
  expect(db.raw().prepare('SELECT id FROM workspaces').all()).toEqual([{ id: workspaceId }]);
  expect(fake.starts[1].opts).toMatchObject({ cwd, permissionMode: 'plan', sessionInstructions: childRole.instructions });
  expect(items(child.sessionId).filter(item => item.kind === 'user').map(item => item.text)).toEqual(['Original child task']);
  expect(await m.setConfirmed(child.sessionId, { permissionMode: 'bypass' })).toMatchObject({ error: 'unsupported' });
  fake.last().emit({ type: 'assistant', text: `${'x'.repeat(3999)}😀` });
  fake.last().emit(result);
  expect(agents.getOwned(parentId, 'agent')).toMatchObject({ state: 'completed', result: 'x'.repeat(3999) });
  expect(m.send(child.sessionId, 'Follow-up')).toBeNull();
  expect(agents.getOwned(parentId, 'agent')).toMatchObject({ state: 'running', result: null });
  seedChild(parentId, 'restricted', { ...childRole, allowedTools: ['Read'] });
  expect(await m.startRoleChild('restricted', new AbortController().signal)).toEqual({ ok: false, error: 'unsupported' });
  expect(agents.getOwned(parentId, 'restricted')).toMatchObject({ state: 'failed', error: 'unsupported-role-policy' });
  expect(fake.starts).toHaveLength(2);
});

test.each(['refused', 'threw'] as const)('ends a child whose initial write %s', async failure => {
  const fake = fakeAdapter();
  const manager = makeManager(fake.adapter);
  const parentId = await created(manager);
  const agents = seedChild(parentId, 'child');
  const start = fake.adapter.start;
  fake.adapter.start = (opts, emit) => {
    const proc = start(opts, emit) as FakeSession;
    proc.send = () => {
      if (failure === 'threw') throw new Error('write failed');
      return false;
    };
    return proc;
  };

  expect(await manager.startRoleChild('child', new AbortController().signal)).toEqual({ ok: false, error: 'spawn-failed' });
  const run = agents.get('child')!;
  const id = run.sessionId!;
  expect(run).toMatchObject({ state: 'failed', error: 'spawn-failed' });
  expect(repo.get(id)?.endedAt).toEqual(expect.any(Number));
  expect(lastState(id)).toMatchObject({ status: 'ended', live: false });
  expect(manager.send(id, 'retry')).toBe('ended');
  expect(manager.restart(id)).toBe('ended');
  expect(fake.last().closed).toBe(1);
  expect(items(id)).toEqual([expect.objectContaining({ kind: 'notice', code: 'spawnFailed' })]);
});

test('keeps startup pending through sync init and records a task that completes and exits inside the first write', async () => {
  const fake = fakeAdapter();
  const manager = makeManager(fake.adapter);
  const parentId = await created(manager);
  const agents = seedChild(parentId, 'child');
  let secondStart: ReturnType<SessionManager['startRoleChild']> | undefined;
  const start = fake.adapter.start;
  fake.adapter.start = (opts, emit) => {
    const proc = start(opts, emit) as FakeSession;
    proc.init(opts.sessionId!);
    proc.send = () => {
      expect(lastState(opts.sessionId!).status).toBe('starting');
      expect(agents.get('child')?.state).toBe('starting');
      expect(manager.send(opts.sessionId!, 'early follow-up')).toBe('busy');
      expect(manager.restart(opts.sessionId!)).toBe('busy');
      secondStart = manager.startRoleChild('child', new AbortController().signal);
      proc.emit({ type: 'assistant', text: 'Done.' });
      proc.emit(result);
      proc.emit({ type: 'exit', code: 0, stderrTail: '' });
      return true;
    };
    return proc;
  };

  const child = await manager.startRoleChild('child', new AbortController().signal);
  if (!child.ok) throw new Error(child.error);
  expect(await secondStart).toEqual({ ok: false, error: 'busy' });
  expect(agents.get('child')).toMatchObject({ state: 'completed', result: 'Done.', error: null });
  expect(lastState(child.sessionId)).toMatchObject({ live: false, title: 'Original child task', endedAt: null });
  expect(items(child.sessionId).map(item => item.kind)).toEqual(['user', 'assistant', 'turn', 'notice']);
});

test.each(['abort', 'parent provider', 'child provider'] as const)('settles an unprompted child when publication triggers %s', async cause => {
  const root = fakeAdapter();
  const child = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const controller = new AbortController();
  const enabled = { claude: true, codex: true, agy: true };
  const disabledProvider = cause === 'parent provider' ? 'claude' : 'codex';
  let triggered = false;
  const manager = makeManagerWith({ claude: root.adapter, codex: child.adapter }, undefined, undefined, {
    publish: session => {
      published.push(session);
      if (session.agentId !== 'child' || triggered) return;
      triggered = true;
      if (cause === 'abort') controller.abort();
      else manager.setEnabledProviders({ ...enabled, [disabledProvider]: false });
    },
  });
  const parentId = await created(manager);
  const agents = seedChild(parentId, 'child', { ...childRole, provider: 'codex', permissionMode: 'ask' });

  expect(await manager.startRoleChild('child', controller.signal)).toEqual(cause === 'abort'
    ? { ok: false, error: 'ended' } : { ok: false, error: 'cli-not-found', detail: disabledProvider });
  const run = agents.get('child')!;
  expect(run).toMatchObject({ state: 'cancelled', error: cause === 'abort' ? 'cancelled' : 'provider-disabled' });
  expect(repo.get(run.sessionId!)?.endedAt).toEqual(expect.any(Number));
  expect(child.last().closed).toBe(1);
  expect(child.last().sent).toEqual([]);
});

test.each(['aborted', 'missing parent', 'archived workspace', 'missing worktree', 'missing CLI'] as const)(
  'child startup reports %s before launching a process', async cause => {
    const root = fakeAdapter();
    const manager = makeManager(root.adapter);
    const parentId = await created(manager);
    const workspaceId = repo.get(parentId)!.workspaceId!;
    const role = cause === 'missing worktree' ? { ...childRole, workingFolder: 'worktree' as const }
      : cause === 'missing CLI' ? { ...childRole, provider: 'codex' as const, permissionMode: 'ask' as const } : childRole;
    const agents = seedChild(parentId, 'child', role);
    const abort = new AbortController();
    if (cause === 'aborted') abort.abort();
    if (cause === 'archived workspace') db.raw().prepare('UPDATE workspaces SET archived = 1 WHERE id = ?').run(workspaceId);
    const other = cause === 'missing parent' ? makeManager(root.adapter) : manager;
    const [error, failure] = {
      aborted: ['ended', 'cancelled'], 'missing parent': ['ended', 'cancelled'],
      'archived workspace': ['unknown-workspace', 'spawn-failed'], 'missing worktree': ['invalid-cwd', 'worktree-unavailable'],
      'missing CLI': ['cli-not-found', 'cli-not-found'],
    }[cause];
    expect(await other.startRoleChild('child', abort.signal)).toMatchObject({ ok: false, error });
    expect(agents.get('child')).toMatchObject({ sessionId: null, error: failure });
    expect(root.starts).toHaveLength(1);
  },
);

test('a clean child exit fails a prompt queued behind a live setting change', async () => {
  const root = fakeAdapter();
  const child = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const manager = makeManagerWith({ claude: root.adapter, codex: child.adapter });
  const parentId = await created(manager);
  const agents = seedChild(parentId, 'child', { ...childRole, provider: 'codex', permissionMode: 'ask' });
  const started = await manager.startRoleChild('child', new AbortController().signal);
  if (!started.ok) throw new Error(started.error);
  const id = started.sessionId;
  const proc = child.last();
  proc.init('child-thread');
  proc.emit(result);
  let resolveSet!: () => void;
  proc.setModel = () => new Promise(resolve => { resolveSet = resolve; });
  const setting = manager.setConfirmed(id, { model: 'new-model' });
  expect(manager.send(id, 'queued')).toBeNull();
  expect(agents.get('child')?.state).toBe('running');
  expect(proc.sent).toEqual(['Original child task']);
  proc.emit({ type: 'exit', code: 0, stderrTail: '' });
  resolveSet();
  await setting;
  expect(agents.get('child')).toMatchObject({ state: 'failed', error: 'turn-failed' });
  expect(items(id)).toContainEqual(expect.objectContaining({ kind: 'user', text: 'queued', undelivered: true }));
});

test('a child tracks approvals, interruption and failed turns independently of its root', async () => {
  const fake = fakeAdapter();
  const manager = makeManager(fake.adapter);
  const parentId = await created(manager);
  fake.last().init(parentId);
  const agents = seedChild(parentId, 'child');
  const child = await manager.startRoleChild('child', new AbortController().signal);
  if (!child.ok) throw new Error(child.error);
  const id = child.sessionId;
  const proc = fake.last();
  proc.init(id);
  proc.ask('read', 'Read', {});
  expect(agents.get('child')?.state).toBe('waiting');
  expect(manager.approve(id, 'read', { decision: 'allow' })).toBeNull();
  expect(agents.get('child')?.state).toBe('running');
  expect(await manager.interruptConfirmed(id)).toBeNull();
  expect(proc.interrupts).toBe(1);
  proc.emit({ ...result, ok: false, interrupted: true });
  expect(agents.get('child')).toMatchObject({ state: 'failed', error: 'interrupted' });
  expect(manager.send(id, 'retry')).toBeNull();
  proc.emit({ ...result, ok: false });
  expect(agents.get('child')).toMatchObject({ state: 'failed', error: 'turn-failed' });
  expect(lastState(parentId)).toMatchObject({ status: 'idle', live: true });
});

test('load preserves orphan results and ends children with missing conversations or corrupt runs', async () => {
  const fake = fakeAdapter();
  const manager = makeManager(fake.adapter);
  const parentId = await created(manager);
  const workspaceId = repo.get(parentId)!.workspaceId!;
  const agents = createAgentRepo(db);
  await manager.closeAll();
  const parent = repo.get(parentId)!;
  const orphanRoot = 'unattached-root';
  repo.insert({ ...parent, id: orphanRoot, nativeId: orphanRoot, workspaceId: null });
  const cases = ['completed-orphan', 'active-orphan', 'taskless', 'corrupt-run', 'healthy'];
  for (const [index, agentId] of cases.entries()) {
    const id = `${agentId}-session`;
    const root = agentId.endsWith('-orphan') ? 'missing-root' : parentId;
    const nativeId = `00000000-0000-4000-8000-00000000000${index + 1}`;
    repo.insert({ ...parent, id, nativeId, parentId: root, agentId });
    agents.insert({ id: agentId, parentId: root, workspaceId, role: childRole,
      task: 'review', state: 'starting', now: ++clock });
    agents.update(agentId, { sessionId: id, state: agentId === 'active-orphan' ? 'running' : 'completed',
      ...(agentId.endsWith('-orphan') && { result: 'Saved reply' }) });
    repo.appendItem(id, { kind: 'user', text: 'review', seq: 0, ts: ++clock,
      ...(agentId === 'taskless' && { undelivered: true }) });
  }
  repo.insert({ ...parent, id: 'unattached-child', nativeId: parentId, parentId: orphanRoot, workspaceId: null });
  repo.appendItem('unattached-child', { kind: 'user', text: 'review', seq: 0, ts: ++clock });
  db.raw().prepare('UPDATE agent_runs SET role_json = ? WHERE id = ?').run('{', 'corrupt-run');

  const restored = makeManager(fake.adapter);
  restored.load();
  expect(fake.starts).toHaveLength(1);
  expect(restored.list().map(session => session.id)).toEqual([parentId, orphanRoot, 'healthy-session']);
  expect(agents.get('completed-orphan')).toMatchObject({ state: 'ended', error: null, result: 'Saved reply' });
  expect(agents.get('active-orphan')).toMatchObject({ state: 'failed', error: 'interrupted', result: 'Saved reply' });
  expect(agents.get('taskless')).toMatchObject({ state: 'failed', error: 'spawn-failed' });
  expect(agents.get('corrupt-run')).toBeNull();
  expect(repo.get('corrupt-run-session')?.endedAt).toEqual(expect.any(Number));
  expect(repo.get('unattached-child')?.endedAt).toEqual(expect.any(Number));
  expect(items('taskless-session').at(-1)).toMatchObject({ kind: 'notice', code: 'spawnFailed' });
  expect(items('completed-orphan-session').at(-1)).toMatchObject({ kind: 'notice', code: 'warning', detail: 'parent-unavailable' });
});

test('provider disable suspends a live child and cancels an unstarted child without replay on enable', async () => {
  const root = fakeAdapter();
  const child = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const manager = makeManagerWith({ claude: root.adapter, codex: child.adapter });
  const parentId = await created(manager);
  const role = { ...childRole, provider: 'codex' as const, permissionMode: 'ask' as const };
  const agents = seedChild(parentId, 'live', role);
  seedChild(parentId, 'unstarted', role);
  const started = await manager.startRoleChild('live', new AbortController().signal);
  if (!started.ok) throw new Error(started.error);
  child.last().init('child-thread');
  child.last().ask('pending', 'Read', {});

  manager.setEnabledProviders({ claude: true, codex: false, agy: true });
  expect(agents.get('live')).toMatchObject({ state: 'failed', error: 'provider-disabled' });
  expect(agents.get('unstarted')).toMatchObject({ state: 'cancelled', error: 'provider-disabled', sessionId: null });
  expect(lastState(started.sessionId)).toMatchObject({ live: false, pending: [], endedAt: null });
  expect(child.last().closed).toBe(1);
  expect(root.last().closed).toBe(0);
  expect(manager.send(started.sessionId, 'blocked')).toBe('cli-not-found');

  manager.setEnabledProviders({ claude: true, codex: true, agy: true });
  expect(child.starts).toHaveLength(1);
  expect(manager.send(started.sessionId, 'continue')).toBeNull();
  await vi.waitFor(() => expect(child.last().sent).toEqual(['continue']));
  expect(child.starts[1].opts).toMatchObject({ sessionId: 'child-thread', resume: true });
});

test('provider re-enable allows a new reopen check before the cancelled check has settled', async () => {
  const fake = fakeAdapter();
  const snapshot = claudeExternal({ liveness: 'stopped' });
  let releaseFirst!: (running: boolean) => void;
  const checkForeignProcess = vi.fn<NonNullable<SessionManagerOptions['checkForeignProcess']>>()
    .mockImplementationOnce(() => new Promise(resolve => { releaseFirst = resolve; }))
    .mockResolvedValue(false);
  const manager = makeManagerWith({ claude: fake.adapter }, undefined, undefined, {
    checkForeignProcess, externalLookup: () => snapshot,
  });
  const id = await created(manager);
  fake.last().init(snapshot.nativeId);
  expect(manager.end(id)).toBeNull();
  expect(manager.reopen(repo.get(id)!.workspaceId!, id)).toEqual({ ok: true, sessionId: id });
  const previous = manager.send(id, 'abandoned');
  await vi.waitFor(() => expect(checkForeignProcess).toHaveBeenCalledOnce());

  manager.setEnabledProviders({ claude: false, codex: true, agy: true });
  expect(checkForeignProcess.mock.calls[0][1].aborted).toBe(true);
  manager.setEnabledProviders({ claude: true, codex: true, agy: true });
  const current = manager.send(id, 'retry');
  releaseFirst(false);
  expect(await previous).toEqual({ error: 'cli-not-found', detail: 'claude' });
  expect(await current).toBeNull();
  expect(checkForeignProcess).toHaveBeenCalledTimes(2);
  expect(fake.last().sent).toEqual(['retry']);
});

test('external resume of an ended child checks liveness once and retains its ownership', async () => {
  const fake = fakeAdapter();
  const snapshot = claudeExternal({ liveness: 'uncertain' });
  const checkForeignProcess = vi.fn().mockResolvedValue(null);
  const manager = makeManagerWith({ claude: fake.adapter }, undefined, undefined, {
    checkForeignProcess, externalLookup: () => snapshot,
  });
  const parentId = await created(manager);
  const agents = seedChild(parentId, 'child');
  const started = await manager.startRoleChild('child', new AbortController().signal);
  if (!started.ok) throw new Error(started.error);
  fake.last().init(snapshot.nativeId);
  fake.last().emit(result);
  expect(manager.end(started.sessionId)).toBeNull();
  expect(await manager.resumeExternal(snapshot.targetId)).toEqual({ ok: false, error: 'confirm-required' });
  expect(await manager.resumeExternal(snapshot.targetId, true)).toEqual(started);
  expect(agents.get('child')).toMatchObject({ sessionId: started.sessionId, parentId, state: 'idle' });
  expect(manager.send(started.sessionId, 'continue')).toBeNull();
  await vi.waitFor(() => expect(fake.last().sent).toEqual(['continue']));
  expect(fake.starts.at(-1)?.opts).toMatchObject({ sessionId: snapshot.nativeId, resume: true });
  expect(checkForeignProcess).toHaveBeenCalledTimes(2);
});

test('root creation succeeds when disabling the provider during workspace publication', async () => {
  const fake = fakeAdapter();
  const manager = makeManagerWith({ claude: fake.adapter }, undefined,
    () => manager.setEnabledProviders({ claude: false, codex: true, agy: true }));
  const id = await created(manager);
  expect(repo.get(id)).toMatchObject({ workspaceId: expect.any(String), endedAt: null });
  expect(lastState(id)).toMatchObject({ live: false, endedAt: null });
  expect(fake.last().closed).toBe(1);
});

test('ending a parent settles every direct child', async () => {
  const fake = fakeAdapter();
  const m = makeManager(fake.adapter);
  const parentId = await created(m);
  const agents = seedChild(parentId, 'first');
  seedChild(parentId, 'second');
  seedChild(parentId, 'unstarted');
  const first = await m.startRoleChild('first', new AbortController().signal);
  const second = await m.startRoleChild('second', new AbortController().signal);
  expect(first.ok && second.ok).toBe(true);
  if (!first.ok || !second.ok) return;
  fake.last().ask('pending', 'Read', {});
  const update = repo.update;
  const failChildUpdate = vi.spyOn(repo, 'update').mockImplementation((id, patch) => {
    if (id === second.sessionId && patch.endedAt) throw new Error('child update failed');
    update(id, patch);
  });
  try {
    expect(() => m.end(parentId)).toThrow('child update failed');
    expect(repo.open()).toHaveLength(3);
    expect(fake.starts.map(({ session }) => session.closed)).toEqual([0, 0, 0]);
  } finally {
    failChildUpdate.mockRestore();
  }
  expect(m.end(parentId)).toBeNull();
  const endedAt = repo.get(parentId)!.endedAt;
  expect(endedAt).not.toBeNull();
  expect(repo.get(first.sessionId)?.endedAt).toBe(endedAt);
  expect(repo.get(second.sessionId)?.endedAt).toBe(endedAt);
  expect(fake.starts.map(({ session }) => session.closed)).toEqual([1, 1, 1]);
  fake.last().init('late-id');
  fake.last().emit(result);
  expect(repo.get(second.sessionId)?.nativeId).toBe(second.sessionId);
  expect(m.list().every(session => session.endedAt === endedAt && !session.live)).toBe(true);
  expect(agents.list().map(({ id, state }) => [id, state])).toEqual([
    ['first', 'ended'], ['second', 'ended'], ['unstarted', 'cancelled'],
  ]);
});

async function handoffSetup(readDiff: NonNullable<SessionManagerOptions['readDiff']> = async () => null, options: {
  permissionMode?: PermissionMode; targetInit?: boolean; workspaceChanged?: () => void; publish?: SessionManagerOptions['publish'];
} = {}) {
  const source = fakeAdapter();
  const target = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  if (options.targetInit !== false) {
    const start = target.adapter.start;
    target.adapter.start = (opts, emit) => {
      const session = start(opts, emit) as FakeSession;
      session.init('target-thread');
      return session;
    };
  }
  const done = vi.fn<(msg: HandoffDoneMsg) => void>();
  const manager = makeManagerWith({ claude: source.adapter, codex: target.adapter }, undefined, options.workspaceChanged,
    { readDiff, handoffDone: done, ...(options.publish && { publish: options.publish }) });
  const id = await created(manager, { model: 'source-model', effort: 'high', permissionMode: options.permissionMode ?? 'ask' });
  const proc = source.last();
  proc.init(id);
  expect(manager.send(id, 'original request')).toBeNull();
  proc.emit({ type: 'assistant', text: 'original response' });
  proc.emit(result);
  const fallback = buildHandoffFallback(repo.handoffItems(id));
  return { manager, source, target, done, id, proc, fallback };
}

test('hand-off waits for an assigned native id before committing or exposing the target', async () => {
  const { manager, target, done, id, proc } = await handoffSetup(undefined, { targetInit: false });
  expect(manager.handoff(id, 'codex', 41)).toBeNull();
  proc.emit({ type: 'assistant', text: 'summary' });
  proc.emit(result);
  await vi.waitFor(() => expect(target.starts).toHaveLength(1));
  expect(manager.list()).toEqual([expect.objectContaining({ id, handoffPending: true })]);
  expect(repo.open().filter(r => r.workspaceId !== null).map(r => r.id)).toEqual([id]);
  expect(done).not.toHaveBeenCalled();
  target.last().init('resumable-target');
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: 41, error: null })));
  const targetId = done.mock.calls[0][0].targetSessionId!;
  expect(repo.get(targetId)).toMatchObject({ nativeId: 'resumable-target', workspaceId: repo.get(id)!.workspaceId });
  expect(strip(items(targetId))).toEqual([{ kind: 'user', text: 'summary' }]);
});

test('shutdown while waiting for target init closes the staged process and discards its row', async () => {
  const { manager, target, done, id, proc } = await handoffSetup(undefined, { targetInit: false });
  manager.handoff(id, 'codex');
  proc.emit(result);
  await vi.waitFor(() => expect(target.starts).toHaveLength(1));
  await manager.closeAll();
  expect(target.last().closed).toBe(1);
  target.last().init('too-late');
  expect(repo.open().map(r => r.id)).toEqual([id]);
  expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: 'ended', targetSessionId: null }));
});

test('target startup failure immediately after assigned init rolls back the staged row', async () => {
  const { manager, target, done, id, proc } = await handoffSetup(undefined, { targetInit: false });
  manager.handoff(id, 'codex');
  proc.emit(result);
  await vi.waitFor(() => expect(target.starts).toHaveLength(1));
  target.last().init('assigned-before-exit');
  target.last().emit({ type: 'exit', code: 1, stderrTail: '' });
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: 'spawn-failed', targetSessionId: null })));
  expect(repo.open().map(r => r.id)).toEqual([id]);
  expect(published.every(s => s.id === id)).toBe(true);
});

test('ending the source from the workspace callback discards the unpublished target', async () => {
  let endSource: (() => void) | undefined;
  const { manager, target, done, id, proc } = await handoffSetup(undefined, { workspaceChanged: () => endSource?.() });
  endSource = () => { expect(manager.end(id)).toBeNull(); };
  manager.handoff(id, 'codex');
  proc.emit(result);
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: 'ended', targetSessionId: null })));
  expect(target.last().closed).toBe(1);
  expect(repo.open()).toEqual([]);
  expect(published.every(s => s.id === id)).toBe(true);
});

test('ending and reopening the source during its settlement publication preserves the committed target', async () => {
  let settle: ((session: ControlledSession) => void) | undefined;
  const { manager, done, id, proc } = await handoffSetup(undefined, {
    publish: session => { published.push(session); settle?.(session); },
  });
  settle = session => {
    if (session.id !== id || session.handoffPending) return;
    settle = undefined;
    expect(manager.end(id)).toBeNull();
    expect(manager.reopen(session.workspaceId!, id)).toEqual({ ok: true, sessionId: id });
  };
  manager.handoff(id, 'codex');
  proc.emit(result);
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    error: null, targetSessionId: expect.any(String),
  })));
  expect(repo.open().map(r => r.id)).toEqual(expect.arrayContaining([id, done.mock.calls[0][0].targetSessionId]));
});

test('capture interrupts and cancels approvals before falling back', async () => {
  const { manager, target, done, id, proc, fallback } = await handoffSetup();
  expect(manager.handoff(id, 'codex')).toBeNull();
  proc.ask('capture-tool', 'Write', { file_path: 'a.ts' });
  expect(proc.interrupts).toBe(1);
  expect(lastState(id).pending).toEqual([]);
  expect(manager.approve(id, 'capture-tool', { decision: 'allow' })).toBe('invalid-input');
  proc.emit(result);
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(target.last().sent).toEqual([fallback]);
  expect(proc.responses.every(({ answer }) => answer.decision === 'deny')).toBe(true);
});

test('capture error before its start is counted and a following user turn is ordinary', async () => {
  const { manager, target, done, id, proc, fallback } = await handoffSetup();
  vi.spyOn(proc, 'send').mockReturnValueOnce(true);
  manager.handoff(id, 'codex');
  proc.emit({ ...result, ok: false });
  expect(lastState(id).status).toBe('idle');
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(target.last().sent).toEqual([fallback]);
  expect(manager.send(id, 'following request')).toBeNull();
  proc.ask('ordinary-tool', 'Write', { file_path: 'a.ts' });
  expect(manager.approve(id, 'ordinary-tool', { decision: 'allow' })).toBeNull();
  proc.emit({ type: 'assistant', text: 'following reply' });
  proc.emit(result);
  expect(strip(items(id))).toContainEqual({ kind: 'assistant', text: 'following reply' });
  expect(lastState(id).status).toBe('idle');
});

test('capture timeout waits for its interrupt and leaves the first queued user turn alone', async () => {
  vi.useFakeTimers();
  const { manager, target, done, id, proc, fallback } = await handoffSetup();
  let acknowledge!: () => void;
  const interrupt = vi.spyOn(proc, 'interrupt').mockImplementationOnce(() => new Promise(resolve => {
    acknowledge = resolve;
  }));
  manager.handoff(id, 'codex');
  await vi.advanceTimersByTimeAsync(HANDOFF_CAPTURE_MS);
  expect(interrupt).toHaveBeenCalledTimes(1);
  expect(done).not.toHaveBeenCalled();
  expect(manager.send(id, 'too early')).toBe('busy');
  proc.emit({ ...result, ok: false, interrupted: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(done).not.toHaveBeenCalled();
  acknowledge();
  await vi.advanceTimersByTimeAsync(0);
  expect(done).toHaveBeenCalledTimes(1);
  expect(target.last().sent).toEqual([fallback]);
  expect(manager.send(id, 'next request')).toBeNull();
  proc.ask('next-approval', 'Write', { file_path: 'a.ts' });
  expect(manager.approve(id, 'next-approval', { decision: 'allow' })).toBeNull();
  proc.emit({ type: 'assistant', text: 'next response' });
  proc.emit(result);
  expect(lastState(id).status).toBe('idle');
  expect(interrupt).toHaveBeenCalledTimes(1);
  expect(strip(items(id))).toContainEqual({ kind: 'assistant', text: 'next response' });
});

test('concurrent capture interrupts share the failure and a capture approval retires the process', async () => {
  const { manager, target, done, id, proc, fallback } = await handoffSetup();
  let reject!: (error: Error) => void;
  const interrupt = vi.spyOn(proc, 'interrupt').mockImplementationOnce(() => new Promise((_resolve, fail) => {
    reject = fail;
  }));
  manager.handoff(id, 'codex');
  const first = manager.interruptConfirmed(id);
  const observed = vi.fn();
  const second = manager.interruptConfirmed(id).then(result => { observed(result); return result; });
  proc.ask('during-stop', 'Write', { file_path: 'a.ts' });
  expect(interrupt).toHaveBeenCalledTimes(1);
  expect(proc.responses).toEqual([{ id: 'during-stop', answer: { decision: 'deny' } }]);
  await Promise.resolve();
  await Promise.resolve();
  expect(observed).not.toHaveBeenCalled();
  reject(new Error('interrupt refused'));
  await expect(first).resolves.toEqual({ detail: 'interrupt refused' });
  await expect(second).resolves.toEqual({ detail: 'interrupt refused' });
  expect(proc.closed).toBe(1);
  expect(lastState(id)).toMatchObject({ status: 'idle', live: false });
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(target.last().sent).toEqual([fallback]);
});

test('a source settlement listener can immediately send a prompt', async () => {
  let onSettle: ((session: ControlledSession) => void) | undefined;
  const { manager, done, id, proc } = await handoffSetup(undefined, {
    publish: s => { published.push(s); onSettle?.(s); },
  });
  const accepted = vi.fn();
  onSettle = s => {
    if (s.id !== id || s.handoffPending) return;
    onSettle = undefined;
    accepted(manager.send(id, 'after settlement'));
  };
  manager.handoff(id, 'codex');
  proc.emit(result);
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(accepted).toHaveBeenCalledExactlyOnceWith(null);
  expect(proc.sent.at(-1)).toBe('after settlement');
});

test.each(['startup replay', 'target publish', 'source settled publish'])(
  'ending the source in %s reports the committed target', async phase => {
    let onPublish: ((session: ControlledSession) => void) | undefined;
    let targetPublications = 0;
    const { manager, target, done, id, proc } = await handoffSetup(undefined, {
      publish: s => { published.push(s); onPublish?.(s); },
    });
    onPublish = s => {
      if (s.id !== id) targetPublications++;
      if (!(phase === 'source settled publish' ? s.id === id && !s.handoffPending
        : s.id !== id && targetPublications === (phase === 'startup replay' ? 1 : 3))) return;
      onPublish = undefined;
      expect(manager.end(id)).toBeNull();
    };
    const start = target.adapter.start;
    vi.spyOn(target.adapter, 'start').mockImplementationOnce((opts, emit) => {
      const session = start(opts, emit) as FakeSession;
      session.emit({ ...result, costUsd: 1 });
      return session;
    });
    manager.handoff(id, 'codex');
    proc.emit(result);
    await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      error: null, targetSessionId: expect.any(String),
    })));
    expect(repo.open().map(r => r.id)).toEqual([done.mock.calls[0][0].targetSessionId]);
    expect(target.last().closed).toBe(0);
  },
);

test('an approval during the timeout interrupt is refused before the summary falls back', async () => {
  vi.useFakeTimers();
  const { manager, done, id, proc } = await handoffSetup();
  let acknowledge!: () => void;
  vi.spyOn(proc, 'interrupt').mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
  manager.handoff(id, 'codex');
  await vi.advanceTimersByTimeAsync(HANDOFF_CAPTURE_MS);
  expect(done).not.toHaveBeenCalled();
  proc.ask('late-capture-tool', 'Write', { file_path: 'a.ts' });
  expect(proc.interrupt).toHaveBeenCalledTimes(1);
  expect(proc.responses).toEqual([{ id: 'late-capture-tool', answer: { decision: 'deny' } }]);
  expect(lastState(id).pending).toEqual([]);
  expect(manager.approve(id, 'late-capture-tool', { decision: 'allow' })).toBe('invalid-input');
  proc.emit({ ...result, ok: false, interrupted: true });
  acknowledge();
  await vi.advanceTimersByTimeAsync(0);
  expect(done).toHaveBeenCalledTimes(1);
});

test('capture ignores assistant text before its own start', async () => {
  const { manager, target, done, id, proc } = await handoffSetup();
  vi.spyOn(proc, 'send').mockReturnValueOnce(true);
  manager.handoff(id, 'codex');
  proc.emit({ type: 'assistant', text: 'old text' });
  await Promise.resolve();
  expect(lastState(id)).toMatchObject({ status: 'running', handoffPending: true });
  expect(target.starts).toHaveLength(0);
  proc.emit({ type: 'turn.start' });
  proc.emit({ type: 'assistant', text: 'fresh summary' });
  proc.emit(result);
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(target.last().sent).toEqual(['fresh summary']);
});

test('uses transcript fallback when a bypass source lacks an ask-safe capture turn', async () => {
  const { manager, target, done, id, proc, fallback } = await handoffSetup(undefined, { permissionMode: 'bypass' });
  manager.handoff(id, 'codex');
  expect(proc.sent).toEqual(['original request']);
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(target.last().sent).toEqual([fallback]);
});

test('subsequent transcript fallback excludes capture prompts and replies', async () => {
  const { manager, target, done, id, proc, fallback } = await handoffSetup();
  manager.handoff(id, 'codex');
  proc.emit({ type: 'assistant', text: 'generated summary' });
  proc.emit(result);
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  const close = vi.spyOn(proc, 'send').mockReturnValueOnce(false);
  manager.handoff(id, 'codex');
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(2));
  expect(close).toHaveBeenCalledTimes(1);
  expect(target.last().sent).toEqual([fallback]);
});

test('a stuck diff read times out and is aborted without blocking completion', async () => {
  vi.useFakeTimers();
  let signal: AbortSignal | undefined;
  const { manager, target, done, id, proc, fallback } = await handoffSetup((_cwd, readSignal) => {
    signal = readSignal;
    return new Promise(() => {});
  });
  manager.handoff(id, 'codex');
  proc.emit(result);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(signal?.aborted).toBe(true);
  expect(target.last().sent).toEqual([fallback]);
  expect(done).toHaveBeenCalledTimes(1);
});

test.each(['workspace callback', 'target publish', 'source settled publish'])('reentrant shutdown in %s closes the target and reports its commit outcome', async phase => {
  let active = false;
  let closing: Promise<void> | undefined;
  const { manager, target, done, id, proc } = await handoffSetup(undefined, {
    workspaceChanged: () => {
      if (active && phase === 'workspace callback') closing ??= manager.closeAll();
    },
    publish: s => {
      published.push(s);
      if (active && (phase === 'target publish' && s.id !== id ||
          phase === 'source settled publish' && s.id === id && !s.handoffPending)) {
        active = false;
        closing ??= manager.closeAll();
      }
    },
  });
  active = true;
  manager.handoff(id, 'codex');
  proc.emit(result);
  await vi.waitFor(() => expect(closing).toBeDefined());
  await closing;
  expect(target.last().closed).toBe(1);
  if (phase === 'workspace callback') {
    expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: 'ended', targetSessionId: null }));
    expect(repo.open().map(r => r.id)).toEqual([id]);
  } else {
    expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: null, targetSessionId: expect.any(String) }));
    expect(repo.open().map(r => r.id)).toEqual(expect.arrayContaining([id, done.mock.calls[0][0].targetSessionId]));
  }
});

test('live hand-off captures exactly one turn and rejects concurrent source sends', async () => {
  const { manager, target, done, id, proc } = await handoffSetup();
  expect(manager.handoff(id, 'codex')).toBeNull();
  expect(lastState(id).handoffPending).toBe(true);
  expect(proc.sent).toEqual(['original request', summaryPrompt]);
  expect(manager.send(id, 'racing')).toBe('busy');
  expect(manager.set(id, { model: 'racing' })).toBe('busy');
  await expect(manager.setConfirmed(id, { model: 'racing' })).resolves.toEqual({ error: 'busy' });
  expect(manager.restart(id)).toBe('busy');
  expect(manager.handoff(id, 'codex')).toBe('busy');
  expect(target.starts).toEqual([]);
  proc.emit({ type: 'delta', text: 'ignored partial' });
  proc.emit({ type: 'assistant', text: 'Goal: ...' });
  proc.emit(result);
  proc.emit({ type: 'assistant', text: 'after the result' });
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(target.last().sent).toEqual(['Goal: ...']);
  expect(proc.closed).toBe(0);
  const targetId = done.mock.calls[0][0].targetSessionId!;
  expect(lastState(id).handoffPending).toBe(false);
  expect(lastState(targetId)).toMatchObject({ status: 'running', handoffSourceSessionId: id });
  expect(strip(items(targetId))).toEqual([{ kind: 'user', text: 'Goal: ...' }]);
  expect(repo.get(targetId)).toMatchObject({ workspaceId: repo.get(id)!.workspaceId, handoffSourceSessionId: id });
  target.last().init('target-thread');
  await manager.closeAll();
  const restored = makeManager(null);
  restored.load();
  expect(restored.list()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, live: false, handoffPending: false, endedAt: null }),
    expect.objectContaining({ id: targetId, live: false, handoffPending: false, handoffSourceSessionId: id }),
  ]));
});

test('a completion emitted inside send is counted and fixes the summary at the first result', async () => {
  const { manager, target, done, id, proc } = await handoffSetup();
  vi.spyOn(proc, 'send').mockImplementationOnce(() => {
    proc.emit({ type: 'turn.start' });
    proc.emit({ type: 'assistant', text: 'Goal: change' });
    proc.emit({ type: 'assistant', text: 'Files: a.ts' });
    proc.emit(result);
    proc.emit(result);
    return true;
  });
  expect(manager.handoff(id, 'codex')).toBeNull();
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(target.last().sent).toEqual(['Goal: change\n\nFiles: a.ts']);
  expect(strip(items(id).slice(-5)).map(item => item.kind)).toEqual(['user', 'assistant', 'assistant', 'turn', 'turn']);
  expect(lastState(id)).toMatchObject({ status: 'idle', handoffPending: false });
});

test('time-out uses stored chat once despite a late successful source reply', async () => {
  vi.useFakeTimers();
  const { manager, target, done, id, proc, fallback } = await handoffSetup();
  let acknowledge!: () => void;
  vi.spyOn(proc, 'interrupt').mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
  expect(manager.handoff(id, 'codex')).toBeNull();
  await vi.advanceTimersByTimeAsync(HANDOFF_CAPTURE_MS);
  expect(target.starts).toHaveLength(0);
  proc.emit({ type: 'assistant', text: 'late summary' });
  proc.emit(result);
  acknowledge();
  await vi.advanceTimersByTimeAsync(HANDOFF_CAPTURE_MS);
  expect(done).toHaveBeenCalledTimes(1);
  expect(target.starts).toHaveLength(1);
  expect(target.last().sent).toEqual([fallback]);
  expect(strip(items(id))).toContainEqual({ kind: 'assistant', text: 'late summary', handoffCapture: true });
  expect(manager.send(id, 'next prompt')).toBeNull();
});

test('preaccepted controls drain while a hand-off from a busy source waits for its diff', async () => {
  let finishDiff!: (text: string | null) => void;
  const { manager, target, done, id, proc, fallback } = await handoffSetup(() => new Promise(resolve => { finishDiff = resolve; }));
  Object.defineProperty(proc, 'synchronousRestartCheck', { value: false });
  let finishSet!: () => void;
  vi.spyOn(proc, 'setModel').mockReturnValueOnce(new Promise(resolve => { finishSet = resolve; }));
  const model = manager.setConfirmed(id, { model: 'updated-model' });
  const mode = manager.setConfirmed(id, { permissionMode: 'ask' });
  expect(manager.send(id, 'already queued')).toBeNull();
  expect(manager.handoff(id, 'codex')).toBeNull();
  finishSet();
  await expect(model).resolves.toBeNull();
  await expect(mode).resolves.toBeNull();
  expect(proc.sent).toEqual(['original request', 'already queued']);
  expect(lastState(id)).toMatchObject({ handoffPending: true, permissionMode: 'ask' });
  finishDiff(null);
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(target.last().sent).toEqual([fallback]);
});

test.each(['non-live', 'busy', 'failed', 'empty', 'exited', 'refused', 'threw', 'stopped'] as const)(
  '%s source uses the pre-prompt fallback without starting a new source process', async kind => {
    const setup = await handoffSetup();
    const { source, target, done, id, proc } = setup;
    let { manager, fallback } = setup;
    if (kind === 'non-live') {
      await manager.closeAll();
      manager = makeManagerWith({ claude: source.adapter, codex: target.adapter }, undefined, undefined, { readDiff: async () => null, handoffDone: done });
      manager.load();
    }
    if (kind === 'busy') {
      expect(manager.send(id, 'outstanding request')).toBeNull();
      proc.ask('approval', 'Write', { file_path: 'a.ts' });
      fallback = buildHandoffFallback(repo.handoffItems(id));
    }
    const prompts = [...proc.sent];
    if (kind === 'refused') vi.spyOn(proc, 'send').mockReturnValueOnce(false);
    if (kind === 'threw') vi.spyOn(proc, 'send').mockImplementationOnce(() => { throw new Error('write failed'); });
    expect(manager.handoff(id, 'codex')).toBeNull();
    if (kind === 'busy') {
      expect(manager.approve(id, 'approval', { decision: 'allow' })).toBeNull();
      expect(proc.responses).toHaveLength(1);
    }
    if (kind === 'failed' || kind === 'empty') {
      proc.emit({ type: 'assistant', text: kind === 'failed' ? 'failed summary' : ' \n ' });
      proc.emit({ ...result, ok: kind === 'empty' });
    }
    if (kind === 'exited') proc.emit({ type: 'exit', code: 1, stderrTail: '' });
    if (kind === 'stopped') {
      expect(manager.interrupt(id)).toBeNull();
      expect(proc.interrupts).toBe(1);
      proc.emit({ type: 'assistant', text: 'raced with stop' });
      proc.emit(result);
    }
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    expect(source.starts).toHaveLength(1);
    expect(target.starts[0].opts).toMatchObject({ cwd, model: null, effort: null, permissionMode: 'ask' });
    expect(target.last().sent).toEqual([fallback]);
    if (kind === 'non-live' || kind === 'busy') expect(proc.sent).toEqual(prompts);
  },
);

test.each([false, true])('hand-off starts reading the diff before capture settles (rejects %s)', async rejects => {
  const diff = 'a.ts | 2 ++';
  const readDiff = vi.fn(async () => {
    if (rejects) throw new Error('git failed');
    return diff;
  });
  const { manager, target, done, id, proc } = await handoffSetup(readDiff);
  expect(manager.handoff(id, 'codex')).toBeNull();
  await vi.waitFor(() => expect(readDiff).toHaveBeenCalledExactlyOnceWith(cwd, expect.any(AbortSignal)));
  expect(target.starts).toHaveLength(0);
  const longSummary = '🌱'.repeat(HANDOFF_TEXT_CAP);
  proc.emit({ type: 'assistant', text: longSummary });
  proc.emit(result);
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  const [text] = target.last().sent;
  expect(text).toBe(appendHandoffDiff(longSummary.slice(0, HANDOFF_TEXT_CAP), rejects ? null : diff));
  expect(text.includes('Workspace diff:')).toBe(!rejects);
  expect(text.length).toBeLessThanOrEqual(HANDOFF_TEXT_CAP);
});

test.each(['end during capture', 'end during diff', 'shutdown during capture', 'shutdown during diff'])(
  '%s cancels hand-off even after reopening or loading the source', async phase => {
    let finishDiff!: (text: string | null) => void;
    const readDiff = vi.fn((_cwd: string, _signal: AbortSignal) => new Promise<string | null>(resolve => { finishDiff = resolve; }));
    const { manager, source, target, done, id, proc } = await handoffSetup(readDiff);
    expect(manager.handoff(id, 'codex')).toBeNull();
    await vi.waitFor(() => expect(readDiff).toHaveBeenCalledTimes(1));
    if (phase.endsWith('diff')) {
      proc.emit({ type: 'assistant', text: 'captured' });
      proc.emit(result);
      await Promise.resolve();
    }
    if (phase.startsWith('end')) {
      expect(manager.end(id)).toBeNull();
      expect(manager.reopen(repo.get(id)!.workspaceId!, id)).toEqual({ ok: true, sessionId: id });
    } else {
      await manager.closeAll();
      const restored = makeManager(source.adapter);
      restored.load();
      expect(restored.list()).toEqual([expect.objectContaining({ id, live: false, handoffPending: false })]);
    }
    expect(readDiff.mock.calls[0][1]?.aborted).toBe(true);
    expect(manager.list()).toEqual([expect.objectContaining({ id, handoffPending: false })]);
    proc.emit({ type: 'assistant', text: 'late result' });
    proc.emit(result);
    await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceSessionId: id, targetSessionId: null, error: 'ended' })));
    finishDiff('late diff');
    await Promise.resolve();
    expect(target.starts).toHaveLength(0);
    expect(repo.open().map(r => r.id)).toEqual([id]);
  },
);

test.each(['throw', 'early exit', 'refused', 'write throws', 'prompt persistence fails', 'exit in write', 'resume failure in write'])(
  'target %s before accepting the summary leaves no target row or publication', async failure => {
    const { manager, target, done, id, proc } = await handoffSetup();
    const start = target.adapter.start;
    vi.spyOn(target.adapter, 'start').mockImplementationOnce((opts, emit) => {
      if (failure === 'throw') throw new Error('start failed');
      const session = start(opts, emit) as FakeSession;
      session.init('early-target-thread');
      if (failure === 'early exit') session.emit({ type: 'exit', code: 1, stderrTail: '' });
      else if (failure === 'prompt persistence fails') {
        vi.spyOn(repo, 'appendItem').mockImplementationOnce(() => { throw new Error('disk I/O failed'); });
      }
      else vi.spyOn(session, 'send').mockImplementationOnce(() => {
        if (failure === 'write throws') throw new Error('write failed');
        if (failure === 'exit in write') {
          session.emit({ type: 'exit', code: 1, stderrTail: '' });
          return true;
        }
        if (failure === 'resume failure in write') {
          session.emit({ type: 'notice', code: 'resumeFailed', detail: 'thread unavailable' });
          return true;
        }
        return false;
      });
      return session;
    });
    expect(manager.handoff(id, 'codex')).toBeNull();
    proc.emit({ type: 'assistant', text: 'summary' });
    proc.emit(result);
    await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceSessionId: id, targetSessionId: null, error: 'spawn-failed' })));
    expect(lastState(id).handoffPending).toBe(false);
    expect(published.every(s => s.id === id)).toBe(true);
    expect(repo.open().map(r => r.id)).toEqual([id]);
    if (failure !== 'throw') expect(target.last().closed).toBe(1);
    expect(manager.send(id, 'still usable')).toBeNull();
    expect(proc.sent.at(-1)).toBe('still usable');
  },
);

test('a synchronous target reply is recorded after the accepted first prompt', async () => {
  const { manager, target, done, id, proc } = await handoffSetup();
  const start = target.adapter.start;
  vi.spyOn(target.adapter, 'start').mockImplementationOnce((opts, emit) => {
    const session = start(opts, emit) as FakeSession;
    session.init('target-thread');
    const send = session.send.bind(session);
    vi.spyOn(session, 'send').mockImplementationOnce(text => {
      const accepted = send(text);
      session.emit({ type: 'assistant', text: 'continuing' });
      session.emit(result);
      return accepted;
    });
    return session;
  });
  expect(manager.handoff(id, 'codex')).toBeNull();
  proc.emit({ type: 'assistant', text: 'summary' });
  proc.emit(result);
  await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  const targetId = done.mock.calls[0][0].targetSessionId!;
  expect(target.last().sent).toEqual(['summary']);
  expect(items(targetId).map(item => item.kind)).toEqual(['user', 'assistant', 'turn']);
  expect(lastState(targetId)).toMatchObject({ status: 'idle', live: true, handoffSourceSessionId: id });
});

test('loading after an interrupted target commit discards its unattached row and preserves the source', async () => {
  const { manager, id } = await handoffSetup();
  await manager.closeAll();
  const source = repo.get(id)!;
  const targetId = 'uncommitted-target';
  repo.insert({ ...source, id: targetId, nativeId: targetId, handoffSourceSessionId: id, workspaceId: null });
  repo.appendItem(targetId, { seq: 0, ts: clock, kind: 'user', text: 'partially committed hand-off' });
  const restored = makeManager(null);
  restored.load();
  expect(restored.list()).toEqual([expect.objectContaining({ id, handoffPending: false, endedAt: null })]);
  expect(repo.get(targetId)).toBeNull();
  expect(items(targetId)).toEqual([]);
});

test('reopen during close waits and keeps one native id and chat sequence', async () => {
  const { adapter, starts, last } = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const workspaceChanged = vi.fn();
  const checkForeignProcess = vi.fn(async () => false);
  const m = makeManagerWith({ codex: adapter }, undefined, workspaceChanged, { checkForeignProcess });
  const id = await created(m, { provider: 'codex' });
  const { workspaceId } = lastState(id);
  const originalNativeId = 'original-thread';
  const old = last();
  old.init(originalNativeId);
  expect(m.send(id, 'first prompt')).toBeNull();
  const originalItems = items(id);
  const originalSeqs = originalItems.map(item => item.seq);
  const nextSeq = originalSeqs.at(-1)! + 1;
  const lastUsedAt = workspaces.get(workspaceId!)!.lastUsedAt;
  workspaceChanged.mockClear();

  let finishClose!: () => void;
  const closing = new Promise<void>(resolve => { finishClose = resolve; });
  const close = vi.spyOn(old, 'close').mockReturnValue(closing);
  let send!: ReturnType<SessionManager['send']>;
  try {
    expect(m.end(id)).toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
    const reopen = () => m.reopen(workspaceId!, id);
    expect(reopen()).toEqual({ ok: true, sessionId: id });
    expect(lastState(id)).toMatchObject({ status: 'idle', live: false, endedAt: null, nativeId: originalNativeId });
    expect(workspaces.get(workspaceId!)!.lastUsedAt).toBeGreaterThan(lastUsedAt);
    expect(workspaceChanged).toHaveBeenCalledTimes(1);
    expect(reopen()).toEqual({ ok: true, sessionId: id });
    expect(starts).toHaveLength(1);

    send = m.send(id, 'second prompt');
    const running = lastState(id);
    expect(reopen()).toEqual({ ok: true, sessionId: id });
    expect(lastState(id)).toEqual(running);
    old.emit({ type: 'exit', code: 0, stderrTail: '' });
    await Promise.resolve();
    expect(starts).toHaveLength(1);
    expect(checkForeignProcess).not.toHaveBeenCalled();
    expect(items(id)).toEqual(originalItems);
  } finally {
    finishClose();
  }
  expect(await send).toBeNull();
  expect(starts).toHaveLength(2);
  const resumeOpts = starts[1].opts;
  expect(resumeOpts).toMatchObject({ resume: true, sessionId: originalNativeId });
  expect(last().sent).toEqual(['second prompt']);
  expect(items(id).slice(0, originalItems.length)).toEqual(originalItems);
  const seqs = items(id).map(item => item.seq);
  expect(seqs).toEqual([...originalSeqs, nextSeq, nextSeq + 1]);
  expect(strip(items(id).slice(-2))).toEqual([
    { kind: 'notice', code: 'resumed' }, { kind: 'user', text: 'second prompt' },
  ]);
});

test('reopen ignores a late live permission change cancelled by end', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m, { model: 'a', permissionMode: 'ask' });
  const s = f.last();
  s.init(id);
  const { workspaceId } = lastState(id);
  expect(lastState(id)).toMatchObject({ live: true, permissionMode: 'ask' });

  let finishPermission!: () => void;
  const permission = new Promise<void>(resolve => { finishPermission = resolve; });
  s.setModel = vi.fn().mockRejectedValue(new NeedsRestartError());
  s.setPermissionMode = vi.fn().mockReturnValue(permission);
  const changed = m.setConfirmed(id, { model: 'b', permissionMode: 'plan' });
  expect(s.setModel).toHaveBeenCalledWith('b');
  expect(s.setPermissionMode).toHaveBeenCalledWith('plan');
  await Promise.resolve();
  expect(lastState(id)).toMatchObject({ live: false, model: 'b', permissionMode: 'plan' });
  expect(s.closed).toBe(0);

  expect(m.end(id)).toBeNull();
  expect(await changed).toEqual({ error: 'ended' });
  expect(repo.get(id)).toMatchObject({ permissionMode: 'ask' });
  expect(m.reopen(workspaceId!, id)).toEqual({ ok: true, sessionId: id });
  expect(lastState(id)).toMatchObject({ status: 'idle', live: false, permissionMode: 'ask' });

  finishPermission();
  await permission;
  expect(repo.get(id)).toMatchObject({ model: 'b', permissionMode: 'ask', endedAt: null });
  expect(lastState(id)).toMatchObject({ model: 'b', permissionMode: 'ask' });
});

test('the first send after history reopen checks current liveness and requires confirmation before spawning', async () => {
  const fake = fakeAdapter();
  const snapshot = claudeExternal();
  const checkForeignProcess = vi.fn<NonNullable<SessionManagerOptions['checkForeignProcess']>>().mockResolvedValue(false);
  const manager = makeManagerWith({ claude: fake.adapter }, undefined, undefined, {
    checkForeignProcess, externalLookup: () => snapshot,
  });
  const id = await created(manager);
  fake.last().init(snapshot.nativeId);
  const workspaceId = lastState(id).workspaceId!;
  expect(manager.end(id)).toBeNull();
  expect(manager.reopen(workspaceId, id)).toEqual({ ok: true, sessionId: id });
  expect(checkForeignProcess).not.toHaveBeenCalled();
  await manager.closeAll();

  const restored = makeManagerWith({ claude: fake.adapter }, undefined, undefined, {
    checkForeignProcess, externalLookup: () => snapshot,
  });
  restored.load();
  snapshot.liveness = 'live';
  expect(await restored.send(id, 'continue')).toMatchObject({ error: 'busy' });
  snapshot.liveness = 'stopped';
  checkForeignProcess.mockResolvedValueOnce(null).mockResolvedValueOnce(true);
  expect(await restored.send(id, 'continue')).toEqual({ error: 'confirm-required' });
  expect(await restored.send(id, 'continue', true)).toMatchObject({ error: 'busy' });
  expect(fake.starts).toHaveLength(1);
  expect(items(id)).not.toContainEqual(expect.objectContaining({ kind: 'user', text: 'continue' }));

  expect(await restored.send(id, 'continue', true)).toBeNull();
  expect(fake.starts).toHaveLength(2);
  expect(fake.starts[1].opts).toMatchObject({ resume: true, sessionId: snapshot.nativeId });
  expect(fake.last().sent).toEqual(['continue']);
});

test('restarting a reopened session rechecks the transcript and end cancels a pending check', async () => {
  const fake = fakeAdapter();
  const snapshot = claudeExternal();
  let release!: (foreign: boolean) => void;
  const checkForeignProcess = vi.fn((_nativeId: string, signal: AbortSignal) => new Promise<boolean>(resolve => {
    release = resolve;
    signal.addEventListener('abort', () => resolve(false), { once: true });
  }));
  const manager = makeManagerWith({ claude: fake.adapter }, undefined, undefined, {
    checkForeignProcess, externalLookup: () => snapshot,
  });
  const id = await created(manager);
  fake.last().init(snapshot.nativeId);
  const workspaceId = lastState(id).workspaceId!;
  expect(manager.end(id)).toBeNull();
  expect(manager.reopen(workspaceId, id)).toEqual({ ok: true, sessionId: id });

  const changed = manager.restart(id, true);
  await vi.waitFor(() => expect(checkForeignProcess).toHaveBeenCalledTimes(1));
  expect(manager.send(id, 'racing prompt')).toBe('busy');
  snapshot.mtime++;
  release(false);
  expect(await changed).toMatchObject({ error: 'busy' });

  const cancelled = manager.restart(id, true);
  await vi.waitFor(() => expect(checkForeignProcess).toHaveBeenCalledTimes(2));
  expect(manager.end(id)).toBeNull();
  expect(checkForeignProcess.mock.calls[1][1].aborted).toBe(true);
  expect(await cancelled).toEqual({ error: 'ended' });
  expect(fake.starts).toHaveLength(1);
});

test.each(['claude', 'codex', 'agy'] as const)('%s history resume ignores its own older transcript activity across reload', async provider => {
  const fake = fakeAdapter(provider === 'claude' ? {} : { provider, capabilities: PICKS_ID });
  const liveness = provider === 'claude' ? 'uncertain' : 'live';
  const snapshot = claudeExternal({ provider, liveness });
  const checkForeignProcess = vi.fn().mockResolvedValue(false);
  const options = { externalLookup: () => snapshot, checkForeignProcess };
  const manager = makeManagerWith({ [provider]: fake.adapter }, undefined, undefined, options);
  const id = await created(manager, { provider });
  fake.last().init(snapshot.nativeId);
  expect(manager.send(id, 'original prompt')).toBeNull();
  expect(fake.last().sent).toEqual(['original prompt']);
  expect(manager.end(id)).toBeNull();
  snapshot.mtime = repo.get(id)!.endedAt! - 1;
  expect(manager.reopen(repo.get(id)!.workspaceId!, id)).toEqual({ ok: true, sessionId: id });
  await manager.closeAll();

  const restored = makeManagerWith({ [provider]: fake.adapter }, undefined, undefined, options);
  restored.load();
  const ownMtime = snapshot.mtime;
  snapshot.mtime += 2;
  expect(await restored.send(id, 'continue')).toMatchObject({ error: provider === 'claude' ? 'confirm-required' : 'busy' });
  snapshot.mtime = ownMtime;
  snapshot.activityUnknown = true;
  snapshot.liveness = 'uncertain';
  expect(await restored.send(id, 'continue')).toEqual({ error: 'confirm-required' });
  delete snapshot.activityUnknown;
  snapshot.liveness = liveness;
  checkForeignProcess.mockResolvedValueOnce(true);
  expect(await restored.send(id, 'continue', true)).toMatchObject({ error: 'busy' });
  expect(fake.starts).toHaveLength(1);
  expect(await restored.send(id, 'continue')).toBeNull();
  expect(fake.starts[1].opts).toMatchObject({ resume: true, sessionId: snapshot.nativeId });
});

test.each([
  '\\\\fixture\\share', '//fixture/share', '\\\\?\\C:\\fixture', '\\\\.\\C:\\fixture', '//?/C:/fixture', '//./C:/fixture',
  '\\??\\UNC\\fixture\\share', '\\??\\C:\\fixture', '/??/C:/fixture',
])(
  'transcript cwd %s is unavailable for hand-off and resume without filesystem access', async unsafe => {
    const snapshot = { ...claudeExternal(), cwd: unsafe };
    const claude = fakeAdapter();
    const codex = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
    const readDiff = vi.fn(async () => null);
    const manager = makeManagerWith({ claude: claude.adapter, codex: codex.adapter }, undefined, undefined, {
      externalLookup: () => snapshot, checkForeignProcess: async () => false, readDiff,
    });
    const stat = vi.spyOn(workspacePaths, 'existingWorkspacePath');
    try {
      expect(manager.handoffExternal(snapshot.targetId, 'codex')).toBe('invalid-cwd');
      expect(await manager.resumeExternal(snapshot.targetId)).toEqual({ ok: false, error: 'invalid-cwd' });
      expect(stat).not.toHaveBeenCalled();
      expect(readDiff).not.toHaveBeenCalled();
      expect(codex.starts).toHaveLength(0);
      expect(claude.starts).toHaveLength(0);
    } finally {
      stat.mockRestore();
    }
  },
);

test('invalid cwd', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const file = join(dir, 'file.txt');
  writeFileSync(file, 'x');
  for (const bad of [join(dir, 'missing'), file, 'relative/dir']) {
    expect(await m.create({ ...base, cwd: bad })).toEqual({ ok: false, error: 'invalid-cwd' });
  }
  expect(f.starts).toHaveLength(0);
  expect(repo.open()).toEqual([]);
});

test('create validates, stores and starts in the normalized workspace path', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const input = `${cwd}${sep}missing${sep}..${sep}`;
  const result = await m.create({ ...base, cwd: input });

  expect(result).toMatchObject({ ok: true });
  expect(f.starts[0].opts.cwd).toBe(cwd);
  const [workspace] = workspaces.list();
  expect(workspace.path).toBe(cwd);
  expect(repo.open()[0]).toMatchObject({ cwd, workspaceId: workspace.id });
});

test('create leaves workspaces unchanged when session insertion fails', async () => {
  const { adapter, starts } = fakeAdapter();
  const workspaceChanged = vi.fn();
  const m = makeManagerWith({ claude: adapter }, undefined, workspaceChanged);
  vi.spyOn(repo, 'insert').mockImplementationOnce(() => { throw new Error('insert failed'); });

  expect(await m.create({ ...base, cwd })).toEqual({ ok: false, error: 'spawn-failed' });
  expect(starts).toEqual([]);
  expect(repo.open()).toEqual([]);
  expect(workspaces.list()).toEqual([]);
  expect(workspaceChanged).not.toHaveBeenCalled();
});

test('create leaves an archived workspace unchanged when startup throws', async () => {
  const { adapter } = fakeAdapter();
  vi.spyOn(adapter, 'start').mockImplementationOnce((opts, onEvent) => {
    onEvent({ type: 'init', nativeId: opts.sessionId!, model: null, models: [] });
    throw new Error('start failed');
  });
  const workspace = workspaces.upsert(existingWorkspacePath(cwd)!, clock);
  workspaces.archive(workspace.id);
  const before = workspaces.list();
  const workspaceChanged = vi.fn();
  const m = makeManagerWith({ claude: adapter }, undefined, workspaceChanged);

  expect(await m.create({ ...base, cwd })).toEqual({ ok: false, error: 'spawn-failed', detail: 'start failed' });
  expect(repo.open()).toEqual([]);
  expect(m.list()).toEqual([]);
  expect(workspaces.list()).toEqual(before);
  expect(workspaceChanged).not.toHaveBeenCalled();
  expect(published).toEqual([]);
});

test('create rolls back the workspace and closes the process if the session link fails', async () => {
  db.raw().exec(`CREATE TRIGGER reject_workspace_link BEFORE UPDATE OF workspace_id ON controlled_sessions
    BEGIN SELECT RAISE(ABORT, 'link failed'); END`);
  const f = fakeAdapter();
  const workspaceChanged = vi.fn();
  const m = makeManagerWith({ claude: f.adapter }, undefined, workspaceChanged);

  expect(await m.create({ ...base, cwd })).toMatchObject({ ok: false, error: 'spawn-failed' });
  expect(f.last().closed).toBe(1);
  expect(repo.open()).toEqual([]);
  expect(workspaces.list()).toEqual([]);
  expect(workspaceChanged).not.toHaveBeenCalled();
  expect(published).toEqual([]);
});

test('create publishes the workspace before a synchronous init publishes the linked session', async () => {
  const { adapter } = fakeAdapter();
  const start = adapter.start;
  vi.spyOn(adapter, 'start').mockImplementationOnce((opts, onEvent) => {
    const session = start(opts, onEvent);
    onEvent({ type: 'init', nativeId: opts.sessionId!, model: null, models: [] });
    return session;
  });
  const workspaceChanged = vi.fn(() => published.length);
  const id = await created(makeManagerWith({ claude: adapter }, undefined, workspaceChanged));
  const [workspace] = workspaces.list();
  expect(workspaceChanged).toHaveBeenCalledOnce();
  expect(workspaceChanged).toHaveReturnedWith(0);
  expect(published.length).toBeGreaterThan(0);
  expect(published.every(session => session.workspaceId === workspace.id)).toBe(true);
  expect(repo.open()[0]).toMatchObject({ id, workspaceId: workspace.id });
});

test('create reactivates an archived workspace and persists its link', async () => {
  const workspace = workspaces.upsert(existingWorkspacePath(cwd)!, clock);
  workspaces.rename(workspace.id, 'Renamed');
  expect(workspaces.archive(workspace.id)).toBe('archived');

  const id = await created(makeManager(fakeAdapter().adapter));
  expect(repo.open().find(record => record.id === id)?.workspaceId).toBe(workspace.id);
  expect(lastState(id).workspaceId).toBe(workspace.id);
  expect(workspaces.list()).toEqual([
    { ...workspace, name: 'Renamed', archived: false, lastUsedAt: expect.any(Number) },
  ]);
  expect(workspaces.get(workspace.id)!.lastUsedAt).toBeGreaterThan(workspace.lastUsedAt);
});

test('claude not found', async () => {
  expect(await makeManager(null).create({ ...base, cwd })).toEqual({ ok: false, error: 'cli-not-found', detail: 'claude' });
  expect(await makeManager(() => null).create({ ...base, cwd })).toEqual({ ok: false, error: 'cli-not-found', detail: 'claude' });
  expect(repo.open()).toEqual([]);
});

test('an effort outside the adapter list is rejected without spawning', async () => {
  const f = fakeAdapter();
  expect(await makeManager(f.adapter).create({ ...base, cwd, effort: 'turbo' })).toEqual({ ok: false, error: 'invalid-input' });
  expect(f.starts).toHaveLength(0);
});

test('a throwing adapter.start is spawn-failed and leaves no record', async () => {
  const adapter: ProviderAdapter = { provider: 'claude', efforts: [], capabilities: CLAUDE_CAPS, start: () => { throw new Error('bad model'); } };
  expect(await makeManager(adapter).create({ ...base, cwd })).toEqual({ ok: false, error: 'spawn-failed', detail: 'bad model' });
  expect(repo.open()).toEqual([]);
});

test('send appends a user item and goes running', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  const text = 'Merhaba dünya 👋 ' + 'x'.repeat(80);
  expect(m.send(id, text)).toBeNull();
  expect(f.last().sent).toEqual([text]);
  expect(strip(items(id))).toEqual([{ kind: 'user', text }]);
  expect(chats.at(-1)).toMatchObject({ sessionId: id, items: [{ kind: 'user', text, seq: 0 }] });
  expect(lastState(id)).toMatchObject({ status: 'running', title: text.slice(0, 60) });
  expect(repo.open()[0].title).toBe(text.slice(0, 60));
  // the CLI queues a message sent during a turn
  expect(m.send(id, 'again')).toBeNull();
  expect(f.last().sent).toEqual([text, 'again']);
  expect(strip(items(id)).at(-1)).toEqual({ kind: 'user', text: 'again' });
  expect(lastState(id).status).toBe('running');
  expect(m.send('nope', 'x')).toBe('unknown-session');
  f.last().emit({ type: 'turn.end', ok: true, interrupted: false, durationMs: 5, costUsd: 0.1 });
  // 'again' is still queued in the CLI
  expect(lastState(id)).toMatchObject({ status: 'running', costUsd: 0.1 });
  f.last().emit({ type: 'turn.end', ok: true, interrupted: false, durationMs: 5, costUsd: 0.25 });
  expect(lastState(id)).toMatchObject({ status: 'idle', costUsd: 0.25 });
  expect(m.send(id, 'second')).toBeNull();
  expect(repo.open()[0].title).toBe(text.slice(0, 60));
});

test('deltas are coalesced to one per 50 ms', async () => {
  vi.useFakeTimers();
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'hi');
  const s = f.last();
  s.emit({ type: 'delta', text: 'Mer' });
  s.emit({ type: 'delta', text: 'ha' });
  s.emit({ type: 'delta', text: 'ba' });
  expect(deltas).toEqual([]);
  vi.advanceTimersByTime(49);
  expect(deltas).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(deltas).toEqual([{ sessionId: id, text: 'Merhaba' }]);
  s.emit({ type: 'delta', text: ' 🌍' });
  vi.advanceTimersByTime(50);
  expect(deltas.map(d => d.text)).toEqual(['Merhaba', 'Merhaba 🌍']);
  s.emit({ type: 'delta', text: '!' });
  s.emit({ type: 'assistant', text: 'Merhaba 🌍!' });
  expect(deltas.map(d => d.text)).toEqual(['Merhaba', 'Merhaba 🌍', '']);
  vi.advanceTimersByTime(200);
  expect(deltas).toHaveLength(3);
  expect(strip(items(id)).at(-1)).toEqual({ kind: 'assistant', text: 'Merhaba 🌍!' });
  // deltas are never persisted
  expect(items(id).filter(i => i.kind === 'assistant')).toHaveLength(1);
});

test('approval → waiting → approve → running', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'list files');
  f.last().ask('req-1', 'Bash', { command: 'ls -la' });
  expect(lastState(id)).toMatchObject({ status: 'waiting' });
  expect(lastState(id).pending).toEqual([{
    id: 'req-1', sessionId: id, tool: 'Bash', kind: 'tool', summary: 'ls -la',
    detail: JSON.stringify({ command: 'ls -la' }, null, 2), canAllowSession: false, createdAt: expect.any(Number),
  }]);
  expect(m.approve(id, 'req-1', { decision: 'allow' })).toBeNull();
  expect(f.last().responses).toEqual([{ id: 'req-1', answer: { decision: 'allow' } }]);
  expect(lastState(id)).toMatchObject({ status: 'running', pending: [] });
  expect(strip(items(id)).at(-1)).toEqual({ kind: 'approval', approvalId: 'req-1', tool: 'Bash', summary: 'ls -la', decision: 'allow' });
  // a second answer to the same id is ignored
  expect(m.approve(id, 'req-1', { decision: 'deny' })).toBeNull();
  expect(f.last().responses).toHaveLength(1);
  expect(items(id).filter(i => i.kind === 'approval')).toHaveLength(1);
});

test('an answer that does not fit the approval kind keeps it pending', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  f.last().ask('req-1', 'Write', { file_path: 'a.txt', content: 'x' });
  expect(m.approve(id, 'req-1', { decision: 'answer', answers: { q: 'a' } })).toBe('invalid-input');
  expect(lastState(id)).toMatchObject({ status: 'waiting' });
  expect(lastState(id).pending).toHaveLength(1);
  expect(f.last().responses).toEqual([]);
});

test('approval summary and detail per tool, detail capped', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  const s = f.last();
  s.ask('e', 'Edit', { file_path: 'C:/w/a.ts', old_string: 'one\ntwo\nthree', new_string: 'one\nTWO\nthree' });
  s.ask('w', 'Write', { file_path: 'C:/w/b.ts', content: Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n') });
  s.ask('p', 'ExitPlanMode', { plan: '# Plan\n- step' });
  s.ask('q', 'AskUserQuestion', { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] });
  s.ask('big', 'Other', { blob: 'y'.repeat(40_000) });
  s.ask('mx', 'MultiEdit', { file_path: 'C:/w/c.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] });
  const pending = Object.fromEntries(lastState(id).pending.map(p => [p.id, p]));
  expect(pending.e.summary).toBe('C:/w/a.ts');
  expect(pending.e.detail).toContain('-two');
  expect(pending.e.detail).toContain('+TWO');
  expect(pending.e.detail).toContain(' one');
  expect(pending.w.summary).toBe('C:/w/b.ts');
  expect(pending.w.detail.split('\n')).toHaveLength(200);
  expect(pending.w.detail.startsWith('line 0\n')).toBe(true);
  expect(pending.p).toMatchObject({ kind: 'plan', summary: 'ExitPlanMode', detail: '# Plan\n- step' });
  expect(pending.q).toMatchObject({ kind: 'question', detail: JSON.stringify([{ question: 'Which?', options: [{ label: 'A' }] }], null, 2) });
  expect(pending.big.summary).toBe('Other');
  expect(pending.big.detail).toHaveLength(16_000);
  expect(pending.mx.detail).toContain('-a');
  expect(pending.mx.detail).toContain('+d');
});

test('persisted text fields are capped at 16 000 chars with truncated', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  const long = 'é'.repeat(15_999) + '😀' + 'z'.repeat(100);
  m.send(id, long);
  f.last().emit({ type: 'assistant', text: long });
  f.last().emit({ type: 'tool.call', toolUseId: 't1', name: 'Bash', input: { command: 'echo' } });
  f.last().emit({ type: 'tool.result', toolUseId: 't1', ok: true, text: 'r'.repeat(20_000) });
  f.last().emit({ type: 'assistant', text: 'short' });
  const [user, assistant, tool, result, short] = items(id);
  expect(f.last().sent).toEqual([long]); // the CLI gets the full text
  expect(user).toMatchObject({ kind: 'user', truncated: true });
  expect((user as { text: string }).text.length).toBeLessThanOrEqual(16_000);
  expect(assistant).toMatchObject({ kind: 'assistant', truncated: true });
  // never ends in half a surrogate pair
  const a = (assistant as { text: string }).text;
  expect(a.length).toBe(15_999);
  expect(tool).toEqual(expect.objectContaining({ kind: 'tool', toolUseId: 't1', name: 'Bash', summary: 'echo' }));
  expect(result).toMatchObject({ kind: 'toolResult', ok: true, truncated: true });
  expect((result as { text: string }).text).toHaveLength(16_000);
  expect(short).not.toHaveProperty('truncated');
});

test('exit cancels pending approvals and records notice', async () => {
  vi.useFakeTimers();
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  f.last().emit({ type: 'delta', text: 'part' });
  f.last().ask('req-1', 'Write', { file_path: 'a.txt', content: 'x' });
  f.last().emit({ type: 'exit', code: 1, stderrTail: 'boom çöp' });
  const tail = strip(items(id)).slice(-2);
  expect(tail[0]).toEqual({ kind: 'approval', approvalId: 'req-1', tool: 'Write', summary: 'a.txt', decision: 'cancelled' });
  expect(tail[1]).toMatchObject({ kind: 'notice', code: 'exited' });
  expect(JSON.parse((tail[1] as { detail: string }).detail)).toEqual({ code: 1, stderr: 'boom çöp' });
  expect(lastState(id)).toMatchObject({ status: 'error', live: false, pending: [] });
  expect(deltas).toEqual([{ sessionId: id, text: '' }]);
  vi.advanceTimersByTime(100);
  expect(deltas).toHaveLength(1);
  expect(m.approve(id, 'req-1', { decision: 'allow' })).toBeNull();
  expect(f.last().responses).toEqual([]);
  // Restart resumes with --resume
  expect(m.restart(id)).toBeNull();
  expect(f.starts).toHaveLength(2);
  expect(f.starts[1].opts).toMatchObject({ resume: true, sessionId: id });
  expect(strip(items(id)).at(-1)).toEqual({ kind: 'notice', code: 'resumed' });
  expect(lastState(id)).toMatchObject({ status: 'starting', live: true });
});

test('a clean exit while idle keeps the session idle and not live', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  f.last().emit({ type: 'exit', code: 0, stderrTail: '' });
  expect(lastState(id)).toMatchObject({ status: 'idle', live: false });
});

test('an exit before init with no code is recorded as spawnFailed', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().emit({ type: 'exit', code: null, stderrTail: 'spawn ENOENT' });
  expect(strip(items(id))).toEqual([{ kind: 'notice', code: 'spawnFailed', detail: JSON.stringify({ code: null, stderr: 'spawn ENOENT' }) }]);
  expect(lastState(id)).toMatchObject({ status: 'error', live: false });
});

test('turn.end cancels approvals the adapter dropped and goes idle', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  f.last().ask('req-1', 'Write', { file_path: 'a.txt', content: 'x' });
  f.last().emit({ type: 'turn.end', ok: false, interrupted: true, durationMs: 9, costUsd: null });
  expect(strip(items(id)).slice(-2)).toEqual([
    { kind: 'approval', approvalId: 'req-1', tool: 'Write', summary: 'a.txt', decision: 'cancelled' },
    { kind: 'turn', ok: false, interrupted: true, durationMs: 9, costUsd: null },
  ]);
  expect(lastState(id)).toMatchObject({ status: 'idle', pending: [], live: true });
});

test('interrupt is forwarded only while running or waiting', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  expect(m.interrupt(id)).toBeNull(); // starting
  f.last().init(id);
  expect(m.interrupt(id)).toBeNull(); // idle
  expect(f.last().interrupts).toBe(0);
  m.send(id, 'go');
  expect(m.interrupt(id)).toBeNull();
  expect(f.last().interrupts).toBe(1);
  f.last().ask('r', 'Write', { file_path: 'a', content: '' });
  expect(m.interrupt(id)).toBeNull();
  expect(f.last().interrupts).toBe(2);
  expect(m.interrupt('nope')).toBe('unknown-session');
});

test('load() restores open sessions as idle and not live; send resumes with resume:true and a resumed notice', async () => {
  const f = fakeAdapter();
  const first = makeManager(f.adapter);
  const id = await created(first, { model: 'opus', effort: 'low' });
  f.last().init(id);
  first.send(id, 'one');
  await first.closeAll();
  expect(repo.open()).toHaveLength(1); // closeAll does not end sessions

  const f2 = fakeAdapter();
  const m = makeManager(f2.adapter);
  m.load();
  expect(m.list()).toEqual([expect.objectContaining({ id, status: 'idle', live: false, pending: [], model: 'opus', effort: 'low', title: 'one' })]);
  expect(f2.starts).toHaveLength(0);
  expect(m.send(id, 'two')).toBeNull();
  expect(f2.starts).toHaveLength(1);
  expect(f2.starts[0].opts).toEqual({ cwd, model: 'opus', effort: 'low', permissionMode: 'ask', sessionId: id, resume: true });
  expect(f2.last().sent).toEqual(['two']);
  const after = strip(items(id));
  expect(after.slice(-2)).toEqual([{ kind: 'notice', code: 'resumed' }, { kind: 'user', text: 'two' }]);
  expect(lastState(id)).toMatchObject({ status: 'running', live: true });
  // init after the send leaves the running status alone
  f2.last().init(id);
  expect(lastState(id).status).toBe('running');
});

test('a resume while the closing process is still alive waits for its exit', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  let release!: () => void;
  const s0 = f.last();
  s0.close = () => { s0.closed++; return new Promise<void>(r => { release = () => { s0.emit({ type: 'exit', code: 0, stderrTail: '' }); r(); }; }); };
  expect(m.set(id, { effort: 'high' })).toBeNull();
  expect(s0.closed).toBe(1);
  expect(m.send(id, 'hello')).toBeNull();
  expect(f.starts).toHaveLength(1); // not before the old process is gone
  expect(lastState(id)).toMatchObject({ status: 'running', live: true });
  release();
  await vi.waitFor(() => expect(f.starts).toHaveLength(2));
  // no message reached the first process: no transcript exists yet, so it starts fresh (--session-id)
  expect(f.starts[1].opts).toMatchObject({ resume: false, sessionId: id, effort: 'high' });
  expect(f.last().sent).toEqual(['hello']);
});

test('forked native id is recorded', async () => {
  const f = fakeAdapter();
  const first = makeManager(f.adapter);
  const id = await created(first);
  await first.closeAll();
  const f2 = fakeAdapter();
  const m = makeManager(f2.adapter);
  m.load();
  m.send(id, 'hi');
  const forked = '11111111-2222-4333-8444-555555555555';
  f2.last().init(id);
  f2.last().init(forked);
  expect(repo.open()[0].nativeId).toBe(forked);
  expect(lastState(id).nativeId).toBe(forked);
  expect(strip(items(id)).at(-1)).toEqual({ kind: 'notice', code: 'forked' });
  expect(items(id).filter(i => i.kind === 'notice' && i.code === 'forked')).toHaveLength(1);
  f2.last().emit({ type: 'exit', code: 0, stderrTail: '' });
  m.send(id, 'again');
  expect(f2.starts[1].opts).toMatchObject({ resume: true, sessionId: forked });
});

test('end marks ended_at and excludes the session from the next load()', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  f.last().ask('r', 'Write', { file_path: 'a', content: '' });
  expect(m.end(id)).toBeNull();
  expect(f.last().closed).toBe(1);
  expect(lastState(id)).toMatchObject({ status: 'ended', live: false, pending: [], endedAt: expect.any(Number) });
  expect(strip(items(id)).at(-1)).toMatchObject({ kind: 'approval', decision: 'cancelled' });
  expect(repo.open()).toEqual([]);
  expect(m.send(id, 'x')).toBe('ended');
  expect(m.restart(id)).toBe('ended');
  expect(m.set(id, { model: 'opus' })).toBe('ended');
  expect(m.end(id)).toBe('ended');
  const next = makeManager(fakeAdapter().adapter);
  next.load();
  expect(next.list()).toEqual([]);
});

test('effort change while running is rejected as busy', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  expect(m.set(id, { effort: 'high' })).toBe('busy');
  f.last().ask('r', 'Write', { file_path: 'a', content: '' });
  expect(m.set(id, { effort: 'high', model: 'opus' })).toBe('busy');
  expect(f.last().models).toEqual([]);
  expect(repo.open()[0].effort).toBeNull();
  expect(m.set(id, { effort: 'turbo' })).toBe('invalid-input');
});

test('effort change while idle closes the process and resumes lazily with the new effort', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  expect(m.set(id, { effort: 'max' })).toBeNull();
  expect(f.last().closed).toBe(1);
  expect(lastState(id)).toMatchObject({ status: 'idle', live: false, effort: 'max' });
  expect(repo.open()[0].effort).toBe('max');
  expect(items(id).filter(i => i.kind === 'notice' && i.code === 'exited')).toEqual([]);
  m.send(id, 'go');
  await vi.waitFor(() => expect(f.starts).toHaveLength(2));
  expect(f.starts[1].opts).toMatchObject({ resume: false, sessionId: id, effort: 'max' });
});

test('model and permission mode go to the live process, or only to the record when not live', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  expect(m.set(id, { model: 'sonnet', permissionMode: 'plan' })).toBeNull();
  expect(f.last().models).toEqual(['sonnet']);
  expect(f.last().modes).toEqual(['plan']);
  expect(repo.open()[0]).toMatchObject({ model: 'sonnet', permissionMode: 'plan' });
  expect(lastState(id)).toMatchObject({ model: 'sonnet', permissionMode: 'plan', status: 'running' });
  f.last().emit({ type: 'exit', code: 0, stderrTail: '' });
  expect(m.set(id, { model: 'opus', permissionMode: 'bypass' })).toBeNull();
  expect(f.starts).toHaveLength(1);
  expect(repo.open()[0]).toMatchObject({ model: 'opus', permissionMode: 'bypass' });
});

test('closeAll closes every live session without ending it and ignores late events', async () => {
  vi.useFakeTimers();
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const a = await created(m);
  const b = await created(m);
  f.starts[0].session.init(a);
  m.send(a, 'go');
  f.starts[0].session.emit({ type: 'delta', text: 'x' });
  await m.closeAll();
  expect(f.starts.map(s => s.session.closed)).toEqual([1, 1]);
  expect(repo.open().map(r => r.id).sort()).toEqual([a, b].sort());
  const before = items(a).length;
  f.starts[0].session.emit({ type: 'assistant', text: 'late' });
  vi.advanceTimersByTime(100);
  expect(items(a)).toHaveLength(before);
  expect(deltas.filter(d => d.text === 'x')).toEqual([]);
  expect(m.send(a, 'after')).toBe('spawn-failed');
});

test('a listener that throws never breaks the manager', async () => {
  const f = fakeAdapter();
  const m = new SessionManager({
    repo, adapters: { claude: f.adapter, codex: null, agy: null }, now: () => ++clock,
    workspaces, workspaceChanged: () => { throw new Error('workspaceChanged'); },
    publish: () => { throw new Error('publish'); }, chat: () => { throw new Error('chat'); }, delta: () => {},
    log: () => {},
  });
  managers.push(m);
  const r = await m.create({ ...base, cwd });
  expect(r.ok).toBe(true);
  const id = (r as { sessionId: string }).sessionId;
  expect(() => f.last().init(id)).not.toThrow();
  expect(m.send(id, 'go')).toBeNull();
  expect(m.list()[0].status).toBe('running');
});

// ---- review fixes ----

test('send while waiting keeps waiting; activity after turn.end means the CLI runs a queued message', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'one');
  f.last().ask('req-1', 'Bash', { command: 'ls' });
  expect(m.send(id, 'two')).toBeNull();
  expect(f.last().sent).toEqual(['one', 'two']);
  expect(lastState(id)).toMatchObject({ status: 'waiting', pending: [expect.objectContaining({ id: 'req-1' })] });
  f.last().emit({ type: 'turn.end', ok: true, interrupted: false, durationMs: 1, costUsd: null });
  // 'two' is still queued: the session stays running
  expect(lastState(id).status).toBe('running');
  f.last().emit({ type: 'turn.end', ok: true, interrupted: false, durationMs: 1, costUsd: null });
  expect(lastState(id).status).toBe('idle');
  f.last().emit({ type: 'tool.call', toolUseId: 't1', name: 'Bash', input: { command: 'pwd' } });
  expect(lastState(id).status).toBe('running');
});

test('a restart whose resume fails leaves error, not a stuck running state', async () => {
  const f = fakeAdapter();
  let available = true;
  const m = makeManager(() => (available ? f.adapter : null));
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  available = false;
  expect(m.restart(id)).toBe('cli-not-found');
  expect(lastState(id)).toMatchObject({ status: 'error', live: false });
  expect(m.set(id, { effort: 'high' })).toBeNull();
  expect(m.send(id, 'x')).toBe('cli-not-found');
  available = true;
  expect(m.send(id, 'y')).toBeNull();
  await vi.waitFor(() => expect(f.starts).toHaveLength(2));
  expect(f.last().sent).toEqual(['y']);
});

test('interrupt during a deferred resume drops the queued prompt and never spawns', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  let release!: () => void;
  const s0 = f.last();
  s0.close = () => { s0.closed++; return new Promise<void>(r => { release = () => { s0.emit({ type: 'exit', code: 0, stderrTail: '' }); r(); }; }); };
  m.set(id, { effort: 'high' });
  m.send(id, 'hello');
  expect(m.interrupt(id)).toBeNull();
  expect(lastState(id)).toMatchObject({ status: 'idle', live: false });
  release();
  await new Promise(r => setTimeout(r, 20));
  expect(f.starts).toHaveLength(1);
  expect(m.send(id, 'again')).toBeNull();
  expect(f.starts).toHaveLength(2);
  expect(f.last().sent).toEqual(['again']);
});

test('streaming text is capped and stops flushing once capped', async () => {
  vi.useFakeTimers();
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  f.last().emit({ type: 'delta', text: 'a'.repeat(TEXT_CAP - 10) });
  f.last().emit({ type: 'delta', text: 'b'.repeat(100) });
  expect(m.currentDelta(id).length).toBeLessThanOrEqual(TEXT_CAP);
  vi.advanceTimersByTime(50);
  expect(deltas).toHaveLength(1);
  expect(deltas[0].text.length).toBeLessThanOrEqual(TEXT_CAP);
  f.last().emit({ type: 'delta', text: 'c'.repeat(100) });
  vi.advanceTimersByTime(50);
  expect(deltas).toHaveLength(1);
  expect(m.currentDelta('nope')).toBe('');
});

test('the resolved init model is exposed without changing the requested model', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id, null);
  expect(lastState(id)).toMatchObject({ model: null, resolvedModel: null });
  f.last().init(id, 'claude-opus-9');
  expect(lastState(id)).toMatchObject({ model: null, resolvedModel: 'claude-opus-9' });
  expect(repo.open()[0].model).toBeNull();
  f.last().init(id, null); // a later init without a model keeps the known one
  expect(lastState(id).resolvedModel).toBe('claude-opus-9');
  m.set(id, { model: 'haiku' });
  expect(lastState(id)).toMatchObject({ model: 'haiku', resolvedModel: null });
});

test('a failing database write while detaching still closes every process', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const a = await created(m);
  const b = await created(m);
  for (const [i, id] of [a, b].entries()) {
    f.starts[i].session.init(id);
    m.send(id, 'go');
    f.starts[i].session.ask(`r${i}`, 'Bash', { command: 'ls' });
  }
  repo.appendItem = () => { throw new Error('disk I/O error'); };
  await m.closeAll();
  expect(f.starts.map(s => s.session.closed)).toEqual([1, 1]);
});

test('notice details stay valid JSON within the cap', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  const nul = String.fromCharCode(0);
  const stderr = nul.repeat(TEXT_CAP) + '"end"';
  f.last().emit({ type: 'exit', code: 1, stderrTail: stderr });
  const notice = items(id).at(-1) as Extract<ChatItem, { kind: 'notice' }>;
  expect(notice.code).toBe('exited');
  expect(notice.detail!.length).toBeLessThanOrEqual(TEXT_CAP);
  const parsed = JSON.parse(notice.detail!);
  expect(parsed.code).toBe(1);
  expect(parsed.stderr.endsWith('"end"')).toBe(true);
});

test('a rejected live model or mode change is reverted', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m, { permissionMode: 'bypass' });
  f.last().init(id);
  f.last().setModel = async () => { throw new Error('timeout'); };
  f.last().setPermissionMode = async () => { throw new Error('timeout'); };
  expect(m.set(id, { model: 'opus', permissionMode: 'ask' })).toBeNull();
  expect(lastState(id)).toMatchObject({ model: 'opus', permissionMode: 'ask' });
  await vi.waitFor(() => expect(lastState(id)).toMatchObject({ model: null, permissionMode: 'bypass' }));
  expect(repo.open()[0]).toMatchObject({ model: null, permissionMode: 'bypass' });
});

test('after closeAll every call is refused without touching the database', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  f.last().ask('r', 'Bash', { command: 'ls' });
  await m.closeAll();
  const writes = vi.fn(() => { throw new Error('closed db'); });
  repo.update = writes;
  repo.appendItem = writes;
  expect(m.set(id, { model: 'opus' })).toBe('ended');
  expect(m.end(id)).toBe('ended');
  expect(m.approve(id, 'r', { decision: 'allow' })).toBe('ended');
  expect(m.interrupt(id)).toBe('ended');
  expect(m.send(id, 'x')).toBe('spawn-failed');
  expect(m.restart(id)).toBe('spawn-failed');
  expect(writes).not.toHaveBeenCalled();
});

test('an exit emitted synchronously inside start is not overwritten by the dead process', async () => {
  const sessions: FakeSession[] = [];
  const adapter: ProviderAdapter = {
    provider: 'claude', efforts: [], capabilities: CLAUDE_CAPS,
    start(_opts, onEvent) {
      const s = new FakeSession(onEvent);
      sessions.push(s);
      s.emit({ type: 'exit', code: null, stderrTail: 'ENOENT' });
      return s;
    },
  };
  const m = makeManager(adapter);
  const id = await created(m);
  expect(lastState(id)).toMatchObject({ status: 'error', live: false });
  expect(strip(items(id))).toEqual([{ kind: 'notice', code: 'spawnFailed', detail: JSON.stringify({ code: null, stderr: 'ENOENT' }) }]);
  expect(sessions[0].closed).toBe(1);
  expect(m.send(id, 'hi')).toBe('spawn-failed');
  expect(lastState(id)).toMatchObject({ status: 'error', live: false });
  expect(sessions[1].sent).toEqual([]);
});

test('a throwing start leaves no record and no items', async () => {
  const adapter: ProviderAdapter = { provider: 'claude', efforts: [], capabilities: CLAUDE_CAPS, start: () => { throw new Error('bad'); } };
  const m = makeManager(adapter);
  expect(await m.create({ ...base, cwd })).toMatchObject({ ok: false, error: 'spawn-failed' });
  expect(m.list()).toEqual([]);
  expect(repo.open()).toEqual([]);
});

test('resume checks the cwd and records resumed only after a successful start', async () => {
  const f = fakeAdapter();
  const first = makeManager(f.adapter);
  const id = await created(first);
  await first.closeAll();
  let fail = true;
  const adapter: ProviderAdapter = {
    provider: 'claude', efforts: [], capabilities: CLAUDE_CAPS,
    start(opts, onEvent) { if (fail) throw new Error('bad'); return f.adapter.start(opts, onEvent); },
  };
  const m = makeManager(adapter);
  m.load();
  const before = items(id).length;
  expect(m.send(id, 'hi')).toBe('spawn-failed');
  expect(strip(items(id).slice(before)).map(i => i.kind === 'notice' ? i.code : i.kind)).toEqual(['spawnFailed']);
  rmSync(cwd, { recursive: true, force: true });
  fail = false;
  const n = items(id).length;
  expect(m.send(id, 'hi')).toBe('invalid-cwd');
  expect(m.restart(id)).toBe('invalid-cwd');
  expect(items(id)).toHaveLength(n);
  expect(lastState(id)).toMatchObject({ status: 'error', live: false });
});

// ---- review fixes, batch A ----

const turnEnd = (s: FakeSession, interrupted = false) =>
  s.emit({ type: 'turn.end', ok: !interrupted, interrupted, durationMs: 1, costUsd: null });

test('A1: before any user message a restart starts fresh with --session-id and no resumed notice', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  expect(m.restart(id)).toBeNull();
  await vi.waitFor(() => expect(f.starts).toHaveLength(2));
  expect(f.starts[1].opts).toMatchObject({ resume: false, sessionId: id });
  expect(items(id).filter(i => i.kind === 'notice' && i.code === 'resumed')).toEqual([]);
  f.last().init(id);
  m.send(id, 'hello');
  turnEnd(f.last());
  f.last().emit({ type: 'exit', code: 0, stderrTail: '' });
  expect(m.send(id, 'again')).toBeNull();
  expect(f.starts[2].opts).toMatchObject({ resume: true, sessionId: id });
});

test('A1: a loaded session starts fresh until its history has a user message', async () => {
  const f = fakeAdapter();
  const first = makeManager(f.adapter);
  const a = await created(first);
  const b = await created(first);
  f.starts[1].session.init(b);
  first.send(b, 'hi');
  await first.closeAll();
  const f2 = fakeAdapter();
  const m = makeManager(f2.adapter);
  m.load();
  expect(m.send(a, 'one')).toBeNull();
  expect(m.send(b, 'two')).toBeNull();
  expect(f2.starts.map(s => [s.opts.sessionId, s.opts.resume])).toEqual([[a, false], [b, true]]);
});

test('A2: a CLI-initiated mode change updates the record, the database and the published state', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m, { permissionMode: 'plan' });
  f.last().init(id);
  m.send(id, 'plan it');
  f.last().emit({ type: 'mode', permissionMode: 'ask' });
  expect(lastState(id).permissionMode).toBe('ask');
  expect(repo.open()[0].permissionMode).toBe('ask');
  // switching back to plan is a real change again
  expect(m.set(id, { permissionMode: 'plan' })).toBeNull();
  expect(f.last().modes).toEqual(['plan']);
  // the same mode reported again changes nothing
  const count = published.length;
  f.last().emit({ type: 'mode', permissionMode: 'plan' });
  expect(published).toHaveLength(count);
});

test('A2: a mode event during a live mode change does not override it; a failure reverts to the CLI mode', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  let fail!: (error: Error) => void;
  f.last().setPermissionMode = () => new Promise<void>((_resolve, reject) => { fail = reject; });
  const done = m.setConfirmed(id, { permissionMode: 'acceptEdits' });
  f.last().emit({ type: 'mode', permissionMode: 'plan' });
  expect(lastState(id).permissionMode).toBe('acceptEdits');
  fail(new Error('rejected'));
  expect(await done).toEqual({ detail: 'rejected' });
  expect(lastState(id).permissionMode).toBe('plan');
  expect(repo.open()[0].permissionMode).toBe('plan');
});

test('A3: a send to a process that exited unreported restarts it and delivers the prompt', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s0 = f.last();
  s0.init(id);
  m.send(id, 'one');
  turnEnd(s0);
  s0.dead = true;
  expect(m.send(id, 'two')).toBeNull();
  expect(s0.closed).toBe(1);
  expect(lastState(id)).toMatchObject({ status: 'running', live: true });
  await vi.waitFor(() => expect(f.starts).toHaveLength(2));
  expect(f.starts[1].opts).toMatchObject({ resume: true, sessionId: id });
  expect(f.last().sent).toEqual(['two']);
  expect(strip(items(id)).slice(-2)).toEqual([{ kind: 'notice', code: 'resumed' }, { kind: 'user', text: 'two' }]);
  expect(items(id).filter(i => i.kind === 'user')).toHaveLength(2);
});

test('A4: a queued prompt keeps the session running: interrupt is forwarded and effort changes are busy', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s = f.last();
  s.init(id);
  m.send(id, 'one');
  m.send(id, 'two');
  turnEnd(s);
  expect(lastState(id).status).toBe('running');
  expect(m.set(id, { effort: 'high' })).toBe('busy');
  expect(s.closed).toBe(0);
  expect(await m.interruptConfirmed(id)).toBeNull();
  expect(s.interrupts).toBe(1);
  // the confirmed interrupt drops the queued prompt: the interrupted turn's end makes the session idle
  expect(lastState(id).status).toBe('running');
  turnEnd(s, true);
  expect(lastState(id).status).toBe('idle');
});

test('A4: an exit resets the queue count', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'one');
  m.send(id, 'two');
  f.last().emit({ type: 'exit', code: 1, stderrTail: '' });
  expect(m.send(id, 'three')).toBeNull();
  turnEnd(f.last());
  expect(lastState(id).status).toBe('idle');
});

test('A7: a failing database write in the exit handler still leaves error and not live', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  f.last().ask('r', 'Bash', { command: 'ls' });
  repo.appendItem = () => { throw new Error('disk I/O error'); };
  f.last().emit({ type: 'exit', code: 1, stderrTail: '' });
  expect(lastState(id)).toMatchObject({ status: 'error', live: false, pending: [] });
});

test('A7: a failing database write on turn.end still goes idle', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  repo.appendItem = () => { throw new Error('disk I/O error'); };
  turnEnd(f.last());
  expect(lastState(id).status).toBe('idle');
});

test('A7: a failing database write in approve still answers and leaves waiting', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  f.last().ask('r', 'Bash', { command: 'ls' });
  repo.appendItem = () => { throw new Error('disk I/O error'); };
  expect(m.approve(id, 'r', { decision: 'allow' })).toBeNull();
  expect(f.last().responses).toEqual([{ id: 'r', answer: { decision: 'allow' } }]);
  expect(lastState(id)).toMatchObject({ status: 'running', pending: [] });
});

test('A7: a deferred resume records resumed before the queued user item and still sends on a failing write', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s0 = f.last();
  s0.init(id);
  m.send(id, 'one');
  turnEnd(s0);
  let release!: () => void;
  s0.close = () => { s0.closed++; return new Promise<void>(r => { release = () => { s0.emit({ type: 'exit', code: 0, stderrTail: '' }); r(); }; }); };
  m.set(id, { effort: 'high' });
  expect(m.send(id, 'hello')).toBeNull();
  release();
  await vi.waitFor(() => expect(f.starts).toHaveLength(2));
  expect(f.starts[1].opts).toMatchObject({ resume: true, effort: 'high' });
  expect(strip(items(id)).slice(-2)).toEqual([{ kind: 'notice', code: 'resumed' }, { kind: 'user', text: 'hello' }]);
  // the same with a failing database: the prompt still reaches the CLI
  const s1 = f.last();
  s1.close = () => { s1.closed++; return new Promise<void>(r => { release = () => { s1.emit({ type: 'exit', code: 0, stderrTail: '' }); r(); }; }); };
  turnEnd(s1);
  m.set(id, { effort: 'low' });
  m.send(id, 'again');
  repo.appendItem = () => { throw new Error('disk I/O error'); };
  release();
  await vi.waitFor(() => expect(f.starts).toHaveLength(3));
  expect(f.last().sent).toEqual(['again']);
  expect(lastState(id)).toMatchObject({ status: 'running', live: true });
});

test('A8: allowSession without session suggestions is answered and recorded as allow; allow on a question is invalid', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  f.last().ask('w', 'Write', { file_path: 'a.txt', content: 'x' }, false);
  expect(m.approve(id, 'w', { decision: 'allowSession' })).toBeNull();
  expect(f.last().responses).toEqual([{ id: 'w', answer: { decision: 'allow' } }]);
  expect(strip(items(id)).at(-1)).toMatchObject({ kind: 'approval', approvalId: 'w', decision: 'allow' });
  f.last().ask('s', 'Write', { file_path: 'b.txt', content: 'x' }, true);
  expect(m.approve(id, 's', { decision: 'allowSession' })).toBeNull();
  expect(strip(items(id)).at(-1)).toMatchObject({ kind: 'approval', approvalId: 's', decision: 'allowSession' });
  f.last().ask('q', 'AskUserQuestion', { questions: [] });
  expect(m.approve(id, 'q', { decision: 'allow' })).toBe('invalid-input');
  expect(m.approve(id, 'q', { decision: 'allowSession' })).toBe('invalid-input');
  expect(lastState(id).pending.map(p => p.id)).toEqual(['q']);
  expect(m.approve(id, 'q', { decision: 'deny' })).toBeNull();
  expect(lastState(id).pending).toEqual([]);
});

test('A9: set persists before touching the process; a failed write changes nothing live', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  repo.update = () => { throw new Error('disk I/O error'); };
  expect(() => m.set(id, { model: 'opus', permissionMode: 'plan' })).toThrow('disk I/O error');
  expect(() => m.set(id, { effort: 'high' })).toThrow('disk I/O error');
  expect(f.last().models).toEqual([]);
  expect(f.last().modes).toEqual([]);
  expect(f.last().closed).toBe(0);
  expect(m.list()[0]).toMatchObject({ model: null, permissionMode: 'ask', effort: null, live: true });
});

test('A9: a rejected live change reverts to the last confirmed value and is reported', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  const calls: { resolve: () => void; reject: (e: Error) => void }[] = [];
  f.last().setModel = () => new Promise<void>((resolve, reject) => { calls.push({ resolve, reject }); });
  const p1 = m.setConfirmed(id, { model: 'haiku' });
  const p2 = m.setConfirmed(id, { model: 'opus' });
  const p3 = m.setConfirmed(id, { model: 'sonnet' });
  calls[0].resolve();
  expect(await p1).toBeNull();
  calls[1].reject(new Error('bad opus'));
  expect(await p2).toBeNull(); // superseded by sonnet: nothing to undo
  calls[2].reject(new Error('bad sonnet'));
  expect(await p3).toEqual({ detail: 'bad sonnet' });
  expect(lastState(id).model).toBe('haiku');
  expect(repo.open()[0].model).toBe('haiku');
  expect(await m.setConfirmed('nope', { model: 'x' })).toEqual({ error: 'unknown-session' });
});

test('A10: interruptConfirmed reports a rejected interrupt', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  m.send(id, 'go');
  f.last().interrupt = async () => { throw new Error('claude control request interrupt timed out'); };
  expect(await m.interruptConfirmed(id)).toEqual({ detail: 'claude control request interrupt timed out' });
  f.last().interrupt = async () => {};
  expect(await m.interruptConfirmed(id)).toBeNull();
  expect(await m.interruptConfirmed('nope')).toEqual({ error: 'unknown-session' });
  // a rejection after the process is gone is not an error: the turn died with it
  let fail!: (e: Error) => void;
  f.last().interrupt = () => new Promise<void>((_r, reject) => { fail = reject; });
  const pending = m.interruptConfirmed(id);
  f.last().emit({ type: 'exit', code: 1, stderrTail: '' });
  fail(new Error('claude process exited'));
  expect(await pending).toBeNull();
});

test('A13: PowerShell approvals are summarized by their command', () => {
  expect(approvalSummary('PowerShell', { command: 'Get-ChildItem -Force' })).toBe('Get-ChildItem -Force');
  expect(approvalSummary('PowerShell', {})).toBe('PowerShell');
});

// ---- review fixes, batch A round 2 ----

/** Replaces close() with one that resolves (after emitting exit) only when the returned function is called. */
function holdClose(s: FakeSession): () => void {
  let release: () => void = () => {};
  s.close = () => {
    s.closed++;
    return new Promise<void>(r => { release = () => { s.emit({ type: 'exit', code: 0, stderrTail: '' }); r(); }; });
  };
  return () => release();
}

test('A1r2: a prompt dropped before it reached the CLI is recorded as undelivered and does not start a conversation', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().init(id);
  const release = holdClose(f.last());
  m.set(id, { effort: 'high' });
  expect(m.send(id, 'hi')).toBeNull(); // waits in the outbox for the old process to exit
  expect(m.interrupt(id)).toBeNull(); // drops it
  expect(strip(items(id))).toEqual([{ kind: 'user', text: 'hi', undelivered: true }]);
  release();
  await new Promise(r => setTimeout(r, 10));
  expect(m.send(id, 'again')).toBeNull();
  expect(f.starts[1].opts).toMatchObject({ resume: false, sessionId: id });
  // 'again' reached the CLI: a fresh manager reading the history resumes
  await m.closeAll();
  const f2 = fakeAdapter();
  const m2 = makeManager(f2.adapter);
  m2.load();
  expect(m2.send(id, 'third')).toBeNull();
  expect(f2.starts[0].opts).toMatchObject({ resume: true });
});

test('A1r2: a loaded session whose only user items are undelivered starts fresh', async () => {
  const f = fakeAdapter();
  const first = makeManager(f.adapter);
  const id = await created(first);
  f.last().init(id);
  const release = holdClose(f.last());
  first.set(id, { effort: 'high' });
  first.send(id, 'hi');
  const closing = first.closeAll();
  release();
  await closing;
  expect(strip(items(id))).toEqual([{ kind: 'user', text: 'hi', undelivered: true }]);
  const f2 = fakeAdapter();
  const m = makeManager(f2.adapter);
  m.load();
  expect(m.send(id, 'two')).toBeNull();
  expect(f2.starts[0].opts).toMatchObject({ resume: false, sessionId: id });
});

test('A3r2: a send to a dead process whose replacement cannot start records nothing and reports the error', async () => {
  const f = fakeAdapter();
  let available = true;
  const m = makeManager(() => (available ? f.adapter : null));
  const id = await created(m);
  const s0 = f.last();
  s0.init(id);
  m.send(id, 'one');
  turnEnd(s0);
  s0.dead = true;
  available = false;
  const before = items(id).length;
  expect(m.send(id, 'two')).toBe('cli-not-found');
  expect(items(id)).toHaveLength(before);
  expect(lastState(id)).toMatchObject({ status: 'error', live: false });
});

test('A3r2: a replacement that is dead as well is spawn-failed with no user item', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s0 = f.last();
  s0.init(id);
  m.send(id, 'one');
  turnEnd(s0);
  s0.dead = true;
  // a synchronous close failure leaves nothing to wait for: the replacement starts at once
  s0.close = () => { s0.closed++; throw new Error('close failed'); };
  f.ctl.deadNext = true;
  expect(m.send(id, 'two')).toBe('spawn-failed');
  expect(f.starts).toHaveLength(2);
  expect(f.starts[1].session.closed).toBe(1);
  expect(items(id).filter(i => i.kind === 'user').map(i => (i as { text: string }).text)).toEqual(['one']);
  expect(lastState(id)).toMatchObject({ status: 'error', live: false });
});

test('A4r2: a failed interrupt keeps the queued prompt counted', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s = f.last();
  s.init(id);
  m.send(id, 'one');
  m.send(id, 'two');
  s.interrupt = async () => { throw new Error('claude control request interrupt timed out'); };
  expect(await m.interruptConfirmed(id)).toEqual({ detail: 'claude control request interrupt timed out' });
  turnEnd(s);
  expect(lastState(id).status).toBe('running');
  expect(m.set(id, { effort: 'high' })).toBe('busy');
  turnEnd(s);
  expect(lastState(id).status).toBe('idle');
});

test('A4r2: a prompt sent after a confirmed interrupt stays running past the aborted result', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s = f.last();
  s.init(id);
  m.send(id, 'one');
  expect(await m.interruptConfirmed(id)).toBeNull();
  m.send(id, 'two');
  turnEnd(s, true); // the aborted result of 'one'
  expect(lastState(id).status).toBe('running');
  turnEnd(s);
  expect(lastState(id).status).toBe('idle');
});

test('A4r2: a prompt sent while the interrupt is in flight stays running past the aborted result', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s = f.last();
  s.init(id);
  m.send(id, 'one');
  let done!: () => void;
  s.interrupt = () => new Promise<void>(r => { done = r; });
  const pending = m.interruptConfirmed(id);
  m.send(id, 'two');
  done();
  expect(await pending).toBeNull();
  turnEnd(s, true);
  expect(lastState(id).status).toBe('running');
  turnEnd(s);
  expect(lastState(id).status).toBe('idle');
});

test('A4r2: an aborted result read before the interrupt answer settles still ends the run once it settles', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s = f.last();
  s.init(id);
  m.send(id, 'one');
  m.send(id, 'two');
  let done!: () => void;
  s.interrupt = () => new Promise<void>(r => { done = r; });
  const pending = m.interruptConfirmed(id);
  // control_response and the aborted result in one stdout chunk: the result is handled first
  done();
  turnEnd(s, true);
  expect(lastState(id).status).toBe('running');
  expect(await pending).toBeNull();
  expect(lastState(id).status).toBe('idle');
});

test('A9r2: an older rejected change does not revert a newer one with the same value', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s = f.last();
  s.init(id);
  const modes: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const models: { resolve: () => void; reject: (e: Error) => void }[] = [];
  s.setPermissionMode = () => new Promise<void>((resolve, reject) => { modes.push({ resolve, reject }); });
  s.setModel = () => new Promise<void>((resolve, reject) => { models.push({ resolve, reject }); });
  const p1 = m.setConfirmed(id, { permissionMode: 'plan', model: 'b' });
  const p2 = m.setConfirmed(id, { permissionMode: 'acceptEdits', model: 'c' });
  const p3 = m.setConfirmed(id, { permissionMode: 'plan', model: 'b' });
  modes[0].reject(new Error('busy'));
  models[0].reject(new Error('busy'));
  expect(await p1).toBeNull(); // superseded
  modes[1].resolve(); models[1].resolve();
  modes[2].resolve(); models[2].resolve();
  expect(await p2).toBeNull();
  expect(await p3).toBeNull();
  expect(lastState(id)).toMatchObject({ permissionMode: 'plan', model: 'b' });
  expect(repo.open()[0]).toMatchObject({ permissionMode: 'plan', model: 'b' });
});

test('A2/A9r2: a CLI mode report read after our change was answered wins', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s = f.last();
  s.init(id);
  let done!: () => void;
  s.setPermissionMode = mode => new Promise<void>(r => {
    // like the adapter: the answer is reported as a mode event in wire order, the promise settles later
    done = () => { s.emit({ type: 'mode', permissionMode: mode }); r(); };
  });
  const p = m.setConfirmed(id, { permissionMode: 'plan' });
  // control_response and a later system/status in one stdout chunk
  done();
  s.emit({ type: 'mode', permissionMode: 'acceptEdits' });
  expect(await p).toBeNull();
  expect(lastState(id).permissionMode).toBe('acceptEdits');
  expect(repo.open()[0].permissionMode).toBe('acceptEdits');
});

test('A4r2: a second confirmed interrupt with no result since the first ends a miscounted run', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s = f.last();
  s.init(id);
  m.send(id, 'one');
  m.send(id, 'two');
  turnEnd(s); // the CLI answered both prompts with one result: one turn too many is counted
  expect(lastState(id).status).toBe('running');
  expect(await m.interruptConfirmed(id)).toBeNull(); // nothing to abort: no result follows
  expect(lastState(id).status).toBe('running');
  expect(await m.interruptConfirmed(id)).toBeNull();
  expect(lastState(id).status).toBe('idle');
});

// ---- phase 3: provider-neutral core ----

test('codex-like create stores native id from first init without forked notice', async () => {
  const f = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID, efforts: ['low', 'high'] });
  const m = makeManagerWith({ codex: f.adapter });
  const id = await created(m, { provider: 'codex' });
  expect(f.starts[0].opts).toEqual({ cwd, model: null, effort: null, permissionMode: 'ask', sessionId: null, resume: false });
  expect(repo.open()[0]).toMatchObject({ id, provider: 'codex', nativeId: '' });
  expect(lastState(id)).toMatchObject({ provider: 'codex', nativeId: '', status: 'starting', capabilities: PICKS_ID, efforts: ['low', 'high'] });
  f.last().emit({ type: 'init', nativeId: 'thread-1', model: 'gpt', models: [], efforts: ['medium'] });
  expect(repo.open()[0].nativeId).toBe('thread-1');
  expect(lastState(id)).toMatchObject({ nativeId: 'thread-1', status: 'idle', efforts: ['medium'] });
  expect(items(id).filter(i => i.kind === 'notice')).toEqual([]);

  // no message reached the CLI: the next start is a fresh one and its id is adopted silently
  f.last().emit({ type: 'exit', code: 0, stderrTail: '' });
  expect(m.send(id, 'hi')).toBeNull();
  expect(f.starts[1].opts).toMatchObject({ sessionId: null, resume: false });
  f.last().init('thread-2');
  expect(repo.open()[0].nativeId).toBe('thread-2');
  expect(lastState(id).nativeId).toBe('thread-2');
  // a message reached the CLI: resume the stored thread
  f.last().emit({ type: 'exit', code: 0, stderrTail: '' });
  expect(m.send(id, 'again')).toBeNull();
  expect(f.starts[2].opts).toMatchObject({ sessionId: 'thread-2', resume: true });
  f.last().init('thread-2');
  // a known id that changes is a fork
  f.last().init('thread-3');
  expect(repo.open()[0].nativeId).toBe('thread-3');
  expect(items(id).flatMap(i => (i.kind === 'notice' ? [i.code] : []))).toEqual(['exited', 'exited', 'resumed', 'forked']);
});

test('load ends records without native id', async () => {
  const rec = (id: string, nativeId: string) => ({
    id, provider: 'codex' as const, nativeId, cwd, model: null, effort: null, permissionMode: 'ask' as const,
    parentId: null, title: 't', createdAt: 50, updatedAt: 50, endedAt: null,
    workspaceId: null, handoffSourceSessionId: null,
  });
  const broken = '00000000-0000-4000-8000-000000000001';
  const fine = '00000000-0000-4000-8000-000000000002';
  repo.insert(rec(broken, ''));
  repo.insert(rec(fine, 'thread-9'));
  const m = makeManagerWith({ codex: fakeAdapter({ provider: 'codex', capabilities: PICKS_ID }).adapter });
  m.load();
  expect(m.list().map(s => s.id)).toEqual([fine]);
  expect(m.has(broken)).toBe(false);
  expect(repo.open().map(r => r.id)).toEqual([fine]);
  expect(strip(items(broken))).toEqual([{ kind: 'notice', code: 'spawnFailed' }]);
  // a second load does not touch it again
  m.load();
  expect(items(broken)).toHaveLength(1);
});

test('unsupported permission mode is rejected', async () => {
  const f = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const m = makeManagerWith({ codex: f.adapter });
  expect(await m.create({ ...base, provider: 'codex', cwd, permissionMode: 'acceptEdits' })).toEqual({ ok: false, error: 'unsupported' });
  expect(f.starts).toHaveLength(0);
  expect(repo.open()).toEqual([]);
  const id = await created(m, { provider: 'codex' });
  f.last().init('thread-1');
  expect(m.set(id, { permissionMode: 'plan' })).toBe('unsupported');
  expect(await m.setConfirmed(id, { permissionMode: 'acceptEdits', model: 'x' })).toEqual({ error: 'unsupported' });
  expect(f.last().modes).toEqual([]);
  expect(f.last().models).toEqual([]);
  expect(repo.open()[0]).toMatchObject({ permissionMode: 'ask', model: null });
  expect(await m.setConfirmed(id, { permissionMode: 'bypass' })).toBeNull();
  expect(f.last().modes).toEqual(['bypass']);
});

test('liveEffort uses setEffort, otherwise close-and-resume', async () => {
  const live: ProviderCapabilities = {
    ...PICKS_ID, permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'], liveEffort: true, livePermissionMode: false, allowSession: false,
  };
  const f = fakeAdapter({ provider: 'agy', capabilities: live, efforts: ['low', 'high'] });
  const m = makeManagerWith({ agy: f.adapter });
  const id = await created(m, { provider: 'agy', effort: 'low' });
  const s = f.last();
  s.init('conv-1');
  m.send(id, 'go');
  // live: applied while a turn runs, the process stays
  expect(await m.setConfirmed(id, { effort: 'high' })).toBeNull();
  expect(s.efforts).toEqual(['high']);
  expect(s.closed).toBe(0);
  expect(lastState(id)).toMatchObject({ effort: 'high', status: 'running', live: true });
  expect(repo.open()[0].effort).toBe('high');
  // a rejected live change reverts
  s.setEffort = async () => { throw new Error('nope'); };
  expect(await m.setConfirmed(id, { effort: 'low' })).toEqual({ detail: 'nope' });
  expect(lastState(id).effort).toBe('high');
  expect(repo.open()[0].effort).toBe('high');
  expect(m.set(id, { effort: 'max' })).toBe('invalid-input');
  // permission mode without livePermissionMode: busy while running, else close and resume lazily
  expect(m.set(id, { permissionMode: 'plan' })).toBe('busy');
  expect(repo.open()[0].permissionMode).toBe('ask');
  turnEnd(s);
  expect(await m.setConfirmed(id, { permissionMode: 'plan' })).toBeNull();
  expect(s.modes).toEqual([]);
  expect(s.closed).toBe(1);
  expect(lastState(id)).toMatchObject({ permissionMode: 'plan', status: 'idle', live: false });
  m.send(id, 'next');
  await vi.waitFor(() => expect(f.starts).toHaveLength(2));
  expect(f.starts[1].opts).toMatchObject({ permissionMode: 'plan', effort: 'high', sessionId: 'conv-1', resume: true });

  // without liveEffort: close and resume lazily with the new effort (phase 2 path)
  const c = fakeAdapter();
  const m2 = makeManager(c.adapter);
  const id2 = await created(m2);
  c.last().init(id2);
  expect(await m2.setConfirmed(id2, { effort: 'max' })).toBeNull();
  expect(c.last().efforts).toEqual([]);
  expect(c.last().closed).toBe(1);
  expect(lastState(id2)).toMatchObject({ effort: 'max', live: false });
});

test('approval.cancelled records cancelled and ignores a late approve', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s = f.last();
  s.init(id);
  m.send(id, 'go');
  s.ask('r1', 'Write', { file_path: 'a.txt', content: 'x' });
  s.ask('r2', 'Write', { file_path: 'b.txt', content: 'y' });
  s.emit({ type: 'approval.cancelled', id: 'r1' });
  expect(lastState(id)).toMatchObject({ status: 'waiting', pending: [expect.objectContaining({ id: 'r2' })] });
  expect(strip(items(id)).at(-1)).toEqual({ kind: 'approval', approvalId: 'r1', tool: 'Write', summary: 'a.txt', decision: 'cancelled' });
  s.emit({ type: 'approval.cancelled', id: 'r2' });
  expect(lastState(id)).toMatchObject({ status: 'running', pending: [] });
  const count = items(id).length;
  // unknown and repeated cancels change nothing
  s.emit({ type: 'approval.cancelled', id: 'r2' });
  s.emit({ type: 'approval.cancelled', id: 'nope' });
  expect(m.approve(id, 'r1', { decision: 'allow' })).toBe('invalid-input');
  expect(m.approve(id, 'r2', { decision: 'deny' })).toBe('invalid-input');
  expect(s.responses).toEqual([]);
  expect(items(id)).toHaveLength(count);
});

test('NeedsRestartError keeps the value and resumes lazily', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m, { model: 'opus' });
  const s = f.last();
  s.init(id);
  s.setPermissionMode = async () => { throw new NeedsRestartError('restart'); };
  // while a turn runs: busy, the record keeps its value and the process stays
  m.send(id, 'go');
  expect(await m.setConfirmed(id, { permissionMode: 'bypass' })).toEqual({ error: 'busy' });
  expect(lastState(id)).toMatchObject({ permissionMode: 'ask', status: 'running', live: true });
  expect(repo.open()[0].permissionMode).toBe('ask');
  expect(s.closed).toBe(0);
  turnEnd(s);
  // idle: not a failure, the process is closed and the next send resumes with the new value
  expect(await m.setConfirmed(id, { permissionMode: 'bypass' })).toBeNull();
  expect(s.closed).toBe(1);
  expect(lastState(id)).toMatchObject({ permissionMode: 'bypass', status: 'idle', live: false });
  expect(repo.open()[0].permissionMode).toBe('bypass');
  expect(items(id).filter(i => i.kind === 'notice' && i.code === 'exited')).toEqual([]);
  m.send(id, 'next');
  await vi.waitFor(() => expect(f.starts).toHaveLength(2));
  expect(f.starts[1].opts).toMatchObject({ permissionMode: 'bypass', model: 'opus', resume: true, sessionId: id });
  // the same for a live model change
  const s2 = f.last();
  s2.init(id);
  turnEnd(s2);
  s2.setModel = async () => { throw new NeedsRestartError('restart'); };
  expect(await m.setConfirmed(id, { model: 'sonnet' })).toBeNull();
  expect(s2.closed).toBe(1);
  expect(lastState(id)).toMatchObject({ model: 'sonnet', live: false });
});

test('usage updates tokens', async () => {
  vi.useFakeTimers();
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s = f.last();
  s.init(id);
  expect(lastState(id)).toMatchObject({ tokens: null, contextWindow: null });
  const before = published.length;
  s.emit({ type: 'usage', totalTokens: 100, contextWindow: 200_000 });
  s.emit({ type: 'usage', totalTokens: 250, contextWindow: null });
  expect(published.length).toBe(before);
  await vi.advanceTimersByTimeAsync(60);
  expect(published.length).toBe(before + 1);
  expect(lastState(id)).toMatchObject({ tokens: 250, contextWindow: null });
  // another publish in between carries the values and cancels the timer
  s.emit({ type: 'usage', totalTokens: 300, contextWindow: 1000 });
  m.send(id, 'go');
  const after = published.length;
  expect(lastState(id)).toMatchObject({ tokens: 300, contextWindow: 1000 });
  await vi.advanceTimersByTimeAsync(60);
  expect(published.length).toBe(after);
});

test('resumeFailed sets error', async () => {
  const f = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const first = makeManagerWith({ codex: f.adapter });
  const id = await created(first, { provider: 'codex' });
  f.last().init('thread-1');
  first.send(id, 'one');
  await first.closeAll();

  const f2 = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const m = makeManagerWith({ codex: f2.adapter });
  m.load();
  expect(m.send(id, 'two')).toBeNull();
  expect(f2.starts[0].opts).toMatchObject({ sessionId: 'thread-1', resume: true });
  const s = f2.last();
  s.emit({ type: 'notice', code: 'versionMismatch', detail: '0.173.0' });
  expect(lastState(id).status).toBe('running');
  s.emit({ type: 'notice', code: 'resumeFailed', detail: 'no rollout found for thread id thread-1' });
  expect(lastState(id)).toMatchObject({ status: 'error', live: false });
  expect(s.closed).toBe(1);
  expect(strip(items(id)).filter(i => i.kind === 'notice')).toEqual([
    { kind: 'notice', code: 'resumed' },
    { kind: 'notice', code: 'versionMismatch', detail: '0.173.0' },
    { kind: 'notice', code: 'resumeFailed', detail: 'no rollout found for thread id thread-1' },
  ]);
  expect(m.end(id)).toBeNull();
  expect(repo.open()).toEqual([]);
});

test('cli-not-found names the provider', async () => {
  const m = makeManagerWith({});
  expect(await m.create({ ...base, provider: 'codex', cwd })).toEqual({ ok: false, error: 'cli-not-found', detail: 'codex' });
  expect(await m.create({ ...base, provider: 'agy', cwd })).toEqual({ ok: false, error: 'cli-not-found', detail: 'agy' });
  // an adapter registered for another provider is never used
  const wrong = makeManagerWith({ agy: fakeAdapter({ provider: 'codex', capabilities: PICKS_ID }).adapter });
  expect(await wrong.create({ ...base, provider: 'agy', cwd })).toEqual({ ok: false, error: 'cli-not-found', detail: 'agy' });
  expect(repo.open()).toEqual([]);
  expect(m.providerOf('nope')).toBeNull();
});

const agyCaps: ProviderCapabilities = { ...CLAUDE_CAPS, chooseSessionId: false, liveEffort: true, allowSession: false };
async function agySession(log?: (msg: string) => void) {
  const f = fakeAdapter({ provider: 'agy', capabilities: agyCaps });
  const m = makeManagerWith({ agy: f.adapter }, log);
  const id = await created(m, { provider: 'agy' });
  const s = f.last();
  s.init('thread-1');
  return { f, m, id, s };
}

test('a busy bypass request does not overwrite an earlier live mode request', async () => {
  const { m, id, s } = await agySession();
  m.send(id, 'go');
  let planDone!: () => void;
  s.setPermissionMode = mode => {
    if (mode === 'bypass') throw new NeedsRestartError();
    return new Promise(resolve => { planDone = resolve; });
  };
  const plan = m.setConfirmed(id, { permissionMode: 'plan' });
  expect(await m.setConfirmed(id, { permissionMode: 'bypass' })).toEqual({ error: 'busy' });
  expect(repo.open()[0].permissionMode).toBe('plan');
  planDone();
  expect(await plan).toBeNull();
  s.emit({ type: 'exit', code: 1, stderrTail: '' });
  expect(m.list()[0].permissionMode).toBe('plan');
});

test('a fresh start clears the abandoned thread before a pre-init crash', async () => {
  const { f, m, id, s } = await agySession();
  s.emit({ type: 'exit', code: 0, stderrTail: '' });
  expect(m.send(id, 'new')).toBeNull();
  expect(f.last().sent).toEqual(['new']);
  f.last().emit({ type: 'exit', code: null, stderrTail: 'crashed' });
  expect(repo.open()[0].nativeId).toBe('');
  expect(m.list()[0].nativeId).toBe('');
  expect(m.send(id, 'retry')).toBeNull();
  expect(f.starts[2].opts).toMatchObject({ resume: false, sessionId: null });
});

test.each([false, true])('live effort is passed to a deferred start (queued prompt %s)', async queued => {
  const { f, m, id, s } = await agySession();
  const release = holdClose(s);
  try {
    expect(m.restart(id)).toBeNull();
    if (queued) expect(m.send(id, 'queued')).toBeNull();
    expect(await m.setConfirmed(id, { effort: 'high' })).toBeNull();
    expect(m.list()[0]).toMatchObject({ live: true, status: queued ? 'running' : 'starting' });
  } finally { release(); }
  await vi.waitFor(() => expect(f.starts).toHaveLength(2));
  expect(f.starts[1].opts.effort).toBe('high');
  expect(f.last().sent).toEqual(queued ? ['queued'] : []);
});

test('a synchronous restart is visible to a subsequent set and send in the same stack', async () => {
  const { f, m, id, s } = await agySession();
  s.setPermissionMode = () => { throw new NeedsRestartError(); };
  const changed = m.setConfirmed(id, { permissionMode: 'bypass' });
  const effort = m.setConfirmed(id, { effort: 'high' });
  expect(m.send(id, 'go')).toBeNull();
  expect(s.sent).toEqual([]);
  expect(s.efforts).toEqual([]);
  expect(await changed).toBeNull();
  expect(await effort).toBeNull();
  await vi.waitFor(() => expect(f.last().sent).toEqual(['go']));
  expect(f.starts[1].opts).toMatchObject({ effort: 'high', permissionMode: 'bypass' });
});

test.each(['throw', 'reject'])('restart by %s preserves a sibling failure before the queued send', async kind => {
  const { f, m, id, s } = await agySession();
  let failModel!: (e: Error) => void;
  s.setModel = () => new Promise((_resolve, reject) => { failModel = reject; });
  s.setPermissionMode = () => {
    if (kind === 'throw') throw new NeedsRestartError();
    return Promise.reject(new NeedsRestartError());
  };
  const change = m.setConfirmed(id, { model: 'bad', permissionMode: 'bypass' });
  await Promise.resolve();
  expect(m.send(id, 'next')).toBeNull();
  failModel(new Error('model unavailable'));
  expect(await change).toEqual({ detail: 'model unavailable' });
  expect(s.sent).toEqual([]);
  await vi.waitFor(() => expect(f.starts).toHaveLength(2));
  expect(f.starts[1].opts).toMatchObject({ model: null, permissionMode: 'bypass' });
  expect(repo.open()[0]).toMatchObject({ model: null, permissionMode: 'bypass' });
  expect(f.last().sent).toEqual(['next']);
});

test('failed create releases usage and delta timers without publishing a deleted session', async () => {
  vi.useFakeTimers();
  const f = fakeAdapter();
  f.adapter.start = (_opts, emit) => {
    emit({ type: 'delta', text: 'partial' });
    emit({ type: 'usage', totalTokens: 3, contextWindow: 100 });
    throw new Error('start failed');
  };
  const m = makeManager(f.adapter);
  expect(await m.create({ ...base, cwd })).toMatchObject({ ok: false, error: 'spawn-failed' });
  await m.closeAll();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60);
  expect(published).toEqual([]);
});

test.each([false, true])('cancelled approval ids can be reused (new process %s)', async restart => {
  const { f, m, id, s } = await agySession();
  s.ask('1', 'Write', {});
  s.emit({ type: 'approval.cancelled', id: '1' });
  if (restart) {
    expect(m.restart(id)).toBeNull();
    await vi.waitFor(() => expect(f.starts).toHaveLength(2));
    expect(m.approve(id, '1', { decision: 'allow' })).toBeNull();
    s.emit({ type: 'approval.cancelled', id: '1' });
  }
  f.last().ask('1', 'Write', {});
  expect(m.approve(id, '1', { decision: 'allow' })).toBeNull();
  expect(m.approve(id, '1', { decision: 'allow' })).toBeNull();
  expect(f.last().responses).toHaveLength(1);
  expect(items(id).filter(i => i.kind === 'approval')).toHaveLength(2);
});

test('empty init and an unsuccessful id write still allow silent adoption', async () => {
  const { f, m, id, s } = await agySession();
  s.emit({ type: 'exit', code: 0, stderrTail: '' });
  expect(m.restart(id)).toBeNull();
  f.last().init('');
  vi.spyOn(repo, 'update').mockImplementationOnce(() => { throw new Error('disk busy'); });
  f.last().init('thread-2');
  f.last().init('thread-2');
  expect(repo.open()[0].nativeId).toBe('thread-2');
  expect(items(id).filter(i => i.kind === 'notice' && i.code === 'forked')).toEqual([]);
});

test('a loaded Codex session accepts fallback efforts until init replaces the list', async () => {
  const f = fakeAdapter({ provider: 'codex', capabilities: { ...PICKS_ID, liveEffort: true } });
  const first = makeManagerWith({ codex: f.adapter });
  const id = await created(first, { provider: 'codex' });
  f.last().init('thread-1');
  await first.closeAll();
  const m = makeManagerWith({ codex: f.adapter });
  m.load();
  expect(m.list()[0].efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
  expect(await m.setConfirmed(id, { effort: 'high' })).toBeNull();
  expect(m.restart(id)).toBeNull();
  expect(f.starts[1].opts.effort).toBe('high');
  f.last().emit({ type: 'init', nativeId: 'thread-2', model: null, models: [], efforts: ['low'] });
  expect(m.list()[0].efforts).toEqual(['low']);
  expect(m.set(id, { effort: 'xhigh' })).toBe('invalid-input');
});

test('create with an effort on a provider with no levels is unsupported', async () => {
  const f = fakeAdapter({ provider: 'agy', capabilities: agyCaps, efforts: [] });
  const m = makeManagerWith({ agy: f.adapter });
  expect(await m.create({ ...base, cwd, provider: 'agy', effort: 'high' })).toEqual({ ok: false, error: 'unsupported' });
  expect(f.starts).toHaveLength(0);
  expect(repo.open()).toEqual([]);
});

test('a model advertising no efforts rejects explicit effort including its previously stored value', async () => {
  const { m, id, s } = await agySession();
  expect(await m.setConfirmed(id, { effort: 'high' })).toBeNull();
  s.emit({ type: 'init', nativeId: 'thread-1', model: null, models: [], efforts: [] });
  for (const effort of ['low', 'high']) {
    expect(await m.setConfirmed(id, { effort, model: 'other' })).toEqual({ error: 'unsupported' });
  }
  expect(s.models).toEqual([]);
  expect(s.efforts).toEqual(['high']);
});

test('a provider without session approval leaves allowSession unanswered and pending', async () => {
  const { m, id, s } = await agySession();
  s.ask('1', 'Write', {}, true);
  const before = items(id);
  expect(m.approve(id, '1', { decision: 'allowSession' })).toBe('unsupported');
  expect(s.responses).toEqual([]);
  expect(items(id)).toEqual(before);
  expect(m.list()[0].pending.map(p => p.id)).toEqual(['1']);
  expect(m.approve(id, '1', { decision: 'deny' })).toBeNull();
  expect(s.responses).toHaveLength(1);
});

test('load preserves the single detailed spawn failure on an id-less session', async () => {
  const f = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const first = makeManagerWith({ codex: f.adapter });
  const id = await created(first, { provider: 'codex' });
  f.last().emit({ type: 'exit', code: null, stderrTail: 'start error' });
  await first.closeAll();
  const m = makeManagerWith({});
  m.load();
  expect(repo.open()).toEqual([]);
  expect(strip(items(id))).toEqual([{ kind: 'notice', code: 'spawnFailed', detail: JSON.stringify({ code: null, stderr: 'start error' }) }]);
});

test('fire-and-forget set logs the busy error code', async () => {
  const log = vi.fn();
  const { m, id, s } = await agySession(log);
  s.setPermissionMode = () => { throw new NeedsRestartError(); };
  m.send(id, 'go');
  // Exercise the asynchronous fallback for a live setter whose restart is only known at runtime.
  m.set(id, { permissionMode: 'plan' });
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith('set failed: busy'));
});

test('a rejected sibling cannot survive restart while an older change to its field is pending', async () => {
  const { m, id, s } = await agySession();
  let finishOld!: () => void;
  s.setModel = model => {
    if (model === 'bad') throw new Error('invalid model');
    return new Promise(resolve => { finishOld = resolve; });
  };
  s.setPermissionMode = () => { throw new NeedsRestartError(); };
  const old = m.setConfirmed(id, { model: 'pending' });
  const batch = m.setConfirmed(id, { model: 'bad', permissionMode: 'bypass' });
  expect(await batch).toEqual({ detail: 'invalid model' });
  expect(repo.open()[0].model).toBeNull();
  finishOld();
  expect(await old).toBeNull();
  expect(repo.open()[0].model).toBeNull();
});

test('an exit emitted by one setter prevents dispatch of sibling setters to that process', async () => {
  const { m, id, s } = await agySession();
  s.setModel = async () => { s.emit({ type: 'exit', code: 1, stderrTail: '' }); };
  await m.setConfirmed(id, { model: 'next', effort: 'high' });
  expect(s.efforts).toEqual([]);
  expect(m.list()[0].live).toBe(false);
});

test('a synchronous exit while answering a reused approval id records a single resolution', async () => {
  const { m, id, s } = await agySession();
  s.ask('1', 'Write', {});
  s.emit({ type: 'approval.cancelled', id: '1' });
  s.ask('1', 'Write', {});
  const respond = s.respond.bind(s);
  s.respond = (key, answer) => {
    const written = respond(key, answer);
    s.emit({ type: 'exit', code: 1, stderrTail: '' });
    return written;
  };
  expect(m.approve(id, '1', { decision: 'allow' })).toBeNull();
  expect(m.approve(id, '1', { decision: 'deny' })).toBeNull();
  expect(s.responses).toHaveLength(1);
  expect(items(id).filter(i => i.kind === 'approval').map(i => i.decision)).toEqual(['cancelled', 'allow']);
});

test('shutdown closes a retiring process once even with an unanswered sibling and queued send', async () => {
  const { f, m, id, s } = await agySession();
  let fail!: (error: Error) => void;
  s.setModel = () => new Promise((_resolve, reject) => { fail = reject; });
  s.setPermissionMode = () => { throw new NeedsRestartError(); };
  const change = m.setConfirmed(id, { model: 'pending', permissionMode: 'bypass' });
  expect(m.send(id, 'queued')).toBeNull();
  await m.closeAll();
  fail(new Error('closed'));
  await change;
  expect(s.closed).toBe(1);
  expect(f.starts).toHaveLength(1);
  expect(s.sent).toEqual([]);
  expect(strip(items(id)).at(-1)).toMatchObject({ kind: 'user', undelivered: true });
});

test('a promised restart decision precedes back-to-back settings and prompt writes', async () => {
  const { f, m, id, s } = await agySession();
  let decide!: (error: Error) => void;
  s.setPermissionMode = () => new Promise((_resolve, reject) => { decide = reject; });
  const mode = m.setConfirmed(id, { permissionMode: 'bypass' });
  const effort = m.setConfirmed(id, { effort: 'high' });
  expect(m.send(id, 'go')).toBeNull();
  expect(s.sent).toEqual([]);
  expect(s.efforts).toEqual([]);
  decide(new NeedsRestartError());
  expect(await mode).toBeNull();
  expect(await effort).toBeNull();
  await vi.waitFor(() => expect(f.last().sent).toEqual(['go']));
  expect(f.starts[1].opts).toMatchObject({ permissionMode: 'bypass', effort: 'high' });
});

test('a prompt waiting for an idle live setting can be interrupted before delivery', async () => {
  const { m, id, s } = await agySession();
  let done!: () => void;
  s.setModel = () => new Promise(resolve => { done = resolve; });
  const change = m.setConfirmed(id, { model: 'next' });
  m.send(id, 'queued');
  expect(m.list()[0].status).toBe('running');
  expect(await m.interruptConfirmed(id)).toBeNull();
  done();
  expect(await change).toBeNull();
  expect(s.sent).toEqual([]);
  expect(s.interrupts).toBe(0);
  expect(strip(items(id))).toEqual([{ kind: 'user', text: 'queued', undelivered: true }]);
});

test('a queued prompt that exits inside send is recorded once and leaves the exit status', async () => {
  const { m, id, s } = await agySession();
  let done!: () => void;
  s.setModel = () => new Promise(resolve => { done = resolve; });
  s.send = text => {
    s.sent.push(text);
    s.emit({ type: 'exit', code: 1, stderrTail: 'after write' });
    return true;
  };
  const changed = m.setConfirmed(id, { model: 'next' });
  expect(m.send(id, 'queued')).toBeNull();
  done();
  expect(await changed).toBeNull();
  expect(m.list()[0]).toMatchObject({ status: 'error', live: false });
  expect(strip(items(id)).filter(i => i.kind === 'user')).toEqual([{ kind: 'user', text: 'queued' }]);
});

test('a failed queued write leaves the remaining commands able to finish', async () => {
  const { m, id, s } = await agySession();
  let done!: () => void;
  s.setModel = () => new Promise(resolve => { done = resolve; });
  const changed = m.setConfirmed(id, { model: 'next' });
  s.send = () => { throw new Error('write failed'); };
  expect(m.send(id, 'queued')).toBeNull();
  const effort = m.setConfirmed(id, { effort: 'high' });
  done();
  expect(await changed).toBeNull();
  expect(await effort).toBeNull();
  expect(strip(items(id))).toEqual([
    { kind: 'user', text: 'queued', undelivered: true },
    { kind: 'notice', code: 'sendFailed', detail: 'write failed' },
  ]);
});

test('Claude can send immediately while a live model RPC is outstanding', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  const s = f.last();
  s.init(id);
  let done!: () => void;
  s.setModel = () => new Promise(resolve => { done = resolve; });
  const changed = m.setConfirmed(id, { model: 'next' });
  expect(m.send(id, 'go')).toBeNull();
  expect(s.sent).toEqual(['go']);
  done();
  expect(await changed).toBeNull();
});

test('shutdown rolls back and refuses an unresolved sibling of a restart before closing the database', async () => {
  const { m, id, s } = await agySession();
  let fail!: (error: Error) => void;
  s.setModel = () => new Promise((_resolve, reject) => { fail = reject; });
  s.setPermissionMode = () => { throw new NeedsRestartError(); };
  const result = m.setConfirmed(id, { model: 'unconfirmed', permissionMode: 'bypass' });
  await m.closeAll();
  expect(repo.open()[0]).toMatchObject({ model: null, permissionMode: 'bypass' });
  expect(await result).toEqual({ error: 'ended' });
  fail(new Error('closed'));
});

test('load keeps a detailed spawn failure when an interrupted retry left an undelivered prompt', async () => {
  const f = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  let release!: () => void;
  f.adapter.start = (_opts, emit) => {
    const proc = new FakeSession(emit);
    proc.close = () => new Promise(resolve => { release = resolve; });
    emit({ type: 'exit', code: null, stderrTail: 'failed' });
    return proc;
  };
  const first = makeManagerWith({ codex: f.adapter });
  const id = await created(first, { provider: 'codex' });
  try {
    expect(first.send(id, 'retry')).toBeNull();
    expect(await first.interruptConfirmed(id)).toBeNull();
  } finally { release(); }
  await first.closeAll();
  const m = makeManagerWith({});
  m.load();
  expect(strip(items(id))).toEqual([
    { kind: 'notice', code: 'spawnFailed', detail: JSON.stringify({ code: null, stderr: 'failed' }) },
    { kind: 'user', text: 'retry', undelivered: true },
  ]);
});

test.each(['codex', 'agy'] as const)('%s trailing output after Stop does not create another turn', async provider => {
  const f = fakeAdapter({ provider, capabilities: PICKS_ID });
  const m = makeManagerWith({ [provider]: f.adapter });
  const id = await created(m, { provider });
  const s = f.last();
  s.init('thread');
  m.send(id, 'stop this');
  s.interrupt = async () => {
    s.emit({ type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null });
    s.emit({ type: 'delta', text: 'trailing output' });
  };
  expect(await m.interruptConfirmed(id)).toBeNull();
  expect(lastState(id).status).toBe('idle');
  s.emit({ type: 'assistant', text: 'trailing output' });
  expect(lastState(id).status).toBe('idle');
  expect(strip(items(id))).toContainEqual({ kind: 'assistant', text: 'trailing output' });
});

test.each([0, 2])('unexpected agy exit leaves error with %i queued prompts', async queued => {
  const { m, id, s } = await agySession();
  m.send(id, 'running');
  for (let i = 0; i < queued; i++) m.send(id, 'queued');
  s.emit({ type: 'turn.end', ok: false, interrupted: false, durationMs: null, costUsd: null });
  for (let i = 0; i < queued; i++) {
    s.emit({ type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null });
  }
  s.emit({ type: 'exit', code: 0, stderrTail: '' });
  expect(lastState(id)).toMatchObject({ status: 'error', live: false });
  expect(items(id).filter(item => item.kind === 'turn')).toHaveLength(queued + 1);
});

test('agy command approvals summarize the title or raw command line', () => {
  expect(approvalSummary('execute', { title: 'echo title', rawInput: { CommandLine: 'echo raw' } })).toBe('echo title');
  expect(approvalSummary('run_command', { rawInput: { CommandLine: 'echo raw' } })).toBe('echo raw');
  expect(approvalSummary('run_command', { CommandLine: 'echo raw' })).toBe('echo raw');
});

test('agy edit approvals include file headers and a diff', async () => {
  const { id, s } = await agySession();
  s.ask('edit-request', 'edit', { diff: [{ path: 'src/example.ts', oldText: 'before', newText: 'after' }] });
  expect(lastState(id).pending[0]).toMatchObject({
    summary: 'src/example.ts', detail: '--- src/example.ts\n@@\n-before\n+after',
  });
});

test('Codex edit approvals include all file headers and the reason', async () => {
  const f = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const m = makeManagerWith({ codex: f.adapter });
  const id = await created(m, { provider: 'codex' });
  f.last().ask('edit-request', 'edit', { reason: 'Update fixtures', changes: [
    { path: 'example.ts', diff: '@@\n-old\n+new' }, { path: 'other.ts', diff: '@@\n-added\n+changed' },
  ] });
  expect(lastState(id).pending[0]).toMatchObject({
    summary: 'example.ts', reason: 'Update fixtures',
    detail: '--- example.ts\n@@\n-old\n+new\n--- other.ts\n@@\n-added\n+changed',
  });
});

test.each([{ efforts: ['low'] }, { efforts: [] }])('init clears a stale effort before resuming (%j)', async ({ efforts }) => {
  const { f, m, id, s } = await agySession();
  m.send(id, 'start conversation');
  s.emit({ type: 'turn.end', ok: true, interrupted: false, durationMs: null, costUsd: null });
  expect(await m.setConfirmed(id, { effort: 'high' })).toBeNull();
  s.emit({ type: 'init', nativeId: 'thread-1', model: null, models: [], efforts });
  expect(lastState(id)).toMatchObject({ effort: null, efforts });
  expect(repo.open()[0].effort).toBeNull();
  expect(m.restart(id)).toBeNull();
  await vi.waitFor(() => expect(f.starts[1]?.opts).toMatchObject({ effort: null, resume: true }));
});

test.each([{ permissionMode: 'bypass' }, { model: 'other', permissionMode: 'bypass' }] as const)(
  'a busy agy bypass change applies no fields (%j)', async req => {
    const { m, id, s } = await agySession();
    s.setPermissionMode = async () => { throw new NeedsRestartError(); };
    m.send(id, 'running');
    const update = vi.spyOn(repo, 'update');
    const publicationCount = published.length;
    try {
      expect(await m.setConfirmed(id, req)).toEqual({ error: 'busy' });
      expect(update).not.toHaveBeenCalled();
      expect(published).toHaveLength(publicationCount);
      expect(s.models).toEqual([]);
      expect(repo.open()[0]).toMatchObject({ model: null, permissionMode: 'ask' });
    } finally {
      update.mockRestore();
    }
  },
);

test('reopening the database restores discovered runtime data and validates effort before starting', async () => {
  const f = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const first = makeManagerWith({ codex: f.adapter });
  const id = await created(first, { provider: 'codex' });
  const models = [{ value: 'test-model', label: 'Test Model' }];
  f.last().emit({ type: 'init', nativeId: 'native', model: 'test-model', models, efforts: ['discovered'] });
  f.last().emit({ type: 'turn.end', ok: true, interrupted: false, durationMs: 4, costUsd: 0.05 });
  // Reopen before the coalesced usage publish has had a chance to fire.
  f.last().emit({ type: 'usage', totalTokens: 35, contextWindow: 2048 });
  const reader = openAppDb(join(dir, 'data'));
  try {
    const restored = new SessionManager({
      repo: createSessionRepo(reader), adapters: { codex: f.adapter, agy: null, claude: null },
      workspaces: createWorkspaceRepo(reader), workspaceChanged() {},
      publish() {}, chat() {}, delta() {},
    });
    restored.load();
    expect(restored.list()).toMatchObject([{
      id, live: false, status: 'idle', models, resolvedModel: 'test-model', efforts: ['discovered'],
      tokens: 35, contextWindow: 2048, costUsd: 0.05,
    }]);
    expect(await restored.setConfirmed(id, { effort: 'discovered' })).toBeNull();
    expect(await restored.setConfirmed(id, { effort: 'low' })).toEqual({ error: 'invalid-input' });
    expect(f.starts).toHaveLength(1);
  } finally {
    reader.close();
  }
});

test('a failed queued send publishes the reason and stays undelivered', async () => {
  const f = fakeAdapter({ provider: 'agy', capabilities: PICKS_ID });
  let available = true;
  const m = makeManagerWith({ agy: () => available ? f.adapter : null });
  const id = await created(m, { provider: 'agy' });
  const s = f.last();
  s.init('native');
  let reject!: (error: Error) => void;
  s.setModel = () => new Promise((_resolve, fail) => { reject = fail; });
  const change = m.setConfirmed(id, { model: 'next' });
  expect(m.send(id, 'waiting prompt')).toBeNull();
  expect(items(id)).toEqual([]);
  available = false;
  reject(new NeedsRestartError());
  expect(await change).toBeNull();
  expect(strip(items(id))).toEqual([
    { kind: 'user', text: 'waiting prompt', undelivered: true },
    { kind: 'notice', code: 'sendFailed', error: 'cli-not-found' },
  ]);
  expect(chats.flatMap(chat => strip(chat.items))).toEqual(strip(items(id)));
  expect(s.sent).toEqual([]);
});

test('provider warnings are stored as notices with the original detail', async () => {
  const f = fakeAdapter();
  const m = makeManager(f.adapter);
  const id = await created(m);
  f.last().emit({ type: 'notice', code: 'warning', detail: 'Synthetic warning' });
  expect(strip(items(id))).toEqual([{ kind: 'notice', code: 'warning', detail: 'Synthetic warning' }]);
});

test('two rejected live model changes preserve the last model resolved by init', async () => {
  const { m, id, s } = await agySession();
  s.init('native', 'resolved-model');
  let rejectOlder!: (error: Error) => void;
  s.setModel = () => new Promise((_resolve, fail) => { rejectOlder = fail; });
  const older = m.setConfirmed(id, { model: 'older' });
  s.setModel = async () => { throw new Error('second rejected'); };
  expect(await m.setConfirmed(id, { model: 'newer' })).toEqual({ detail: 'second rejected' });
  rejectOlder(new Error('first rejected'));
  expect(await older).toBeNull();
  expect(lastState(id)).toMatchObject({ model: null, resolvedModel: 'resolved-model' });
});

test('persists bounded edit path metadata from provider tool events', async () => {
  const claude = fakeAdapter();
  const codex = fakeAdapter({ provider: 'codex' });
  const agy = fakeAdapter({ provider: 'agy', capabilities: agyCaps });
  const m = makeManagerWith({ claude: claude.adapter, codex: codex.adapter, agy: agy.adapter });

  const claudeId = await created(m);
  claude.last().emit({ type: 'tool.call', toolUseId: 'c', name: 'MultiEdit', input: { file_path: 'claude.ts', new_string: 'source' } });
  claude.last().emit({ type: 'tool.call', toolUseId: 'read', name: 'Read', input: { file_path: 'read-only.ts' } });
  expect(items(claudeId)).toEqual([
    expect.objectContaining({ kind: 'tool', editedFiles: ['claude.ts'] }),
    expect.not.objectContaining({ editedFiles: expect.anything() }),
  ]);

  const codexId = await created(m, { provider: 'codex' });
  codex.last().emit({
    type: 'tool.call', toolUseId: 'd', name: 'edit',
    input: { changes: [{ path: 'a.ts' }, { path: 'b.ts' }, { path: 'b.ts' }, null,
      { path: 'bad\npath' }, { path: 'x'.repeat(20_000) }, { path: 9 }] },
  });
  expect(items(codexId)).toEqual([expect.objectContaining({ kind: 'tool', editedFiles: ['a.ts', 'b.ts'] })]);

  const agyId = await created(m, { provider: 'agy' });
  for (const input of [{ Path: 'flat.ts' }, { rawInput: { Path: 'raw.ts' } }, { args: { Path: 'args.ts' } }]) {
    agy.last().emit({ type: 'tool.call', toolUseId: 'g', name: 'edit', input });
  }
  agy.last().emit({ type: 'tool.result', toolUseId: 'g', ok: true, text: '', editedFiles: ['completed.ts', 'bad\0path'] });
  agy.last().emit({ type: 'tool.result', toolUseId: 'failed', ok: false, text: '', editedFiles: ['failed.ts'] });
  expect(items(agyId)).toEqual([
    expect.objectContaining({ kind: 'tool', editedFiles: ['flat.ts'] }),
    expect.objectContaining({ kind: 'tool', editedFiles: ['raw.ts'] }),
    expect.objectContaining({ kind: 'tool', editedFiles: ['args.ts'] }),
    expect.objectContaining({ kind: 'toolResult', editedFiles: ['completed.ts'] }),
    expect.not.objectContaining({ editedFiles: expect.anything() }),
  ]);
});

test('resumeExternal refuses live, requires confirmation, and resumes lazily after load', async () => {
  const fake = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const nativeId = 'reader-session-id';
  const targetId = 'codex:' + nativeId;
  const snapshot: ExternalSessionSnapshot = {
    targetId, provider: 'codex', nativeId, cwd, title: 'Reader title', firstUserText: 'reader prompt',
    mtime: 7, liveness: 'live', lines: [], diffs: [],
  };
  const options = { externalLookup: (id: string) => id === targetId ? snapshot : null, externalList: () => [snapshot],
    checkForeignProcess: async () => null };
  const manager = makeManagerWith({ codex: fake.adapter }, undefined, undefined, options);
  expect(await manager.resumeExternal(targetId)).toEqual({ ok: false, error: 'busy' });
  snapshot.liveness = 'uncertain';
  expect(await manager.resumeExternal(targetId)).toEqual({ ok: false, error: 'confirm-required' });
  const confirmed = await manager.resumeExternal(targetId, true);
  expect(confirmed.ok).toBe(true);
  if (!confirmed.ok) throw new Error('resume failed');
  const { sessionId } = confirmed;
  expect(fake.starts).toHaveLength(0);
  expect(lastState(sessionId)).toMatchObject({ status: 'idle', live: false });
  expect(await manager.resumeExternal(targetId, true)).toEqual(confirmed);
  const workspaceId = lastState(sessionId).workspaceId!;
  expect(manager.history(workspaceId, '').filter(h => h.targetId === targetId)).toHaveLength(0);
  expect(manager.end(sessionId)).toBeNull();
  expect(workspaces.archive(workspaceId)).toBe('archived');
  expect(await manager.resumeExternal(targetId, true)).toEqual(confirmed);
  await manager.closeAll();
  const restored = makeManagerWith({ codex: fake.adapter }, undefined, undefined, options);
  restored.load();
  expect(restored.send(sessionId, 'continue')).toBeNull();
  expect(fake.starts[0].opts).toMatchObject({ resume: true, sessionId: nativeId });
});

test('external resume rechecks the watcher and foreign processes and cannot commit after shutdown', async () => {
  const fake = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const snapshot: ExternalSessionSnapshot = {
    targetId: 'codex:reader-session-id', provider: 'codex', nativeId: 'reader-session-id', cwd, title: 'Reader',
    firstUserText: null, mtime: 7, liveness: 'uncertain', lines: [], diffs: [],
  };
  const checks: ((result: boolean | null) => void)[] = [];
  const manager = makeManagerWith({ codex: fake.adapter }, undefined, undefined, {
    externalLookup: () => snapshot, checkForeignProcess: () => new Promise(resolve => checks.push(resolve)),
  });
  const first = manager.resumeExternal(snapshot.targetId, true);
  await Promise.resolve();
  snapshot.liveness = 'live';
  checks.shift()!(null);
  expect(await first).toEqual({ ok: false, error: 'busy' });
  snapshot.liveness = 'uncertain';
  const foreign = manager.resumeExternal(snapshot.targetId, true);
  await Promise.resolve();
  checks.shift()!(true);
  expect(await foreign).toEqual({ ok: false, error: 'busy' });
  const waiting = manager.resumeExternal(snapshot.targetId, true);
  await Promise.resolve();
  const closing = manager.closeAll();
  checks.shift()!(false);
  await closing;
  expect((await waiting).ok).toBe(false);
  expect(repo.open()).toEqual([]);
});

test('concurrent external resumes seed only the last 200 dialogue lines into one controlled row', async () => {
  const fake = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const snapshot: ExternalSessionSnapshot = {
    targetId: 'codex:reader-session-id', provider: 'codex', nativeId: 'reader-session-id', cwd, title: 'Reader',
    firstUserText: 'reader prompt', mtime: 7, liveness: 'uncertain', diffs: [],
    lines: Array.from({ length: 202 }, (_, seq) => ({
      seq, ts: seq, kind: seq === 200 ? 'tool' : seq === 201 ? 'ai' : 'user',
      text: seq === 201 ? 'x'.repeat(TEXT_CAP + 1) : 'line ' + seq,
    })),
  };
  const manager = makeManagerWith({ codex: fake.adapter }, undefined, undefined, {
    externalLookup: () => snapshot, externalList: () => [snapshot], checkForeignProcess: async () => false,
  });
  const workspace = workspaces.upsert(existingWorkspacePath(cwd)!, 1);
  expect(manager.history(workspace.id, 'READER PROMPT')).toEqual([
    expect.objectContaining({ source: 'external', targetId: snapshot.targetId, liveness: 'uncertain' }),
  ]);
  const first = await Promise.all([manager.resumeExternal(snapshot.targetId, true), manager.resumeExternal(snapshot.targetId, true)]);
  expect(first[1]).toEqual(first[0]);
  expect(repo.open()).toHaveLength(1);
  const [record] = repo.open();
  expect(record.runtime?.external).toBe(true);
  const seeded = items(record.id);
  expect(seeded).toHaveLength(200);
  expect(seeded[0]).toMatchObject({ seq: 0, kind: 'user', text: 'line 1' });
  expect(seeded.at(-1)).toMatchObject({ seq: 199, kind: 'assistant', text: 'x'.repeat(TEXT_CAP), truncated: true });
});

test('external hand-off uses a capped reader summary and diff and keeps the pending target private', async () => {
  const target = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const snapshot: ExternalSessionSnapshot = {
    targetId: 'claude:reader', provider: 'claude', nativeId: 'reader', cwd, title: 'Reader',
    firstUserText: 'reader prompt', mtime: 7, liveness: 'live', diffs: [],
    lines: [{ seq: 0, ts: 1, kind: 'user', text: 'reader prompt ' + 'x'.repeat(HANDOFF_TEXT_CAP) }],
  };
  const done = vi.fn<(msg: HandoffDoneMsg) => void>();
  const manager = makeManagerWith({ codex: target.adapter }, undefined, undefined, {
    externalLookup: () => snapshot, readDiff: async () => 'demo.ts | 1 +', handoffDone: done,
  });
  expect(manager.handoffExternal(snapshot.targetId, 'codex', 71)).toBeNull();
  expect(manager.handoffExternal(snapshot.targetId, 'codex', 72)).toBe('busy');
  await vi.waitFor(() => expect(target.starts).toHaveLength(1));
  expect(manager.list()).toEqual([]);
  expect(done).not.toHaveBeenCalled();
  const child = target.last();
  child.init('target-thread');
  await vi.waitFor(() => expect(done).toHaveBeenCalledWith({
    type: 'handoffDone', requestId: 71, sourceSessionId: snapshot.targetId, targetSessionId: expect.any(String), error: null,
  }));
  expect(child.sent).toHaveLength(1);
  expect(child.sent[0]).toContain('reader prompt');
  expect(child.sent[0]).toContain('Workspace diff:');
  expect(child.sent[0].length).toBeLessThanOrEqual(HANDOFF_TEXT_CAP);
  expect(manager.list()).toEqual([expect.objectContaining({ handoffSourceSessionId: snapshot.targetId })]);
});

test('reopening a previously controlled reader session keeps its native id even without stored prompts', async () => {
  const fake = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const snapshot: ExternalSessionSnapshot = {
    targetId: 'codex:reader-session-id', provider: 'codex', nativeId: 'reader-session-id', cwd, title: 'Reader',
    firstUserText: null, mtime: 7, liveness: 'uncertain', lines: [], diffs: [],
  };
  const manager = makeManagerWith({ codex: fake.adapter }, undefined, undefined, {
    externalLookup: () => snapshot, checkForeignProcess: async () => false,
  });
  const id = await created(manager, { provider: 'codex' });
  fake.last().init(snapshot.nativeId);
  expect(manager.end(id)).toBeNull();
  expect(await manager.resumeExternal(snapshot.targetId, true)).toEqual({ ok: true, sessionId: id });
  expect(manager.send(id, 'continue')).toBeNull();
  await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
  expect(fake.starts[1].opts).toMatchObject({ resume: true, sessionId: snapshot.nativeId });
});

test('shutdown aborts an external hand-off diff and reports cancellation once without a target', async () => {
  const target = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const snapshot: ExternalSessionSnapshot = {
    targetId: 'claude:reader', provider: 'claude', nativeId: 'reader', cwd, title: 'Reader',
    firstUserText: null, mtime: 7, liveness: 'live', lines: [], diffs: [],
  };
  const done = vi.fn<(msg: HandoffDoneMsg) => void>();
  let signal: AbortSignal | undefined;
  const manager = makeManagerWith({ codex: target.adapter }, undefined, undefined, {
    externalLookup: () => snapshot, handoffDone: done,
    readDiff: (_cwd, diffSignal) => {
      signal = diffSignal;
      return new Promise(() => {});
    },
  });
  expect(manager.handoffExternal(snapshot.targetId, 'codex', 73)).toBeNull();
  await vi.waitFor(() => expect(signal).toBeDefined());
  await manager.closeAll();
  expect(signal?.aborted).toBe(true);
  expect(done).toHaveBeenCalledExactlyOnceWith({
    type: 'handoffDone', requestId: 73, sourceSessionId: snapshot.targetId, targetSessionId: null, error: 'ended',
  });
  expect(target.starts).toEqual([]);
  expect(repo.open()).toEqual([]);
});

function claudeExternal(overrides: Partial<ExternalSessionSnapshot> = {}): ExternalSessionSnapshot {
  const nativeId = overrides.nativeId ?? '00000000-0000-4000-8000-000000000001';
  return {
    targetId: 'claude:' + nativeId, provider: 'claude', nativeId, cwd, title: 'Reader',
    firstUserText: 'reader prompt', mtime: 7, liveness: 'stopped', lines: [], diffs: [], ...overrides,
  };
}

test('an otherwise stopped Claude session requires confirmation when the process check is unknown', async () => {
  const snapshot = claudeExternal();
  const manager = makeManagerWith({ claude: fakeAdapter().adapter }, undefined, undefined, {
    externalLookup: () => snapshot, checkForeignProcess: async () => null,
  });
  expect(await manager.resumeExternal(snapshot.targetId)).toEqual({ ok: false, error: 'confirm-required' });
  expect(repo.open()).toEqual([]);
});

test.each([
  { mtime: 8, liveness: 'stopped' },
  { mtime: 7, liveness: 'uncertain' },
] as const)('confirmation cannot override new activity or uncertainty seen during the process check (%j)', async changes => {
  const snapshot = claudeExternal();
  const manager = makeManagerWith({ claude: fakeAdapter().adapter }, undefined, undefined, {
    externalLookup: () => snapshot,
    checkForeignProcess: async () => {
      Object.assign(snapshot, changes);
      return false;
    },
  });
  expect(await manager.resumeExternal(snapshot.targetId, true)).toEqual({ ok: false, error: 'busy' });
  expect(repo.open()).toEqual([]);
});

test('one process check owns concurrent resumes of a reader target', async () => {
  const snapshot = claudeExternal();
  const releases: (() => void)[] = [];
  const checkForeignProcess = vi.fn(() => new Promise<false>(resolve => releases.push(() => resolve(false))));
  const manager = makeManagerWith({ claude: fakeAdapter().adapter }, undefined, undefined, {
    externalLookup: () => snapshot, checkForeignProcess,
  });
  const first = manager.resumeExternal(snapshot.targetId);
  const second = manager.resumeExternal(snapshot.targetId);
  await vi.waitFor(() => expect(checkForeignProcess).toHaveBeenCalled());
  releases.shift()!();
  const result = await first;
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('expected resume');
  expect(manager.end(result.sessionId)).toBeNull();
  for (const release of releases) release();
  expect(await second).toEqual(result);
  expect(checkForeignProcess).toHaveBeenCalledTimes(1);
  expect(repo.open()).toEqual([]);
});

test.each([false, true])('concurrent reader resumes keep confirmation separate (first confirmed: %s)', async firstConfirmed => {
  const snapshot = claudeExternal({ liveness: 'uncertain' });
  let release!: (foreign: false) => void;
  const processCheck = new Promise<false>(resolve => { release = resolve; });
  const checkForeignProcess = vi.fn(() => processCheck);
  const manager = makeManagerWith({ claude: fakeAdapter().adapter }, undefined, undefined, {
    externalLookup: () => snapshot, checkForeignProcess,
  });
  const first = manager.resumeExternal(snapshot.targetId, firstConfirmed);
  await vi.waitFor(() => expect(checkForeignProcess).toHaveBeenCalled());
  const second = manager.resumeExternal(snapshot.targetId, !firstConfirmed);
  release(false);

  const confirmed = await (firstConfirmed ? first : second);
  const unconfirmed = await (firstConfirmed ? second : first);
  expect(confirmed).toEqual({ ok: true, sessionId: expect.any(String) });
  expect(unconfirmed).toEqual({ ok: false, error: expect.stringMatching(/^(confirm-required|busy)$/) });
  expect(repo.open()).toHaveLength(1);
});

test('closeAll aborts the in-flight process check and waits for its cleanup', async () => {
  const snapshot = claudeExternal();
  let signal: AbortSignal | undefined;
  let finish!: () => void;
  const manager = makeManagerWith({ claude: fakeAdapter().adapter }, undefined, undefined, {
    externalLookup: () => snapshot,
    checkForeignProcess: (...args: [string, AbortSignal?]) => {
      signal = args[1];
      return new Promise<null>(resolve => { finish = () => resolve(null); });
    },
  });
  const pending = manager.resumeExternal(snapshot.targetId);
  await vi.waitFor(() => expect(finish).toBeDefined());
  const finished = vi.fn();
  const closing = manager.closeAll().then(finished);
  try {
    await Promise.resolve();
    expect(signal?.aborted).toBe(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(finished).not.toHaveBeenCalled();
  } finally {
    finish();
    await closing;
  }
  expect(await pending).toEqual({ ok: false, error: 'spawn-failed' });
  expect(repo.open()).toEqual([]);
});

test('external lookup leaves an open legacy row and its chat intact across load', async () => {
  const snapshot = claudeExternal();
  const fake = fakeAdapter();
  const options = { externalLookup: () => snapshot, checkForeignProcess: async () => false };
  const manager = makeManagerWith({ claude: fake.adapter }, undefined, undefined, options);
  const id = await created(manager);
  repo.update(id, { nativeId: snapshot.nativeId, workspaceId: null, cwd: 'invalid legacy cwd' });
  repo.appendItem(id, { seq: 0, ts: 1, kind: 'user', text: 'legacy chat' });
  expect(await manager.resumeExternal(snapshot.targetId)).toEqual({ ok: true, sessionId: id });
  await manager.closeAll();
  const restored = makeManagerWith({ claude: fake.adapter }, undefined, undefined, options);
  restored.load();
  expect(repo.get(id)).toMatchObject({ workspaceId: null, cwd: 'invalid legacy cwd' });
  expect(repo.get(id)?.runtime?.external).toBeUndefined();
  expect(items(id)).toEqual([expect.objectContaining({ text: 'legacy chat' })]);
});

test('reusing a fresh app-created row does not turn its first send into a resume', async () => {
  const fake = fakeAdapter();
  const snapshot = claudeExternal();
  const options = { externalLookup: () => snapshot, checkForeignProcess: async () => false };
  const manager = makeManagerWith({ claude: fake.adapter }, undefined, undefined, options);
  const id = await created(manager);
  snapshot.nativeId = id;
  expect(await manager.resumeExternal(snapshot.targetId)).toEqual({ ok: true, sessionId: id });
  await manager.closeAll();
  const restored = makeManagerWith({ claude: fake.adapter }, undefined, undefined, options);
  restored.load();
  expect(restored.send(id, 'first prompt')).toBeNull();
  expect(fake.starts.at(-1)?.opts.resume).toBe(false);
  expect(repo.get(id)?.runtime?.external).toBeUndefined();
});

test('external reopen uses the reader cwd and leaves the old workspace archived', async () => {
  const fake = fakeAdapter();
  const newCwd = join(dir, 'reader cwd');
  mkdirSync(newCwd);
  const snapshot = claudeExternal({ cwd: newCwd });
  const manager = makeManagerWith({ claude: fake.adapter }, undefined, undefined, {
    externalLookup: () => snapshot, checkForeignProcess: async () => false,
  });
  const id = await created(manager);
  fake.last().init(snapshot.nativeId);
  const oldWorkspaceId = repo.get(id)!.workspaceId!;
  expect(manager.end(id)).toBeNull();
  expect(workspaces.archive(oldWorkspaceId)).toBe('archived');
  expect(await manager.resumeExternal(snapshot.targetId)).toEqual({ ok: true, sessionId: id });
  const reopened = repo.get(id)!;
  expect(reopened.cwd).toBe(newCwd);
  expect(reopened.runtime?.external).toBe(true);
  expect(workspaces.get(reopened.workspaceId!)?.path).toBe(newCwd);
  expect(workspaces.get(oldWorkspaceId)?.archived).toBe(true);
  expect(manager.send(id, 'continue')).toBeNull();
  await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
  expect(fake.starts[1].opts).toMatchObject({ cwd: newCwd, resume: true, sessionId: snapshot.nativeId });
});

test('a rejected external reopen leaves the ended row and workspaces unchanged', async () => {
  const fake = fakeAdapter();
  const newCwd = join(dir, 'reader cwd');
  mkdirSync(newCwd);
  const snapshot = claudeExternal({ cwd: newCwd });
  const manager = makeManagerWith({ claude: fake.adapter }, undefined, undefined, {
    externalLookup: () => snapshot, checkForeignProcess: async () => false,
    repo: { ...repo, reopen: () => false },
  });
  const id = await created(manager);
  fake.last().init(snapshot.nativeId);
  expect(manager.end(id)).toBeNull();
  const before = repo.get(id)!;
  expect(workspaces.archive(before.workspaceId!)).toBe('archived');
  const priorWorkspaces = workspaces.list();
  expect(await manager.resumeExternal(snapshot.targetId)).toEqual({ ok: false, error: 'unknown-session' });
  expect(repo.get(id)).toEqual(before);
  expect(workspaces.list()).toEqual(priorWorkspaces);
});

test('a stopped Claude session passes validation and resumes without confirmation after a clear process check', async () => {
  const snapshot = claudeExternal();
  const manager = makeManagerWith({ claude: fakeAdapter().adapter }, undefined, undefined, {
    externalLookup: () => snapshot, externalList: () => [snapshot], checkForeignProcess: async () => false,
  });
  const workspace = workspaces.upsert(existingWorkspacePath(cwd)!, 1);
  snapshot.nativeId = 'short';
  expect(manager.history(workspace.id, '')).toEqual([expect.objectContaining({ canResume: false })]);
  expect(await manager.resumeExternal(snapshot.targetId)).toEqual({ ok: false, error: 'unsupported' });
  snapshot.nativeId = claudeExternal().nativeId;
  snapshot.cwd = join(cwd, 'missing');
  expect(await manager.resumeExternal(snapshot.targetId)).toEqual({ ok: false, error: 'invalid-cwd' });
  snapshot.cwd = cwd;
  const missing = makeManagerWith({}, undefined, undefined, {
    externalLookup: () => snapshot, checkForeignProcess: async () => false,
  });
  expect(await missing.resumeExternal(snapshot.targetId)).toEqual({ ok: false, error: 'cli-not-found', detail: 'claude' });
  expect(await manager.resumeExternal(snapshot.targetId)).toEqual({ ok: true, sessionId: expect.any(String) });
});

const nativeFailure = { type: 'notice', code: 'resumeFailed', cause: 'resume', detail: 'No conversation found' } as const;

async function selfHandoffSetup(readDiff: NonNullable<SessionManagerOptions['readDiff']> = async () => null,
  options: Partial<SessionManagerOptions> = {}) {
  const source = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const first = makeManagerWith({ codex: source.adapter });
  const id = await created(first, { provider: 'codex', model: 'model', effort: 'high', permissionMode: 'bypass' });
  source.last().init('saved-thread');
  expect(first.send(id, 'Original task title')).toBeNull();
  source.last().emit(result);
  await first.closeAll();

  const fake = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const done = vi.fn<(msg: HandoffDoneMsg) => void>();
  const manager = makeManagerWith({ codex: fake.adapter }, undefined, undefined, { readDiff, handoffDone: done, ...options });
  manager.load();
  return { id, fake, manager, done };
}

test.each(['never', 'always'] as const)('self hand-off blocks child launches in %s mode until replacement commits', async mode => {
  const role: Role = { ...childRole, provider: 'codex', permissionMode: 'ask' };
  const { id, fake, manager, done } = await selfHandoffSetup(async () => null, {
    roles: () => [{ ...role, inactiveReason: null }],
    spawnSettings: () => ({ spawnApprovalMode: mode, concurrentAgentLimit: 5 }),
  });
  const caller = { parentId: id, source: 'renderer' as const };
  const agents = seedChild(id, 'unstarted', role);
  const reserve = () => manager.requestRoleSpawn(caller, 'reviewer', 'Do not start on the old root');
  const reservePending = () => {
    const accepted = reserve();
    if (!accepted.ok) throw new Error(accepted.error);
    expect(accepted.state).toBe('pending-approval');
    return { agentId: accepted.id, cardId: lastState(id).pending.at(-1)!.id };
  };
  const during = mode === 'always' ? reservePending() : null;
  const stale = mode === 'always' ? reservePending() : null;
  expect(manager.send(id, 'Start root resume')).toBeNull();
  expect(fake.starts).toHaveLength(1);
  fake.last().emit(nativeFailure);
  await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
  expect(lastState(id)).toMatchObject({ handoffPending: true, endedAt: null });

  expect(reserve()).toEqual({ ok: false, error: 'ended' });
  expect(await manager.startRoleChild('unstarted', new AbortController().signal)).toEqual({ ok: false, error: 'ended' });
  if (during) {
    expect(manager.approve(id, during.cardId, { decision: 'allow' })).toBeNull();
    expect(agents.get(during.agentId)).toMatchObject({ state: 'cancelled', error: 'cancelled', sessionId: null });
    expect(items(id)).toContainEqual(expect.objectContaining({ approvalId: during.cardId, decision: 'cancelled' }));
  }

  fake.last().init('replacement-root');
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
  expect(lastState(id).pending).toEqual([]);
  if (stale) {
    const replacementId = lastState(id).selfHandoffTargetSessionId!;
    expect(manager.approve(id, stale.cardId, { decision: 'allow' })).toBe('ended');
    expect(manager.approve(replacementId, stale.cardId, { decision: 'allow' })).toBeNull();
    expect(agents.get(stale.agentId)).toMatchObject({ state: 'cancelled', error: 'cancelled', sessionId: null });
  }
  expect(agents.list()).toHaveLength(mode === 'always' ? 3 : 1);
  expect(fake.starts).toHaveLength(2);
});

test('restores child ownership lazily and preserves the agent id on self hand-off', async () => {
  const root = fakeAdapter();
  const child = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const first = makeManagerWith({ claude: root.adapter, codex: child.adapter });
  const parentId = await created(first);
  const childCwd = join(dir, 'child-worktree');
  mkdirSync(childCwd);
  const agents = seedChild(parentId, 'stable', { ...childRole, provider: 'codex', permissionMode: 'ask', workingFolder: 'worktree' });
  agents.update('stable', { worktreePath: childCwd, worktreeBaseCommit: 'base' });
  const launched = first.startRoleChild('stable', new AbortController().signal);
  child.last().init('saved-child-thread');
  const started = await launched;
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  child.last().emit(result);
  await first.closeAll();

  const restored = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const done = vi.fn();
  const m = makeManagerWith({ claude: root.adapter, codex: restored.adapter }, undefined, undefined,
    { readDiff: async () => null, handoffDone: done });
  m.load();
  expect(restored.starts).toHaveLength(0);
  expect(m.list()).toContainEqual(expect.objectContaining({ id: started.sessionId, parentId, agentId: 'stable', live: false }));

  expect(m.send(started.sessionId, 'Continue this task')).toBeNull();
  expect(restored.starts[0].opts).toMatchObject({ resume: true, sessionId: 'saved-child-thread', cwd: childCwd,
    sessionInstructions: childRole.instructions });
  restored.last().emit(nativeFailure);
  await vi.waitFor(() => expect(restored.starts).toHaveLength(2));
  restored.last().init('replacement-child-thread');
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
  const replacement = m.list().find(session => session.agentId === 'stable' && session.endedAt === null)!;
  expect(replacement.id).not.toBe(started.sessionId);
  expect(replacement.parentId).toBe(parentId);
  expect(replacement.cwd).toBe(childCwd);
  expect(replacement.workspaceId).toBe(repo.get(parentId)?.workspaceId);
  expect(agents.get('stable')).toMatchObject({ worktreePath: childCwd, worktreeBaseCommit: 'base' });
  expect(restored.last().sent).toHaveLength(1);
  expect(restored.last().sent[0]).toContain('Continue this task');
  expect(agents.getOwned(parentId, 'stable')).toMatchObject({ sessionId: replacement.id, state: 'running' });
  expect(m.history(replacement.workspaceId!, '')).toContainEqual(expect.objectContaining({
    sessionId: started.sessionId, parentId, agentId: 'stable', canResume: false,
  }));
});

test('a root self hand-off moves child ownership and preserves lazy restart', async () => {
  const codex = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const claude = fakeAdapter();
  const done = vi.fn();
  const m = makeManagerWith({ codex: codex.adapter, claude: claude.adapter }, undefined, undefined,
    { readDiff: async () => null, handoffDone: done });
  const parentId = await created(m, { provider: 'codex' });
  codex.last().init('old-root');
  expect(m.send(parentId, 'Begin root task')).toBeNull();
  codex.last().emit(result);
  const agents = seedChild(parentId, 'child');
  const started = await m.startRoleChild('child', new AbortController().signal);
  expect(started).toMatchObject({ ok: true });
  if (!started.ok) return;
  claude.last().init(started.sessionId);
  claude.last().emit({ type: 'assistant', text: 'Review complete.' });
  claude.last().emit(result);
  seedChild(parentId, 'unstarted');

  expect(m.restart(parentId)).toBeNull();
  await vi.waitFor(() => expect(codex.starts).toHaveLength(2));
  expect(m.send(parentId, 'Continue root task')).toBeNull();
  codex.last().emit(nativeFailure);
  await vi.waitFor(() => expect(codex.starts).toHaveLength(3));
  codex.last().init('new-root');
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
  const replacementId = lastState(parentId).selfHandoffTargetSessionId!;
  expect(lastState(started.sessionId)).toMatchObject({ parentId: replacementId, agentId: 'child', live: true });
  expect(agents.getOwned(parentId, 'child')).toBeNull();
  expect(agents.getOwned(replacementId, 'unstarted')).toMatchObject({ state: 'cancelled' });
  expect(agents.getOwned(replacementId, 'child')).toMatchObject({ sessionId: started.sessionId, state: 'completed' });
  await m.closeAll();
  const restored = makeManagerWith({ claude: claude.adapter, codex: codex.adapter });
  restored.load();
  expect(claude.starts).toHaveLength(1);
  expect(restored.list()).toContainEqual(expect.objectContaining({ id: started.sessionId, parentId: replacementId, live: false }));
  const workspaceId = repo.get(replacementId)!.workspaceId!;
  expect(restored.end(started.sessionId)).toBeNull();
  expect(agents.getOwned(replacementId, 'child')).toMatchObject({ state: 'ended', result: 'Review complete.' });
  expect(restored.reopen(workspaceId, started.sessionId)).toEqual(started);
  expect(agents.getOwned(replacementId, 'child')).toMatchObject({ state: 'idle', result: 'Review complete.' });
  expect(claude.starts).toHaveLength(1);
  expect(restored.end(replacementId)).toBeNull();
  expect(restored.reopen(workspaceId, started.sessionId)).toMatchObject({ ok: false, detail: 'parent-unavailable' });
});

test('a root self hand-off rolls back when the session repository cannot move children', async () => {
  const { id, fake, manager, done } = await selfHandoffSetup(undefined, { repo: { ...repo, moveChildren: undefined } });
  expect(manager.send(id, 'continue')).toBeNull();
  fake.last().emit(nativeFailure);
  await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
  fake.last().init('replacement-thread');
  await vi.waitFor(() => expect(done).toHaveBeenCalledWith(expect.objectContaining({ error: 'spawn-failed', targetSessionId: null })));
  expect(repo.open().map(session => session.id)).toEqual([id]);
  expect(manager.list()).toEqual([expect.objectContaining({ id, endedAt: null, handoffPending: false })]);
  expect(fake.last().closed).toBe(1);
});

test.each(['stale run', 'worktree lost', 'unsupported policy', 'provider disabled'] as const)(
  'child self hand-off preserves ownership on %s', async cause => {
    const root = fakeAdapter();
    const fake = fakeAdapter({ provider: 'codex', capabilities: { ...PICKS_ID } });
    const folder = join(dir, 'child-worktree');
    mkdirSync(folder);
    let releaseDiff!: (text: string | null) => void;
    const readDiff = vi.fn(() => new Promise<string | null>(resolve => { releaseDiff = resolve; }));
    const done = vi.fn();
    const manager = makeManagerWith({ claude: root.adapter, codex: fake.adapter }, undefined, undefined, { readDiff, handoffDone: done });
    const parentId = await created(manager);
    const agents = seedChild(parentId, 'child', { ...childRole, provider: 'codex', permissionMode: 'ask', workingFolder: 'worktree' });
    agents.update('child', { worktreePath: folder });
    const started = await manager.startRoleChild('child', new AbortController().signal);
    if (!started.ok) throw new Error(started.error);
    const id = started.sessionId;
    fake.last().init('child-thread');
    fake.last().emit(result);
    fake.last().emit({ type: 'exit', code: 0, stderrTail: '' });
    expect(manager.send(id, 'continue')).toBeNull();
    fake.last().emit(nativeFailure);
    await vi.waitFor(() => expect(readDiff).toHaveBeenCalledOnce());
    if (cause === 'worktree lost') renameSync(folder, join(dir, 'moved-worktree'));
    if (cause === 'unsupported policy') fake.adapter.capabilities.permissionModes = ['bypass'];
    if (cause === 'provider disabled') manager.setEnabledProviders({ claude: true, codex: false, agy: true });
    if (cause === 'stale run') {
      const start = fake.adapter.start;
      fake.adapter.start = (opts, emit) => {
        const proc = start(opts, emit) as FakeSession;
        proc.init('replacement-child-thread');
        agents.update('child', { sessionId: null, state: 'cancelled', error: 'cancelled' });
        return proc;
      };
    }
    releaseDiff(null);
    const [error, failure] = {
      'stale run': ['spawn-failed', 'cancelled'], 'worktree lost': ['invalid-cwd', 'worktree-unavailable'],
      'unsupported policy': ['unsupported', 'unsupported-role-policy'], 'provider disabled': ['cli-not-found', 'provider-disabled'],
    }[cause];
    await vi.waitFor(() => expect(done).toHaveBeenCalledWith(expect.objectContaining({ error, targetSessionId: null })));
    expect(agents.get('child')).toMatchObject({ sessionId: cause === 'stale run' ? null : id, parentId, error: failure });
    expect(repo.open().map(session => session.id)).toEqual([parentId, id]);
    if (cause === 'worktree lost') {
      expect(manager.restart(id)).toBe('invalid-cwd');
      expect(agents.get('child')?.error).toBe('worktree-unavailable');
    }
  },
);

test('manual child hand-off leaves an independent root and excludes capture text from the next agent result', async () => {
  const source = fakeAdapter();
  const target = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const done = vi.fn();
  const start = target.adapter.start;
  target.adapter.start = (opts, emit) => {
    const proc = start(opts, emit) as FakeSession;
    proc.init('handoff-thread');
    return proc;
  };
  const manager = makeManagerWith({ claude: source.adapter, codex: target.adapter }, undefined, undefined,
    { readDiff: async () => null, handoffDone: done });
  const parentId = await created(manager);
  const agents = seedChild(parentId, 'child', { ...childRole, permissionMode: 'ask' });
  const started = await manager.startRoleChild('child', new AbortController().signal);
  if (!started.ok) throw new Error(started.error);
  const id = started.sessionId;
  const proc = source.last();
  proc.init(id);
  proc.emit({ type: 'assistant', text: 'Completed the child task.' });
  proc.emit(result);
  const send = proc.send.bind(proc);
  proc.send = (text, opts) => {
    if (opts?.handoff) proc.emit({ type: 'assistant', text: 'Capture prelude' });
    return send(text, opts);
  };
  expect(manager.handoff(id, 'codex')).toBeNull();
  proc.emit({ type: 'assistant', text: 'Handoff summary' });
  proc.emit(result);
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
  const targetId = done.mock.calls[0][0].targetSessionId;
  expect(target.last().sent[0]).toContain('Handoff summary');
  expect(lastState(targetId)).toMatchObject({ parentId: null, agentId: null, handoffSourceSessionId: id });
  expect(agents.get('child')).toMatchObject({ parentId, sessionId: id, result: 'Completed the child task.' });
  expect(manager.send(id, 'next task')).toBeNull();
  proc.emit(result);
  expect(agents.get('child')).toMatchObject({ state: 'completed', result: null });
});

test.each(['async', 'start', 'send', 'throw', 'outbox'] as const)('self hand-off keeps the triggering prompt when resume fails in %s', async timing => {
  const { id, fake, manager, done } = await selfHandoffSetup(async () => 'demo.ts | 1 +');
  const original = repo.get(id)!;
  const prompt = 'Please keep this triggering prompt';
  let closePrevious: (() => void) | undefined;
  const start = fake.adapter.start;
  fake.adapter.start = (opts, emit) => {
    const proc = start(opts, emit) as FakeSession;
    if (opts.resume && timing === 'start') proc.emit(nativeFailure);
    if (opts.resume && (timing === 'send' || timing === 'throw')) {
      proc.send = () => {
        proc.emit(nativeFailure);
        if (timing === 'throw') throw new Error('Resume failed while writing');
        return false;
      };
    }
    return proc;
  };
  if (timing === 'outbox') {
    expect(manager.restart(id)).toBeNull();
    closePrevious = holdClose(fake.last());
    expect(manager.restart(id)).toBeNull();
    fake.adapter.start = (opts, emit) => {
      const proc = start(opts, emit) as FakeSession;
      if (opts.resume) proc.emit(nativeFailure);
      return proc;
    };
  }
  expect(manager.send(id, prompt)).toBeNull();
  if (closePrevious) closePrevious();
  if (timing === 'async') {
    fake.last().emit(nativeFailure);
    fake.last().emit(nativeFailure);
  }

  const startCount = timing === 'outbox' ? 3 : 2;
  await vi.waitFor(() => expect(fake.starts).toHaveLength(startCount));
  const replacement = fake.last();
  expect(manager.list().map(s => s.id)).toEqual([id]);
  expect(repo.get(id)?.endedAt).toBeNull();
  expect(repo.get(id)?.runtime?.selfHandoff).toBeUndefined();
  expect(fake.starts.at(-1)?.opts).toMatchObject({ resume: false, model: 'model', effort: 'high', permissionMode: 'bypass' });
  expect(replacement.sent).toHaveLength(1);
  expect(replacement.sent[0]).toContain('Original task title');
  expect(replacement.sent[0]).toContain(prompt);
  expect(replacement.sent[0].indexOf('Original task title')).toBeLessThan(replacement.sent[0].indexOf(prompt));
  expect(replacement.sent[0]).toContain('demo.ts | 1 +');
  replacement.init('new-thread');

  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
  const target = repo.open()[0];
  expect(repo.get(id)?.endedAt).not.toBeNull();
  expect(lastState(id).selfHandoffTargetSessionId).toBe(target.id);
  expect(target).toMatchObject({
    provider: original.provider, workspaceId: original.workspaceId, handoffSourceSessionId: id,
    title: original.title, runtime: { selfHandoff: true },
  });
  expect(items(target.id).filter(item => item.kind === 'notice')).toEqual([
    expect.objectContaining({ kind: 'notice', code: 'selfHandoff' }),
  ]);
  expect(done).toHaveBeenCalledWith({ type: 'handoffDone', requestId: -1, sourceSessionId: id, targetSessionId: target.id, error: null });

  await manager.closeAll();
  const after = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
  const restored = makeManagerWith({ codex: after.adapter }, undefined, undefined, { readDiff: async () => null });
  restored.load();
  expect(restored.send(target.id, 'Try after restart')).toBeNull();
  after.last().emit(nativeFailure);
  await restored.closeAll();
  expect(after.starts).toHaveLength(1);
  expect(repo.get(target.id)?.endedAt).toBeNull();
});

test('self hand-off continues without the diff when the injected reader times out', async () => {
  vi.useFakeTimers();
  const readDiff = vi.fn((_cwd: string, signal: AbortSignal) => new Promise<string>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const { id, fake, manager, done } = await selfHandoffSetup(readDiff);
  expect(manager.send(id, 'Continue after the diff timeout')).toBeNull();
  fake.last().emit(nativeFailure);
  await vi.advanceTimersByTimeAsync(0);
  expect(readDiff).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(GIT_DIFF_TIMEOUT_MS);
  expect(readDiff.mock.calls[0][1].aborted).toBe(true);
  expect(fake.starts).toHaveLength(2);
  expect(fake.last().sent).toEqual(['User: Original task title\n\nUser: Continue after the diff timeout']);
  fake.last().init('replacement-thread');
  await vi.advanceTimersByTimeAsync(0);
  expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    sourceSessionId: id, targetSessionId: repo.open()[0].id, error: null,
  }));
});

test('self hand-off carries each prompt queued behind a control during restart exactly once', async () => {
  const { id, fake, manager, done } = await selfHandoffSetup();
  expect(manager.restart(id)).toBeNull();
  expect(fake.starts[0].opts.resume).toBe(true);
  const resumed = fake.last();
  let finishSet!: () => void;
  resumed.setModel = () => new Promise<void>(resolve => { finishSet = resolve; });
  const changed = manager.setConfirmed(id, { model: 'next-model' });
  expect(manager.send(id, 'First queued prompt')).toBeNull();
  expect(manager.send(id, 'Second queued prompt')).toBeNull();
  expect(resumed.sent).toEqual([]);
  resumed.emit(nativeFailure);
  finishSet();
  await changed;
  await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
  expect(fake.last().sent).toEqual(['User: Original task title\n\nUser: First queued prompt\n\nUser: Second queued prompt']);
  fake.last().init('replacement-thread');
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    sourceSessionId: id, targetSessionId: repo.open()[0].id, error: null,
  })));
});

test.each(['end', 'closeAll'] as const)('self hand-off aborts the diff and cannot publish after %s', async action => {
  let finish!: (value: string | null) => void;
  const readDiff = vi.fn((_cwd: string, _signal: AbortSignal) => new Promise<string | null>(resolve => { finish = resolve; }));
  const { id, fake, manager, done } = await selfHandoffSetup(readDiff);
  expect(manager.send(id, 'Continue')).toBeNull();
  fake.last().emit(nativeFailure);
  await vi.waitFor(() => expect(readDiff).toHaveBeenCalledOnce());
  expect(manager.restart(id)).toBe('busy');
  if (action === 'end') expect(manager.end(id)).toBeNull();
  else await manager.closeAll();
  expect(readDiff.mock.calls[0][1].aborted).toBe(true);
  finish('late result');
  await manager.closeAll();
  expect(fake.starts).toHaveLength(1);
  expect(done.mock.calls.some(([event]) => event.targetSessionId !== null)).toBe(false);
  expect(repo.get(id)?.runtime?.selfHandoff).toBeUndefined();
  if (action === 'closeAll') {
    const retry = fakeAdapter({ provider: 'codex', capabilities: PICKS_ID });
    const restored = makeManagerWith({ codex: retry.adapter }, undefined, undefined, { readDiff: async () => null });
    restored.load();
    expect(restored.list()[0]).toMatchObject({ id, status: 'error', live: false });
    expect(restored.send(id, 'Retry after shutdown')).toBeNull();
    retry.last().emit(nativeFailure);
    await vi.waitFor(() => expect(retry.starts).toHaveLength(2));
    retry.last().init('retry-thread');
    await vi.waitFor(() => expect(repo.get(id)?.endedAt).not.toBeNull());
  }
});

test.each(['startup', 'cli-not-found', 'invalid-cwd', 'replacement'] as const)('self hand-off keeps the source open on %s failure', async failure => {
  const readDiff = vi.fn(async () => null);
  const { id, fake, manager, done } = await selfHandoffSetup(readDiff);
  const prompt = 'Continue the original task';
  const start = fake.adapter.start;
  if (failure === 'replacement') {
    fake.adapter.start = (opts, emit) => {
      if (!opts.resume) throw new Error('Could not spawn replacement');
      return start(opts, emit);
    };
  }
  if (failure === 'cli-not-found') {
    const missing = makeManagerWith({}, undefined, undefined, { readDiff });
    missing.load();
    expect(missing.send(id, prompt)).toBe('cli-not-found');
  } else if (failure === 'invalid-cwd') {
    repo.update(id, { cwd: join(dir, 'missing') });
    const missing = makeManagerWith({ codex: fake.adapter }, undefined, undefined, { readDiff });
    missing.load();
    expect(missing.send(id, prompt)).toBe('invalid-cwd');
  } else {
    expect(manager.send(id, prompt)).toBeNull();
    fake.last().emit(failure === 'startup' ? { ...nativeFailure, cause: 'startup' } : nativeFailure);
  }
  if (failure === 'replacement') {
    await vi.waitFor(() => expect(done).toHaveBeenCalledWith(expect.objectContaining({ error: 'spawn-failed' })));
    expect(repo.get(id)?.runtime?.selfHandoff).toBeUndefined();
    expect(lastState(id)).toMatchObject({ status: 'error', live: false, handoffPending: false });
    expect(manager.restart(id)).toBeNull();
    await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
    fake.last().emit(nativeFailure);
  }
  await manager.closeAll();
  expect(repo.open().map(record => record.id)).toEqual([id]);
  expect(readDiff).toHaveBeenCalledTimes(failure === 'replacement' ? 1 : 0);
  if (failure === 'replacement') {
    const restored = makeManagerWith({ codex: { ...fake.adapter, start } }, undefined, undefined, { readDiff });
    restored.load();
    expect(restored.send(id, 'Retry after spawn failure')).toBeNull();
    fake.last().emit(nativeFailure);
    await vi.waitFor(() => expect(fake.starts).toHaveLength(4));
    fake.last().init('retry-thread');
    await vi.waitFor(() => expect(repo.get(id)?.endedAt).not.toBeNull());
  }
});

test('an aborted diff leaves the source in error and lets the next send recover', async () => {
  const readDiff = vi.fn<NonNullable<SessionManagerOptions['readDiff']>>()
    .mockRejectedValueOnce(new DOMException('Diff was cancelled', 'AbortError'))
    .mockResolvedValue(null);
  const { id, fake, manager, done } = await selfHandoffSetup(readDiff);
  expect(manager.send(id, 'Continue')).toBeNull();
  fake.last().emit(nativeFailure);
  await vi.waitFor(() => expect(done).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: null, error: 'spawn-failed' })));
  expect(fake.starts).toHaveLength(1);
  expect(repo.open().map(record => record.id)).toEqual([id]);
  expect(lastState(id)).toMatchObject({ status: 'error', handoffPending: false });
  expect(manager.send(id, 'Retry')).toBeNull();
  await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
  fake.last().emit(nativeFailure);
  await vi.waitFor(() => expect(fake.starts).toHaveLength(3));
  fake.last().init('retry-thread');
  await vi.waitFor(() => expect(repo.get(id)?.endedAt).not.toBeNull());
});

test('a prompt-less restart reports a resume error and leaves hand-off available to the next send', async () => {
  const readDiff = vi.fn(async () => null);
  const { id, fake, manager, done } = await selfHandoffSetup(readDiff);
  expect(manager.restart(id)).toBeNull();
  fake.last().emit(nativeFailure);
  expect(lastState(id)).toMatchObject({ status: 'error', live: false, handoffPending: false });
  expect(items(id)).toContainEqual(expect.objectContaining({ kind: 'notice', code: 'resumeFailed' }));
  expect(manager.send(id, 'Continue explicitly')).toBeNull();
  await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
  fake.last().emit(nativeFailure);
  await vi.waitFor(() => expect(fake.starts).toHaveLength(3));
  expect(fake.last().sent[0]).toContain('Continue explicitly');
  expect(readDiff).toHaveBeenCalledOnce();
  fake.last().init('new-thread');
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
});

test.each(['end', 'reopen'] as const)('a failed fallback resume preserves a synchronous %s', async action => {
  let onPublish: (state: ControlledSession) => void = () => {};
  const { id, fake, manager } = await selfHandoffSetup(undefined, { publish: state => onPublish(state) });
  const workspaceId = repo.get(id)!.workspaceId!;
  expect(manager.restart(id)).toBeNull();
  fake.last().dead = true;
  fake.last().close = () => { throw new Error('Process already closed'); };
  const start = fake.adapter.start;
  fake.adapter.start = (opts, emit) => {
    const proc = start(opts, emit) as FakeSession;
    proc.emit(nativeFailure);
    return proc;
  };
  onPublish = state => {
    if (!state.handoffPending) return;
    onPublish = () => {};
    expect(manager.end(id)).toBeNull();
    if (action === 'reopen') expect(manager.reopen(workspaceId, id)).toEqual({ ok: true, sessionId: id });
  };
  expect(manager.send(id, 'Retry text')).toBe('spawn-failed');
  expect(manager.list().find(state => state.id === id)).toMatchObject({
    status: action === 'end' ? 'ended' : 'idle', endedAt: action === 'end' ? expect.any(Number) : null,
  });
});

test('ending and reopening the source inside a failed send prevents an implicit second resume', async () => {
  const { id, fake, manager, done } = await selfHandoffSetup();
  const workspaceId = repo.get(id)!.workspaceId!;
  const start = fake.adapter.start;
  fake.adapter.start = (opts, emit) => {
    const proc = start(opts, emit) as FakeSession;
    proc.send = () => {
      proc.emit(nativeFailure);
      if (manager.list().find(s => s.id === id)?.handoffPending) {
        expect(manager.end(id)).toBeNull();
        expect(manager.reopen(workspaceId, id)).toMatchObject({ ok: true, sessionId: id });
      }
      return false;
    };
    return proc;
  };
  expect(manager.send(id, 'Prompt remains available to retry')).not.toBeNull();
  await manager.closeAll();
  expect(fake.starts).toHaveLength(1);
  expect(done.mock.calls.map(([event]) => event.targetSessionId)).toEqual([null]);
});

test('self hand-off retains the latest prompt and edited files under both summary caps', async () => {
  const { id, fake, done } = await selfHandoffSetup();
  const seq = repo.lastSeq(id);
  // Reopen the manager's view of the source history after supplying older large context.
  repo.appendItem(id, { kind: 'tool', toolUseId: 'edit', name: 'edit', summary: 'demo.ts', seq: seq + 1, ts: 0 });
  repo.appendItem(id, { kind: 'toolResult', toolUseId: 'edit', ok: true, text: '', seq: seq + 2, ts: 0 });
  repo.appendItem(id, { kind: 'assistant', text: 'a'.repeat(15_000), seq: seq + 3, ts: 0 });
  const restored = makeManagerWith({ codex: fake.adapter }, undefined, undefined, {
    readDiff: async () => 'd'.repeat(3000), handoffDone: done,
  });
  restored.load();
  const prompt = 'Please retain this prompt';
  expect(restored.send(id, prompt)).toBeNull();
  fake.last().emit(nativeFailure);
  await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
  const [handoff] = fake.last().sent;
  expect(handoff).toContain(prompt);
  expect(handoff.indexOf('Assistant: a')).toBeGreaterThanOrEqual(0);
  expect(handoff.indexOf('Assistant: a')).toBeLessThan(handoff.indexOf('User: ' + prompt));
  expect(handoff).toContain('Edited files:\n- demo.ts');
  expect(handoff).toHaveLength(HANDOFF_TEXT_CAP);
  expect(handoff.split('Workspace diff:\n')[1]).toHaveLength(2000);
  fake.last().init('new-thread');
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
});

test.each(['end', 'closeAll'] as const)('self hand-off rolls back a private replacement if %s interrupts its startup', async action => {
  const { id, fake, manager, done } = await selfHandoffSetup();
  expect(manager.send(id, 'Continue')).toBeNull();
  fake.last().emit(nativeFailure);
  await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
  expect(published.some(s => s.handoffSourceSessionId === id)).toBe(false);
  if (action === 'end') expect(manager.end(id)).toBeNull();
  await manager.closeAll();
  fake.last().init('late-thread');
  expect(fake.last().closed).toBe(1);
  expect(repo.open().map(record => record.id)).toEqual(action === 'end' ? [] : [id]);
  expect(done.mock.calls.map(([event]) => event.targetSessionId)).toEqual([null]);
});
