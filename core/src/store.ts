import { EventEmitter } from 'node:events';
import type {
  ProviderInfo, Workspace,
  Agent, AgentStatus, ControlledSession, DailyTokens, EventText, LimitKey, Limits, LimitWindow, ServerMsg, ServerSettings, Session,
} from '../../shared/types';
import { DEFAULT_SETTINGS, parseSettings } from './settings';

type AgentInput = Omit<Agent, 'status' | 'longToolCall'> & {
  finished: 'done' | 'err' | null;
  openToolCall: boolean;
};
type AgentRecord = { agent: Agent; openToolCall: boolean };
type SessionRecord = { session: Session; mtime?: number };
type EventMessage = Extract<ServerMsg, { type: 'event' }>;

const minuteMs = 60_000;
const sessionIdleMs = 10 * minuteMs;
const encode = (text: EventText) => JSON.stringify(text);

function sessionAt(session: Session, mtime: number, now: number): Session {
  const active = now - mtime < sessionIdleMs;
  const endedAt = active ? null : mtime;
  if (session.active === active && session.endedAt === endedAt) return session;
  return { ...session, active, endedAt };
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

  /** Codex and agy readers can supply transcript mtime for automatic expiry. */
  upsertSession(session: Session, mtime?: number, now?: number): void {
    if (session.provider === 'claude') {
      mtime = undefined;
    } else {
      mtime ??= this.sessions.get(session.id)?.mtime;
    }
    if (mtime !== undefined) {
      session = sessionAt(session, mtime, now ?? this.lastTickAt ?? mtime);
    }
    this.sessions.set(session.id, { session, mtime });
    this.emit('msg', { type: 'session', session });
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
      if (record.mtime === undefined) continue;
      const session = sessionAt(record.session, record.mtime, now);
      if (session !== record.session) {
        record.session = session;
        this.emit('msg', { type: 'session', session });
      }
    }
  }

  snapshot(): Extract<ServerMsg, { type: 'snapshot' }> {
    return structuredClone({
      type: 'snapshot',
      sessions: Array.from(this.sessions.values(), ({ session }) => session),
      agents: Array.from(this.agents.values(), ({ agent }) => agent),
      limits: this.limits,
      daily: this.readDaily(),
      settings: this.settings,
      controlled: this.readControlled(),
      providers: this.readProviders(),
      workspaces: this.readWorkspaces(),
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
