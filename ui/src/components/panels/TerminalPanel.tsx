import { useId, useRef, useState } from 'react';
import type { TerminalReplyMsg } from '@shared/types';
import { useDockView } from '../../layout/DockContext';
import { useT } from '../../i18n';
import { TermView } from '../term/TermView';
import { EmptyState, ErrorNote } from '../ui/State';

export function TerminalPanel() {
  const { terminal: { list, open, close, activeWorkspaceId } } = useDockView();
  const t = useT();
  const prefix = useId();
  const [current, select] = useState<string>();
  const [error, setError] = useState<TerminalReplyMsg['error'] | 'failure'>();
  const [opening, setOpening] = useState(false);
  const tabs = useRef<HTMLDivElement>(null);
  const selected = list.find(term => term.id === current) ?? list[0];
  async function newShell() {
    if (!activeWorkspaceId || opening) return;
    setOpening(true);
    setError(undefined);
    try {
      const reply = await open({ kind: 'shell', workspaceId: activeWorkspaceId }, { cols: 80, rows: 24 });
      if (reply.ok && reply.terminalId) select(reply.terminalId);
      else setError(reply.error ?? 'failure');
    } catch { setError('failure'); }
    finally { setOpening(false); }
  }
  return <section className="pty-panel" onKeyDown={e => {
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 't') { e.preventDefault(); if (!e.repeat) void newShell(); }
  }}>
    <div className="pty-toolbar">
      <div role="tablist" className="tabs pty-tabs" ref={tabs} aria-label={t('panel.terminal')}>
        {list.map((term, index) => <div key={term.id} className="pty-tab">
          <button type="button" role="tab" id={prefix + term.id} aria-selected={selected === term}
            tabIndex={selected === term ? 0 : -1} onClick={() => select(term.id)} onKeyDown={event => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault(); event.stopPropagation();
              const next = (index + (event.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
              select(list[next].id);
              tabs.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
            }}>
            <span className="pty-tab-title" title={term.title}>{term.title}</span>{term.exited && <span className="chip">{term.exitCode === null ? t('pty.exited') : t('pty.code', { code: term.exitCode })}</span>}
          </button>
          <button type="button" className="btn sm" aria-label={t('panel.close', { title: term.title })} onClick={() => close(term.id)}>×</button>
        </div>)}
      </div>
      <button type="button" className="btn" disabled={!activeWorkspaceId || opening} aria-describedby={!activeWorkspaceId ? prefix + 'reason' : undefined}
        onClick={() => void newShell()}>{t('pty.new')}</button>
    </div>
    {!activeWorkspaceId && <p id={prefix + 'reason'}>{t('pty.workspace')}</p>}
    {error && <ErrorNote>{t(`pty.${error}`)}</ErrorNote>}
    {selected ? <div role="tabpanel" className="pty-content" aria-labelledby={prefix + selected.id}>
      <TermView terminalId={selected.id} active label={selected.title} />
    </div> : <EmptyState title={t('pty.empty')} />}
  </section>;
}
