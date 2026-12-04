import { posix, win32 } from 'node:path';
import type { Agent, Session } from '../../shared/types';
import type { CliCall } from './readers/claude';
import { normalizeWorkspacePath } from './workspaces/path';

interface LinkingInput {
  claude: { sessionId: string; cwd: string; calls: CliCall[] }[];
  codex: { id: string; sessionId: string; cwd: string; ts: number; originator: string }[];
  agy: { id: string; cwd: string | null; ts: number }[];
}

type AgentLink = Pick<Agent, 'sessionId' | 'link'> & { isSubagent: boolean };

const LINK_WINDOW_MS = 120_000;

export function createWorktreeSessionLinker(runs: readonly { id: string; path: string }[], platform = process.platform) {
  const paths = platform === 'win32' ? win32 : posix;
  const owners = new Map<string, string | null>();
  for (const run of runs) {
    const worktree = normalizeWorkspacePath(run.path, platform);
    if (worktree) owners.set(worktree.key, owners.has(worktree.key) ? null : run.id);
  }

  return <T extends Pick<Session, 'agentRunId'> & { cwd: string | null }>(session: T): T => {
    let folder = session.cwd ? normalizeWorkspacePath(session.cwd, platform)?.key : undefined;
    while (folder) {
      const owner = owners.get(folder);
      if (owner !== undefined) return owner === null ? session : { ...session, agentRunId: owner };
      const parent = paths.dirname(folder);
      if (parent === folder) break;
      folder = parent;
    }
    return session;
  };
}

function normalizeCwd(cwd: string): string {
  return win32.normalize(cwd).replace(/\\$/, '').toLowerCase();
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function linkAgents(input: LinkingInput): Map<string, AgentLink> {
  const calls = input.claude.flatMap(({ sessionId, cwd, calls }) => {
    const normalizedCwd = normalizeCwd(cwd);
    return calls.map((call) => ({ ...call, sessionId, cwd: normalizedCwd, matched: false }));
  }).sort((a, b) => b.ts - a.ts || compareIds(a.sessionId, b.sessionId) || compareIds(a.toolUseId, b.toolUseId));

  const agents = [
    ...input.codex.map((agent) => ({ ...agent, provider: 'codex' as const })),
    ...input.agy.map((agent) => ({ ...agent, provider: 'agy' as const })),
  ].sort((a, b) => a.ts - b.ts || compareIds(a.id, b.id));

  const links = new Map<string, AgentLink>();
  for (const agent of agents) {
    const exact = agent.provider === 'codex' ? calls.find((call) =>
      !call.matched && call.provider === 'codex' && call.resultSessionId === agent.sessionId,
    ) : undefined;

    if (exact) {
      exact.matched = true;
      links.set(agent.id, { sessionId: exact.sessionId, link: 'exact', isSubagent: true });
    } else {
      links.set(agent.id, {
        sessionId: null,
        link: 'none',
        isSubagent: agent.provider === 'codex' && agent.originator === 'codex_exec',
      });
    }
  }

  // An earlier start is closer to any call shared with a later start.
  for (const agent of agents) {
    if (links.get(agent.id)?.link === 'exact' || agent.cwd === null) continue;

    const cwd = normalizeCwd(agent.cwd);
    const closest = calls.find((call) =>
      // A call that already names its result session belongs to that session only,
      // even when that session is not loaded; never hand it to an unrelated agent.
      !call.matched && !call.resultSessionId && call.provider === agent.provider && call.cwd === cwd &&
      call.ts <= agent.ts && agent.ts - call.ts <= LINK_WINDOW_MS,
    );
    if (!closest) continue;

    closest.matched = true;
    links.set(agent.id, { sessionId: closest.sessionId, link: 'heuristic', isSubagent: true });
  }

  return links;
}
