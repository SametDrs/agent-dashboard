import { useT } from '../../i18n';
import { useDockView } from '../../layout/DockContext';
import { ChildAgentTree } from '../ChildAgentTree';

export function AgentsPanel() {
  const t = useT();
  const { chatId, chatRoot, agentRuns, visibleSessions, nativeChildren, worktreeReaders, orphanedReviews, pickSession, changeDialog } = useDockView();
  return <div className="agents-panel">
    {chatRoot && chatId && <ChildAgentTree parent={chatRoot} runs={agentRuns} children={visibleSessions} native={nativeChildren}
      selectedId={chatId} onChild={pickSession} onReview={id => changeDialog({ type: 'worktree', id })}
      readers={worktreeReaders} onReader={id => changeDialog({ type: 'session', id, tab: 'conv', parentId: chatRoot.id })}
      onNative={id => changeDialog({ type: 'agent', id, tab: 'conv', parentId: chatRoot.id })} />}
    {!!orphanedReviews.length && <section className="child-agents" aria-label={t('worktree.pending')}>
      <h3>{t('worktree.pending')}</h3>
      <ul>{orphanedReviews.map(run => <li key={run.id}>
        <strong>{run.role}</strong> {run.taskPreview}{' '}
        <button type="button" className="btn" onClick={() => changeDialog({ type: 'worktree', id: run.id })}>{t('worktree.review')}</button>
      </li>)}</ul>
    </section>}
  </div>;
}
