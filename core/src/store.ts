import { EventEmitter } from 'node:events';
import type {
  AgentRunView, CurrentLayoutState, LayoutView, ProviderInfo, RoleView, Workspace,
  Agent, AgentStatus, ControlledSession, DailyTokens, EventText, LimitKey, Limits, LimitWindow, ServerMsg, ServerSettings, Session,
} from '../../shared/types';
import { classifyExternalLiveness, isLivePid, SESSION_IDLE_MS } from './sessions/external';
import { DEFAULT_SETTINGS, parseSettings } from './settings';

type AgentInput = Omit<Agent, 'status' | 'longToolCall'> & {
  finished: 'done' | 'err' | null;
  openToolCall: boolean;
};
type AgentRecord = { agent: Agent; openToolCall: boolean };
type SessionLiveness = { livePids?: readonly number[]; lastLiveAt?: number; openToolCall?: boolean };
type SessionRecord = { session: Session; mtime?: number; evidence?: SessionLiveness };
type EventMessage = Extract<ServerMsg, { type: 'event' }>;

const minuteMs = 60_000;
const encode = (text: EventText) => JSON.stringify(text);

function sessionAt({ session, mtime, evidence }: SessionRecord, now: number): Session {
  const livePid = evidence?.livePids?.some(isLivePid);
  let { active, endedAt } = session;
  if (session.provider === 'claude' && livePid !== undefined) {
    active = livePid;
    endedAt = active ? null : mtime ?? evidence?.lastLiveAt ?? endedAt;
  } else if (session.provider !== 'claude' && mtime !== undefined) {
    active = now - mtime < SESSION_IDLE_MS;
    endedAt = active ? null : mtime;
  }
  const liveness = evidence || session.liveness !== undefined
    ? classifyExternalLiveness({ provider: session.provider, mtime, now, livePid, openToolCall: evidence?.openToolCall })
    : undefined;
  if (session.active === active && session.endedAt === endedAt && session.liveness === liveness) return session;
  return { ...session, active, endedAt, ...(liveness !== undefined && { liveness }) };
}

function limitWindows(limits: Limits): [LimitKey, LimitWindow | null][] {
  return [
    ['claude.fiveHour', limits.claude.fiveHour],
    ['claude.weekly', limits.claude.weekly],
    ['codex.fiveHour', limits.codex.fiveHour],
    ['codex.weekly', limits.codex.weekly],
    ['agy.geminiFiveHour', limits.agy.geminiFiveHour],
    ['agy.geminiWeekly', limits.agy.geminiWeekly],
    ['agy.argonWeekly', limits.agy.argonWeekly],
  ];
}

export class Store extends EventEmitter<{ msg: [ServerMsg] }> {
  constructor(
    private readonly readDaily: () => DailyTokens[] = () => [],
    private readonly readControlled: () => ControlledSession[] = () => [],
    private readonly readProviders: () => ProviderInfo[] = () => [],
    private readonly readWorkspaces: () => Workspace[] = () => [],
    private readonly readRoles?: (providers: ProviderInfo[]) => RoleView[],
    private readonly readAgentRuns: () => AgentRunView[] = () => [],
    private readonly readLayouts: () => LayoutView[] = () => [],
    private readonly readCurrentLayout: () => CurrentLayoutState = () => ({ currentLayout: null, currentLayoutCorrupt: false }),
  ) { super(); }

  private readonly sessions = new Map<string, SessionRecord>();
  private readonly agents = new Map<string, AgentRecord>();
  private readonly aboveLimit = new Set<string>();
  private limits: Limits = {
    claude: { fiveHour: null, weekly: null, updatedAt: null },
    codex: { fiveHour: null, weekly: null, updatedAt: null },
    agy: { geminiFiveHour: null, geminiWeekly: null, argonWeekly: null, updatedAt: null, error: null },
  };
  private settings = { ...DEFAULT_SETTINGS };
  private lastTickAt: number | undefined;

  /** Reader evidence is retained so timing changes are published even without a filesystem event. */
  upsertSession(session: Session, mtime?: number, now?: number, evidence?: SessionLiveness): void {
    if (session.provider !== 'claude') mtime ??= this.sessions.get(session.id)?.mtime;
    const record = { session, mtime, evidence };
    record.session = sessionAt(record, now ?? this.lastTickAt ?? mtime ?? Date.now());
    this.sessions.set(session.id, record);
    this.emit('msg', { type: 'session', session: record.session });
  }

  removeSession(id: string): void {
    const removed = this.sessions.delete(id);
    for (const { agent } of this.agents.values()) {
      if (agent.sessionId === id) this.removeAgent(agent.id);
    }
    if (removed) this.emit('msg', { type: 'sessionRemoved', id });
  }

  removeAgent(id: string): void {
    this.agents.delete(id);
  }

  upsertAgent(input: AgentInput, now: number): void {
    const { finished, openToolCall, ...fields } = input;
    const status = finished ?? this.runningStatus(input.lastEventAt, now);
    const agent = { ...fields, status, longToolCall: status === 'stuck' && openToolCall };
    this.publishAgent(agent, openToolCall);
  }

  setLimits(patch: Partial<Limits>): void {
    this.limits = { ...this.limits, ...patch };
    const events = this.updateLimitWindows(true);
    this.emit('msg', { type: 'limits', limits: this.limits });
    for (const event of events) this.emit('msg', event);
  }

  tick(now: number): void {
    this.lastTickAt = now;
    for (const { agent, openToolCall } of this.agents.values()) {
      if (agent.status === 'done' || agent.status === 'err') continue;
      const status = this.runningStatus(agent.lastEventAt, now);
      if (status !== agent.status) {
        this.publishAgent({ ...agent, status, longToolCall: status === 'stuck' && openToolCall }, openToolCall);
      }
    }

    for (const record of this.sessions.values()) {
      const session = sessionAt(record, now);
      if (session !== record.session) {
        record.session = session;
        this.emit('msg', { type: 'session', session });
      }
    }
  }

  snapshot(): Extract<ServerMsg, { type: 'snapshot' }> {
    const providers = this.readProviders();
    return structuredClone({
      type: 'snapshot',
      terminals: [],
      sessions: Array.from(this.sessions.values(), ({ session }) => session),
      agents: Array.from(this.agents.values(), ({ agent }) => agent),
      agentRuns: this.readAgentRuns(),
      limits: this.limits,
      daily: this.readDaily(),
      settings: this.settings,
      controlled: this.readControlled(),
      providers,
      workspaces: this.readWorkspaces(),
      layouts: this.readLayouts(),
      ...this.readCurrentLayout(),
      ...(this.readRoles && { roles: this.readRoles(providers) }),
    });
  }

  applySettings(settings: ServerSettings): void {
    const validated = parseSettings(settings, 'reject');
    const thresholdChanged = validated.limitPct !== this.settings.limitPct;
    this.settings = validated;
    if (thresholdChanged) this.updateLimitWindows(false);
    this.emit('msg', { type: 'settings', settings: this.settings });
  }

  private runningStatus(lastEventAt: number, now: number): 'run' | 'stuck' {
    return now - lastEventAt >= this.settings.stuckMinutes * minuteMs ? 'stuck' : 'run';
  }

  private publishAgent(agent: Agent, openToolCall: boolean): void {
    const previous: AgentStatus | undefined = this.agents.get(agent.id)?.agent.status;
    this.agents.set(agent.id, { agent, openToolCall });
    this.emit('msg', { type: 'agent', agent });

    const { status, provider, task, id } = agent;
    if ((previous === 'run' || previous === 'stuck') && status !== previous && status !== 'run') {
      this.emit('msg', { type: 'event', kind: status, msg: encode({ k: 'agent', provider, task, status }), agentId: id });
    }
  }

  private updateLimitWindows(notify: boolean): EventMessage[] {
    const events: EventMessage[] = [];
    for (const [label, window] of limitWindows(this.limits)) {
      if (window === null || window.usedPct < this.settings.limitPct) {
        this.aboveLimit.delete(label);
      } else if (!this.aboveLimit.has(label)) {
        this.aboveLimit.add(label);
        if (notify) {
          events.push({ type: 'event', kind: 'limit', msg: encode({ k: 'limit', window: label, pct: window.usedPct }), agentId: null });
        }
      }
    }
    return events;
  }
}
