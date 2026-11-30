import { useEffect, useLayoutEffect, useRef } from 'react';
import { send, useCore } from '../coreStore';
import { useT } from '../i18n';
import { ApprovalCard } from './ApprovalCard';
import { ChatItems } from './ChatItems';
import { Composer, currentModel } from './Composer';
import { projectName } from './SessionGrid';

const pinnedSlack = 40;

export function ChatView({ sessionId, onSettings }: { sessionId: string; onSettings: () => void }) {
  const t = useT();
  const { controlled, chat, connected, snapshotEpoch } = useCore();
  const session = controlled.find(item => item.id === sessionId);
  const state = chat[sessionId];
  const items = state?.items ?? [];
  const delta = state?.delta ?? '';
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastHeight = useRef(0);
  const firstSeq = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!connected) return;
    send({ type: 'chatSubscribe', sessionId });
    return () => send({ type: 'chatUnsubscribe', sessionId });
  }, [sessionId, connected, snapshotEpoch]);

  // Stay at the bottom unless the user scrolled up; an older page keeps the view where it was.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const first = items[0]?.seq;
    if (firstSeq.current !== undefined && first !== undefined && first < firstSeq.current && !pinned.current) {
      el.scrollTop += el.scrollHeight - lastHeight.current;
    } else if (pinned.current) {
      el.scrollTop = el.scrollHeight;
    }
    firstSeq.current = first;
    lastHeight.current = el.scrollHeight;
  }, [items, delta]);

  if (!session) return <section className="chatview"><div className="empty">{t('ctl.error.unknown-session')}</div></section>;

  const model = currentModel(session) || '—';
  return (
    <section className="chatview" aria-label={session.title}>
      <header className="chathead">
        <div>
          <h2>{session.title || projectName(session.cwd)}</h2>
          <div className="meta">
            <span title={session.cwd}>{projectName(session.cwd)}</span>
            <span><b>{model}</b></span>
            <span className={`cstatus ${session.status}`}><i />{t(`chat.status.${session.status}`)}</span>
            {session.costUsd !== null && <span>{t('chat.cost')} <b>${session.costUsd.toFixed(4)}</b></span>}
          </div>
        </div>
      </header>
      <div className="chatscroll" ref={scroller} role="log" aria-label={t('chat.messages')}
        onScroll={event => {
          const el = event.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < pinnedSlack;
        }}>
        {state?.hasMore && items.length > 0 && (
          <button type="button" className="btn loadolder"
            onClick={() => send({ type: 'chatOlder', sessionId, beforeSeq: items[0].seq })}>{t('chat.loadOlder')}</button>
        )}
        {!items.length && !delta && <div className="empty">{t('chat.empty')}</div>}
        <ChatItems items={items} live={session.status === 'running' || session.status === 'waiting'} />
        {delta && <div className="msg assistant delta">{delta}</div>}
      </div>
      {/* Pinned above the composer, outside the scroll area, so a pending approval cannot scroll away. */}
      <div className="chat-approvals" data-slot="approvals" aria-label={t('chat.approvals')}>
        {session.pending.map(approval => <ApprovalCard key={approval.id} approval={approval} />)}
      </div>
      <Composer session={session} onSettings={onSettings} />
    </section>
  );
}
