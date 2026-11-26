import type { Agent, AgentStatus } from '@shared/types';
import { Mascot } from '../mascots';

const statusLabel: Record<AgentStatus, string> = {
  run: 'çalışıyor',
  stuck: 'takıldı?',
  done: 'bitti',
  err: 'hata',
};

export function isLive(agent: Agent) {
  return agent.status === 'run' || agent.status === 'stuck';
}

export function formatTokens(value: number | null) {
  return value === null ? '—' : `${(value / 1000).toFixed(1)}k`;
}

function formatDuration(agent: Agent, now: number) {
  if (!agent.startedAt) return '—';
  const seconds = Math.max(0, Math.floor(((agent.endedAt ?? now) - agent.startedAt) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function AgentCard({ agent, project, now }: { agent: Agent; project: string; now: number }) {
  const { provider, model, status, task, tokens, diff } = agent;
  const step = agent.now || '—';
  return (
    <div className={`card ${provider} ${status}`}>
      <div className="head">
        <Mascot provider={provider} />
        <div>
          <div className="prov">
            {provider} · {model ?? '—'}{agent.link === 'heuristic' && <> <span className="badge">≈ eşleşme</span></>}
          </div>
          <div className="task">{task || '—'}</div>
        </div>
        <span className={`st ${status}`}><i />{statusLabel[status]}</span>
      </div>
      <div className="now">{step}{agent.longToolCall && ' · uzun araç çağrısı'}</div>
      <div className="stats">
        <div>Giriş<b data-live={status === 'run' ? '' : undefined}>{formatTokens(tokens?.input ?? null)}</b></div>
        <div>Çıkış<b>{formatTokens(tokens?.output ?? null)}</b></div>
        <div>Önbellek<b>{formatTokens(tokens?.cache ?? null)}</b></div>
        <div>Süre<b data-tt={isLive(agent) ? '' : undefined}>{formatDuration(agent, now)}</b></div>
      </div>
      <div className="foot">
        <span>{project} · {agent.steps} adım</span>
        <span className="dchip" title="Değişiklikleri aç">
          ± {diff.files} dosya <span className="a">+{diff.added}</span> <span className="d">-{diff.removed}</span>
        </span>
      </div>
    </div>
  );
}
