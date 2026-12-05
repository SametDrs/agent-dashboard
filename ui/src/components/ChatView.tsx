import { useEffect, useLayoutEffect, useRef } from 'react';
import type { ChatItem } from '@shared/types';
import { send, useCore } from '../coreStore';
import { useT } from '../i18n';
import { usePanelVisible, type ApprovalReveal } from '../layout/DockContext';
import { ApprovalCard } from './ApprovalCard';
import { ChatItems } from './ChatItems';
import { Composer, currentModel } from './Composer';
import { projectName, providerName } from './SessionGrid';
import { EmptyState } from './ui/State';

const pinnedSlack = 40;
const emptyItems: ChatItem[] = [];

export function formatTokenCount(value: number) {
  if (value < 1000) return String(Math.round(value));
  const k = Math.round((value / 1000) * 10) / 10;
  return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
}

interface ChatViewProps {
  sessionId: string;
  onSettings: () => void;
  onNew?: () => void;
  onHandoff?: (sessionId: string) => void;
  onRole?: (name?: string, task?: string) => void;
  onParent?: () => void;
  onDiff?: () => void;
  approvalToShow?: ApprovalReveal;
  onApprovalShown?: (reveal: ApprovalReveal) => void;
}

export function ChatView({ sessionId, onSettings, onNew, onHandoff, onRole, onParent, onDiff, approvalToShow, onApprovalShown }: ChatViewProps) {
  const t = useT();
  const visible = usePanelVisible('chat');
  const { controlled, chat, connected, snapshotEpoch, providers, settings } = useCore();
  const session = controlled.find(item => item.id === sessionId);
  const state = chat[sessionId];
  const items = state?.items ?? emptyItems;
  const delta = state?.delta ?? '';
  const scroller = useRef<HTMLDivElement>(null);
  const approvals = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastHeight = useRef(0);
  const lastTop = useRef(0);
  const firstSeq = useRef<number | undefined>(undefined);
  const firstEntry = useRef<{ element: HTMLElement; top: number } | undefined>(undefined);

  useEffect(() => {
    if (!connected) return;
    send({ type: 'chatSubscribe', sessionId });
    return () => send({ type: 'chatUnsubscribe', sessionId });
  }, [sessionId, connected, snapshotEpoch]);

  // Stay at the bottom unless the user scrolled up; an older page keeps the view where it was.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!visible || !el?.isConnected) return;
    const first = items[0]?.seq;
    const height = el.scrollHeight;
    if (firstSeq.current !== undefined && first !== undefined && first < firstSeq.current && !pinned.current) {
      // Use the original entry's movement so streaming at the end does not count as prepended height.
      const anchor = firstEntry.current;
      const addedAbove = anchor?.element.parentElement === el ? anchor.element.offsetTop - anchor.top : height - lastHeight.current;
      el.scrollTop = lastTop.current + addedAbove;
    } else if (pinned.current) {
      el.scrollTop = height;
    } else {
      el.scrollTop = lastTop.current;
    }
    firstSeq.current = first;
    const entry = el.querySelector<HTMLElement>(':scope > :not(.loadolder, .chat-empty, .delta)');
    firstEntry.current = entry ? { element: entry, top: entry.offsetTop } : undefined;
    lastHeight.current = height;
    lastTop.current = el.scrollTop;
  }, [visible, items, delta]);

  const oldestFirst = session?.pending.slice().sort((a, b) => a.createdAt - b.createdAt) ?? [];
  const oldestId = oldestFirst[0]?.id;
  useEffect(() => {
    const element = approvals.current;
    if (!visible || !element?.isConnected || !approvalToShow) return;
    if (approvalToShow.id === oldestId) {
      element.scrollTop = 0;
      element.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      element.focus({ preventScroll: true });
      if (document.activeElement !== element) return;
    }
    onApprovalShown?.(approvalToShow);
  }, [visible, approvalToShow, oldestId, onApprovalShown]);

  if (!session) return <section className="chatview"><EmptyState title={t('ctl.error.unknown-session')} /></section>;

  const model = currentModel(session) || '—';
  return (
    <section className="chatview" aria-label={session.title}>
      <header className="chathead">
        <div>
          <div className="chathead-title">
            <h2>{session.title || projectName(session.cwd)}</h2>
            <span className={`badge pbadge ${session.provider}`}>{providerName[session.provider]}</span>
            {onParent && <button type="button" className="btn" onClick={onParent}>{t('role.backToParent')}</button>}
            {onDiff && <button type="button" className="btn" onClick={onDiff}>{t('role.viewDiff')}</button>}
          </div>
          <div className="meta">
            <span className="mono" title={session.cwd}>{projectName(session.cwd)}</span>
            <span><b className="mono">{model}</b></span>
            <span className={`cstatus ${session.status}`}><i />{t(`chat.status.${session.status}`)}</span>
            {session.tokens != null && session.contextWindow != null && (
              <span>{t('chat.context')} <b>{formatTokenCount(session.tokens)} / {formatTokenCount(session.contextWindow)}</b></span>
            )}
            {session.tokens != null && session.contextWindow == null && (
              <span>{t('chat.tokens')} <b>{formatTokenCount(session.tokens)}</b></span>
            )}
            {session.costUsd != null && <span>{t('chat.cost')} <b>${session.costUsd.toFixed(4)}</b></span>}
          </div>
        </div>
        {!session.parentId && session.orchestration && session.orchestration !== 'available' && session.orchestration !== 'child-session' &&
          <p className="cmuted orchestration-status">{t(`role.mcp.${session.orchestration}`)}</p>}
      </header>
      <div className="chatscroll" ref={scroller} role="log" aria-label={t('chat.messages')}
        onScroll={event => {
          const el = event.currentTarget;
          if (!visible || !el.isConnected || document.visibilityState !== 'visible') return;
          lastHeight.current = el.scrollHeight;
          lastTop.current = el.scrollTop;
          pinned.current = lastHeight.current - lastTop.current - el.clientHeight < pinnedSlack;
        }}>
        {state?.hasMore && items.length > 0 && (
          <button type="button" className="btn loadolder"
            onClick={() => send({ type: 'chatOlder', sessionId, beforeSeq: items[0].seq })}>{t('chat.loadOlder')}</button>
        )}
        {!items.length && !delta && <p className="chat-empty">{t('chat.empty')}</p>}
        <ChatItems items={items} live={session.status === 'running' || session.status === 'waiting'} provider={session.provider} />
        {delta && <div className="msg assistant delta">{delta}</div>}
      </div>
      {/* Pinned above the composer, outside the scroll area, so a pending approval cannot scroll away. */}
      <div className="chat-approvals" ref={approvals} tabIndex={-1} data-slot="approvals" aria-label={t('chat.approvals')}>
        {oldestFirst.map(approval => <ApprovalCard key={approval.id} approval={approval} provider={session.provider} />)}
      </div>
      <Composer key={sessionId} session={session} onSettings={onSettings}
        providers={providers.filter(info => settings?.enabledProviders?.[info.provider] !== false)} providersKnown={connected}
        onNew={onNew} onHandoff={onHandoff} onRole={onRole} />
    </section>
  );
}
