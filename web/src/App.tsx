import { useEffect, useMemo, useState } from 'react';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { Agent, Session } from '@shared/types';
import { AgentGrid } from './components/AgentGrid';
import { isLive } from './components/AgentCard';
import { LimitCards } from './components/LimitCards';
import {
  contextColor, countStatuses, formatContext, formatStart, providerName, SessionGrid, workspaceKey,
} from './components/SessionGrid';
import type { SessionEntry } from './components/SessionGrid';
import { Sidebar } from './components/Sidebar';
import { Mascot } from './mascots';
import { useDash } from './ws';

function parentDirectory(cwd: string) {
  const root = cwd.match(/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?|[\\/])/i)?.[0] ?? '';
  const rest = cwd.slice(root.length).replace(/[\\/]+$/, '');
  const separator = Math.max(rest.lastIndexOf('\\'), rest.lastIndexOf('/'));
  return separator < 0 ? root : root + rest.slice(0, separator);
}

function normalizeDirectory(directory: string | null) {
  const path = directory?.replaceAll('\\', '/').toLowerCase() ?? '';
  const root = path.match(/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/?|\/)/)?.[0] ?? '';
  const parts: string[] = [];
  for (const part of path.slice(root.length).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else if (part !== '..' || !root) parts.push(part);
  }
  return (root && !root.endsWith('/') ? root + '/' : root) + parts.join('/');
}

function sessionEntries(sessions: Session[], agents: Agent[], projectsRoot: string | null) {
  const root = normalizeDirectory(projectsRoot);
  if (!root) return [];
  const prefix = root.endsWith('/') ? root : root + '/';
  const isInsideProjects = (directory: string | null) => {
    const path = normalizeDirectory(directory);
    return path === root || path.startsWith(prefix);
  };
  const entries = new Map<string, SessionEntry>();
  const workspaces = new Map<string, string>();
  for (const session of sessions) {
    if (!isInsideProjects(session.cwd || session.workspace)) continue;
    entries.set(session.id, { session, agents: [] });
    if (session.cwd && session.workspace) {
      workspaces.set(workspaceKey(parentDirectory(session.cwd)), session.workspace);
    }
  }

  const unmatched = new Map<string, SessionEntry>();
  for (const agent of agents) {
    if (agent.sessionId !== null) {
      entries.get(agent.sessionId)?.agents.push(agent);
      continue;
    }
    if (!isInsideProjects(agent.cwd)) continue;
    const directory = parentDirectory(agent.cwd ?? '');
    const key = workspaceKey(directory);
    const workspace = workspaces.get(key) ?? (directory || '—');
    const id = `unmatched:${workspaceKey(workspace)}`;
    let entry = unmatched.get(id);
    if (!entry) {
      entry = {
        session: {
          id, provider: agent.provider, model: null, project: 'Eşleşmeyen', workspace, cwd: directory,
          startedAt: agent.startedAt, active: true, endedAt: null, contextPct: null, tokens: null, agentIds: [],
        },
        agents: [],
        virtual: true,
      };
      unmatched.set(id, entry);
    }
    entry.agents.push(agent);
    entry.session.agentIds.push(agent.id);
    entry.session.startedAt = Math.min(entry.session.startedAt, agent.startedAt);
  }
  return [...entries.values(), ...unmatched.values()];
}

function localDay(timestamp: number) {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function SessionHeader({ selected, active }: { selected?: SessionEntry; active: SessionEntry[] }) {
  if (!selected) {
    const agents = active.flatMap(entry => entry.agents);
    const { run, stuck } = countStatuses(agents);
    return (
      <section className="sesshead" id="sesshead">
        <div>
          <h2>Tüm aktif oturumlar</h2>
          <div className="meta">
            <span><b>{active.length}</b> oturum</span>
            <span><b>{agents.length}</b> alt ajan</span>
            <span><b>{run}</b> çalışıyor</span>
            <span><b style={{ color: 'var(--warn)' }}>{stuck}</b> takıldı</span>
          </div>
        </div>
      </section>
    );
  }

  const { provider, model, project, startedAt, contextPct } = selected.session;
  return (
    <section className="sesshead" id="sesshead">
      <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
        <Mascot provider={provider} size={40} />
        <div>
          <h2>{project || '—'}</h2>
          <div className="meta">
            <span>{providerName[provider]} · <b>{model ?? '—'}</b></span>
            <span>başlangıç <b>{formatStart(startedAt)}</b></span>
            <span>bağlam <b style={{ color: contextColor(contextPct) }}>{formatContext(contextPct)}</b></span>
          </div>
        </div>
      </div>
      {!selected.virtual && <button type="button" className="btn" disabled>Ana oturumu aç ›</button>}
    </section>
  );
}

export function App() {
  const { agents, sessions, limits, daily, settings, connected, latencyMs } = useDash();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const projectsRoot = settings?.projectsRoot ?? null;
  const active = useMemo(
    () => sessionEntries(sessions, agents, projectsRoot).filter(entry => entry.session.active),
    [sessions, agents, projectsRoot],
  );
  const day = localDay(now);
  const selected = active.find(entry => entry.session.id === selectedId);
  const usage = daily.find(row => row.day === day);
  const today = usage ? usage.claude + usage.codex + usage.agy : null;
  const claudeActive = sessions.some(session => session.provider === 'claude' && session.active);
  const codexActive = sessions.some(session => session.provider === 'codex' && session.active) ||
    agents.some(agent => agent.provider === 'codex' && isLive(agent));

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="app">
      <Sidebar active={active} selected={selected?.session.id ?? null} connected={connected}
        latencyMs={latencyMs} onPick={setSelectedId} />
      <main>
        <LimitCards limits={limits} now={now} threshold={settings?.limitPct ?? DEFAULT_SETTINGS.limitPct}
          agyIntervalMin={settings?.agyIntervalMin ?? DEFAULT_SETTINGS.agyIntervalMin}
          connected={connected} claudeActive={claudeActive} codexActive={codexActive} />
        <SessionHeader selected={selected} active={active} />
        {selected ? <AgentGrid key={selected.session.id} entry={selected} now={now} today={today} /> :
          <SessionGrid entries={active} onPick={setSelectedId} />}
      </main>
    </div>
  );
}
