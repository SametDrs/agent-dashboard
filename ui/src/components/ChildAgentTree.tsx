import type { Agent, AgentRunView, ControlledSession, Session } from '@shared/types';
import { useT } from '../i18n';
import { providerName } from './SessionGrid';
import { canReviewWorktree } from './WorktreeReview';

interface ChildAgentTreeProps {
  parent: ControlledSession;
  runs: AgentRunView[];
  children: ControlledSession[];
  native: Agent[];
  selectedId: string;
  onChild: (id: string) => void;
  onNative: (id: string) => void;
  readers?: readonly Session[];
  onReader?: (id: string) => void;
  onReview?: (agentId: string) => void;
}

export function ChildAgentTree({ parent, runs, children, native, selectedId, onChild, onNative, readers, onReader, onReview }: ChildAgentTreeProps) {
  const t = useT();
  const ownedRuns = runs.filter(run => run.parentId === parent.id);
  const ownedChildren = children.filter(child => child.parentId === parent.id);
  const byId = new Map(ownedChildren.map(child => [child.id, child]));
  const extra = ownedChildren.filter(child => !ownedRuns.some(run => run.sessionId === child.id || run.id === child.agentId));
  const parentReaderId = parent.nativeId ? `${parent.provider}:${parent.nativeId}` : null;
  const ownedNative = parentReaderId ? native.filter(agent => agent.sessionId === parentReaderId) : [];
  if (!ownedRuns.length && !extra.length && !ownedNative.length) return null;

  return <section className="child-agents" aria-label={t('role.children')}>
    <h3>{t('role.children')}</h3>
    <ul>
      {ownedRuns.map(run => {
        const child = run.sessionId ? byId.get(run.sessionId) : ownedChildren.find(item => item.agentId === run.id);
        const selected = !!child && child.id === selectedId;
        const state = t(`role.state.${run.state}`);
        return <li key={run.id}>
          <div className="child-agent-line">
            {child ? <button type="button" className="btn" aria-current={selected || undefined}
              aria-label={[run.role, run.taskPreview, state].filter(Boolean).join(' · ')}
              onClick={() => onChild(child.id)}>{run.role}</button> : <strong>{run.role}</strong>}
            <span>{providerName[run.provider]}</span>
            <span>{state}</span>
          </div>
          {run.taskPreview && <p>{run.taskPreview}</p>}
          {onReader && readers?.filter(reader => reader.agentRunId === run.id).map(reader =>
            <button key={reader.id} type="button" className="btn" onClick={() => onReader(reader.id)}>
              {reader.project || t('role.childSession')}
            </button>)}
          {run.error && <p className="cerr">{t(`role.failure.${run.error}`)}</p>}
          {onReview && canReviewWorktree(run) && <button type="button" className="btn" onClick={() => onReview(run.id)}>
            {t('worktree.review')}
          </button>}
          {(run.worktree === 'merged' || run.worktree === 'discarded') && <p>{t(`worktree.${run.worktree}`)}</p>}
        </li>;
      })}
      {extra.map(child => <li key={child.id} className="child-agent-line">
        <button type="button" className="btn" aria-current={child.id === selectedId || undefined}
          onClick={() => onChild(child.id)}>{child.title || t('role.childSession')}</button>
        <span>{providerName[child.provider]}</span>
        <span>{t(`chat.status.${child.status}`)}</span>
      </li>)}
      {ownedNative.map(agent => <li key={agent.id} className="child-agent-line">
        <button type="button" className="btn" onClick={() => onNative(agent.id)}>{agent.task || t('role.nativeTranscript')}</button>
        <span>{providerName[agent.provider]}</span>
        <span>{t(`status.${agent.status}`)}</span>
        <span>{t('role.nativeTranscript')}</span>
      </li>)}
    </ul>
  </section>;
}
