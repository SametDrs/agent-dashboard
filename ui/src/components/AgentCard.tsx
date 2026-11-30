import type { Agent, AgentStatus } from '@shared/types';
import { Mascot } from '../mascots';
import type { TerminalTab } from './Terminal';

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

export function formatDuration(agent: Agent, now: number) {
  if (!agent.startedAt) return '—';
  const seconds = Math.max(0, Math.floor(((agent.endedAt ?? now) - agent.startedAt) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function AgentCard({ agent, project, now, onOpen }: {
  agent: Agent;
  project: string;
  now: number;
  onOpen?: (tab: TerminalTab) => void;
}) {
  const { provider, model, status, task, tokens, diff } = agent;
  const providerModel = `${provider} · ${model ?? '—'}`;
  const title = task || '—';
  const step = `${agent.now || '—'}${agent.longToolCall ? ' · uzun araç çağrısı' : ''}`;
  const duration = formatDuration(agent, now);
  const projectLine = `${project} · ${agent.steps} adım`;
  const diffSummary = `± ${diff.files} dosya +${diff.added} -${diff.removed}`;
  return (
    <div className={`card agent-card ${provider} ${status}`} onClick={onOpen ? () => onOpen('conv') : undefined}>
      {onOpen && <button type="button" className="card-open" aria-label={`Konuşmayı aç · ${title}`} />}
      <div className="head">
        <Mascot provider={provider} />
        <div>
          <div className="prov">
            <span className="card-text" title={providerModel}>{providerModel}</span>
            {agent.link === 'heuristic' && <span className="badge card-text" title="≈ eşleşme">≈ eşleşme</span>}
          </div>
          <div className="task card-text" title={title}>{title}</div>
        </div>
        <span className={`st ${status}`} title={statusLabel[status]}>
          <i /><span className="card-text">{statusLabel[status]}</span>
        </span>
      </div>
      <div className="now card-text" title={step}>{step}</div>
      <div className="stats">
        <div>
          <span className="card-text" title="Giriş">Giriş</span>
          <b className="card-text" title={String(tokens?.input ?? '—')} data-live={status === 'run' ? '' : undefined}>
            {formatTokens(tokens?.input ?? null)}
          </b>
        </div>
        <div>
          <span className="card-text" title="Çıkış">Çıkış</span>
          <b className="card-text" title={String(tokens?.output ?? '—')}>{formatTokens(tokens?.output ?? null)}</b>
        </div>
        <div>
          <span className="card-text" title="Önbellek">Önbellek</span>
          <b className="card-text" title={String(tokens?.cache ?? '—')}>{formatTokens(tokens?.cache ?? null)}</b>
        </div>
        <div>
          <span className="card-text" title="Süre">Süre</span>
          <b className="card-text" title={duration} data-tt={isLive(agent) ? '' : undefined}>{duration}</b>
        </div>
      </div>
      <div className="foot">
        <span className="card-text" title={agent.cwd ? `${projectLine}\n${agent.cwd}` : projectLine}>{projectLine}</span>
        {onOpen ? (
          <button type="button" className="dchip card-text" title={diffSummary} aria-label={`Değişiklikleri aç · ${diffSummary}`}
            onClick={event => { event.stopPropagation(); onOpen('diff'); }}>
            ± {diff.files} dosya <span className="a">+{diff.added}</span> <span className="d">-{diff.removed}</span>
          </button>
        ) : (
          <span className="dchip card-text" title={diffSummary}>
            ± {diff.files} dosya <span className="a">+{diff.added}</span> <span className="d">-{diff.removed}</span>
          </span>
        )}
      </div>
    </div>
  );
}
