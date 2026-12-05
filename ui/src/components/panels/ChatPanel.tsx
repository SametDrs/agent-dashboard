import { useLayoutEffect } from 'react';
import { useDockView, usePanelVisible } from '../../layout/DockContext';
import { useT } from '../../i18n';
import { Mascot } from '../../mascots';
import { AgentGrid } from '../AgentGrid';
import { ChatView } from '../ChatView';
import type { ExternalActions } from '../composerState';
import { contextColor, countStatuses, formatContext, formatStart, providerName, SessionGrid, type SessionEntry } from '../SessionGrid';
import { ExternalSessionActions } from '../Terminal';

function SessionHeader({ selected, active, onOpen, externalActions }: {
  selected?: SessionEntry;
  active: SessionEntry[];
  onOpen: (id: string) => void;
  externalActions?: ExternalActions;
}) {
  const t = useT();
  if (!selected) {
    const agents = active.flatMap(entry => entry.agents);
    const { run, stuck } = countStatuses(agents);
    return (
      <section className="sesshead" id="sesshead">
        <div>
          <h2>{t('header.all')}</h2>
          <div className="meta">
            <span><b>{active.length}</b> {t('header.sessions')}</span>
            <span><b>{agents.length}</b> {t('header.subagents')}</span>
            <span><b>{run}</b> {t('header.running')}</span>
            <span><b style={{ color: 'var(--color-warning)' }}>{stuck}</b> {t('header.stuck')}</span>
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
            <span>{providerName[provider]} · <b className="mono">{model ?? '—'}</b></span>
            <span>{t('header.started')} <b>{formatStart(startedAt, t('locale'))}</b></span>
            <span>{t('header.context')} <b style={{ color: contextColor(contextPct) }}>{formatContext(contextPct)}</b></span>
          </div>
        </div>
      </div>
      {!selected.virtual && <div className="external-actions">
        <div className="external-buttons">
          <button type="button" className="btn" onClick={() => onOpen(selected.session.id)}>{t('header.openMain')}</button>
        </div>
        {externalActions && <ExternalSessionActions actions={externalActions} />}
      </div>}
    </section>
  );
}

export function ChatPanel() {
  const view = useDockView();
  const { chatId, activeSessionId, chatSession, chatRoot, selected, active, changeDialog, pickReader, pickSession, setChatPanelMounted } = view;
  const visible = usePanelVisible('chat');
  const mounted = Boolean(chatId && visible);
  useLayoutEffect(() => {
    if (!mounted) return;
    setChatPanelMounted(true);
    return () => setChatPanelMounted(false);
  }, [mounted, setChatPanelMounted]);
  if (!chatId) return <div className="reader-panel">
    <SessionHeader selected={selected} active={active} externalActions={view.readerActions}
      onOpen={id => changeDialog({ type: 'session', id, tab: 'conv' })} />
    {selected ? <AgentGrid key={selected.session.id} entry={selected} now={view.limitCards.now} today={view.today}
      onOpen={(id, tab) => changeDialog({ type: 'agent', id, tab })} /> :
      <SessionGrid entries={active} onPick={pickReader} controlled={view.links} onPickChat={pickSession} />}
  </div>;

  return <div className="workspace-chat" id="workspace-session-panel" role={activeSessionId ? 'tabpanel' : undefined}
    aria-labelledby={activeSessionId ? `workspace-session-${activeSessionId}` : undefined}>
    <ChatView key={chatId} sessionId={chatId} onSettings={() => changeDialog({ type: 'settings' })}
      approvalToShow={view.approvalToShow?.sessionId === chatId ? view.approvalToShow : undefined}
      onApprovalShown={view.approvalShown}
      onRole={chatSession === chatRoot ? view.openRole : undefined}
      onParent={chatSession?.parentId && chatRoot ? () => pickSession(chatRoot.id) : undefined}
      onDiff={chatSession?.parentId && chatSession.nativeId ? () => changeDialog({ type: 'childDiff', id: chatId, tab: 'diff' }) : undefined}
      onNew={() => {
        const sourceWorkspace = view.workspaces.find(item => item.id === chatSession?.workspaceId);
        changeDialog({ type: 'new', initialCwd: sourceWorkspace?.path ?? chatSession?.cwd ?? '' });
      }} />
  </div>;
}
