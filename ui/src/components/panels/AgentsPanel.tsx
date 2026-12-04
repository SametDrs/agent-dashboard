import { useT } from '../../i18n';
import { useDockView } from '../../layout/DockContext';
import { ChildAgentTree } from '../ChildAgentTree';
import { canReviewWorktree } from '../WorktreeReview';

export function AgentsPanel() {
  const t = useT();
  const { chatId, chatRoot, agentRuns, visibleSessions, nativeChildren, worktreeReaders, orphanedRuns, pickSession, changeDialog } = useDockView();
  return <div className="agents-panel">
    {chatRoot && chatId && <ChildAgentTree parent={chatRoot} runs={agentRuns} children={visibleSessions} native={nativeChildren}
      selectedId={chatId} onChild={pickSession} onReview={id => changeDialog({ type: 'worktree', id })}
      readers={worktreeReaders} onReader={id => changeDialog({ type: 'session', id, tab: 'conv', parentId: chatRoot.id })}
      onNative={id => changeDialog({ type: 'agent', id, tab: 'conv', parentId: chatRoot.id })} />}
    {!!orphanedRuns.length && <section className="child-agents" aria-label={t('worktree.orphaned')}>
      <h3>{t('worktree.orphaned')}</h3>
      <ul>{orphanedRuns.map(run => <li key={run.id}>
        <strong>{run.role}</strong> {run.taskPreview}{' '}
        {worktreeReaders.filter(reader => reader.agentRunId === run.id).map(reader =>
          <button key={reader.id} type="button" className="btn" onClick={() => changeDialog({ type: 'session', id: reader.id, tab: 'conv' })}>
            {reader.project || t('role.childSession')}
          </button>)}
        {canReviewWorktree(run) && <button type="button" className="btn"
          onClick={() => changeDialog({ type: 'worktree', id: run.id })}>{t('worktree.review')}</button>}
      </li>)}</ul>
    </section>}
  </div>;
}
