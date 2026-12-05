import type { Agent, AgentStatus } from '@shared/types';
import { Mascot } from '../mascots';
import type { TerminalTab } from './Terminal';
import { useT } from '../i18n';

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
  const t = useT();
  const { provider, model, status, task, tokens, diff } = agent;
  const label = t(`status.${status}`);
  const providerModel = `${provider} · ${model ?? '—'}`;
  const title = task || '—';
  const step = `${agent.now || '—'}${agent.longToolCall ? t('card.longTool') : ''}`;
  const duration = formatDuration(agent, now);
  const projectLine = t('card.steps', { project, n: agent.steps });
  const diffChip = t('diff.files', { n: diff.files });
  const diffSummary = `${diffChip} +${diff.added} -${diff.removed}`;
  return (
    <div className={`card agent-card ${provider} ${status}`} onClick={onOpen ? () => onOpen('conv') : undefined}>
      {onOpen && <button type="button" className="card-open" aria-label={t('card.openConversation', { title })} />}
      <div className="head">
        <Mascot provider={provider} />
        <div>
          <div className="prov">
            <span className="card-text mono" title={providerModel}>{providerModel}</span>
            {agent.link === 'heuristic' && <span className="badge card-text" title={t('card.heuristic')}>{t('card.heuristic')}</span>}
          </div>
          <div className="task card-text" title={title}>{title}</div>
        </div>
        <span className={`st ${status}`} title={label}>
          <i /><span className="card-text">{label}</span>
        </span>
      </div>
      <div className="now card-text" title={step}>{step}</div>
      <div className="stats">
        <div>
          <span className="card-text" title={t('card.input')}>{t('card.input')}</span>
          <b className="card-text" title={String(tokens?.input ?? '—')} data-live={status === 'run' ? '' : undefined}>
            {formatTokens(tokens?.input ?? null)}
          </b>
        </div>
        <div>
          <span className="card-text" title={t('card.output')}>{t('card.output')}</span>
          <b className="card-text" title={String(tokens?.output ?? '—')}>{formatTokens(tokens?.output ?? null)}</b>
        </div>
        <div>
          <span className="card-text" title={t('card.cache')}>{t('card.cache')}</span>
          <b className="card-text" title={String(tokens?.cache ?? '—')}>{formatTokens(tokens?.cache ?? null)}</b>
        </div>
        <div>
          <span className="card-text" title={t('card.duration')}>{t('card.duration')}</span>
          <b className="card-text" title={duration} data-tt={isLive(agent) ? '' : undefined}>{duration}</b>
        </div>
      </div>
      <div className="foot">
        <span className="card-text" title={agent.cwd ? `${projectLine}\n${agent.cwd}` : projectLine}>{projectLine}</span>
        {onOpen ? (
          <button type="button" className="dchip card-text" title={diffSummary} aria-label={t('card.openChanges', { summary: diffSummary })}
            onClick={event => { event.stopPropagation(); onOpen('diff'); }}>
            {diffChip} <span className="a">+{diff.added}</span> <span className="d">-{diff.removed}</span>
          </button>
        ) : (
          <span className="dchip card-text" title={diffSummary}>
            {diffChip} <span className="a">+{diff.added}</span> <span className="d">-{diff.removed}</span>
          </span>
        )}
      </div>
    </div>
  );
}
