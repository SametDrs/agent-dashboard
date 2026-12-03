import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ConvLine, FileDiff, Provider, Tokens } from '@shared/types';
import { onTerminal, send } from '../coreStore';
import { formatTokens } from './AgentCard';
import { DiffView } from './DiffView';
import { useT } from '../i18n';
import type { ExternalActions } from './composerState';
import { providerName } from './SessionGrid';

export type TerminalTab = 'conv' | 'diff';
export interface TerminalTarget {
  id: string;
  provider: Provider;
  model: string | null;
  task: string;
  tokens: Tokens | null;
  duration: string;
  project: string;
}

type TerminalProps = {
  target: TerminalTarget;
  connected: boolean;
  onClose: () => void;
  initialTab: TerminalTab;
  externalActions?: ExternalActions;
};

export function ExternalSessionActions({ actions, describedBy, disabled = false, onActionStart }: {
  actions: ExternalActions;
  describedBy?: string;
  disabled?: boolean;
  onActionStart?: (button: HTMLButtonElement) => boolean;
}) {
  const t = useT();
  const reasonId = useId();
  const resumeBlocked = actions.resumeReason ?? (actions.liveness === 'live' ? 'external.live'
    : actions.canResume ? undefined : 'history.resumeUnavailable');
  const resuming = actions.pending?.kind === 'resume';
  const handingOff = actions.pending?.kind === 'handoff' ? actions.pending.provider : undefined;
  return <div className="external-actions">
    <div className="external-buttons">
      <button type="button" className="btn" disabled={disabled || actions.busy || Boolean(resumeBlocked)}
        aria-busy={resuming || undefined} aria-describedby={[describedBy, resumeBlocked && reasonId].filter(Boolean).join(' ') || undefined}
        onClick={event => {
          if (onActionStart?.(event.currentTarget) !== false) actions.onResume();
        }}>{t(resuming ? 'external.resuming' : 'external.resume')}</button>
      {actions.providers.map(info => {
        const reason = actions.handoffReason ?? (!info.available ? 'external.providerUnavailable'
          : !info.capabilities.permissionModes.includes('ask') ? 'external.askUnavailable' : undefined);
        const handoffReasonId = `${reasonId}-${info.provider}`;
        return <div key={info.provider}>
          <button type="button" className="btn" disabled={disabled || actions.busy || Boolean(reason)}
            aria-busy={handingOff === info.provider || undefined}
            aria-describedby={[describedBy, reason && handoffReasonId].filter(Boolean).join(' ') || undefined}
            onClick={event => {
              if (onActionStart?.(event.currentTarget) !== false) actions.onHandoff(info.provider);
            }}>
            {t('external.handoff', { provider: providerName[info.provider] })}
          </button>
          {reason && <p id={handoffReasonId} className="cmuted">{t(reason)}</p>}
        </div>;
      })}
    </div>
    {resumeBlocked && <p id={reasonId} className="cmuted">{t(resumeBlocked)}</p>}
    {handingOff && <p className="cmuted" role="status">{t('composer.handoffPending')}</p>}
    {actions.failure && <p className="cerr" role="alert">
      {actions.failure.text}
      {actions.failure.settings && <button type="button" className="linkbtn" onClick={actions.onSettings}>{t('ctl.openSettings')}</button>}
    </p>}
  </div>;
}

export function ExternalResumeConfirm({ reopened, onCancel, onConfirm }: {
  reopened: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  const t = useT();
  const cancel = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
    cancel.current?.focus();
  }, []);
  useEffect(() => () => {
    if (document.activeElement !== document.body) return;
    opener.current?.focus({ preventScroll: true });
    if (document.activeElement === document.body) {
      const fallback = document.querySelector<HTMLElement>('.shade.open [role="dialog"] :is(input, button):enabled')
        ?? document.querySelector<HTMLElement>('main[tabindex="-1"]');
      fallback?.focus({ preventScroll: true });
    }
  }, []);
  return <div className="shade open external-confirm">
    <section className="settings" role="alertdialog" aria-modal="true" aria-labelledby="external-confirm-title"
      aria-describedby="external-confirm-warning" onKeyDown={event => {
        if (event.key !== 'Tab') return;
        if (event.target !== (event.shiftKey ? cancel.current : confirm.current)) return;
        event.preventDefault();
        (event.shiftKey ? confirm : cancel).current?.focus();
      }}>
      <div className="sh"><h3 id="external-confirm-title">{t(reopened ? 'history.confirmTitle' : 'external.confirmTitle')}</h3></div>
      <div className="sb">
        <p id="external-confirm-warning">{t('external.confirmWarning')}</p>
        <div className="external-buttons">
          <button ref={cancel} type="button" className="btn" onClick={onCancel}>{t('external.cancel')}</button>
          <button ref={confirm} type="button" className="btn primary" onClick={onConfirm}>{t('external.confirm')}</button>
        </div>
      </div>
    </section>
  </div>;
}

type Size = { w: number; h: number };
const sizeKey = 'ad-term';
const transcriptLimit = 5000;
const olderTimeout = 10_000;
let nextOlderRequestId = 0;

function loadSize(): Size | null {
  try {
    const size = JSON.parse(localStorage.getItem(sizeKey) ?? 'null');
    if (size && Number.isFinite(size.w) && size.w > 0 && Number.isFinite(size.h) && size.h > 0) {
      return { w: size.w, h: size.h };
    }
  } catch { /* Use the stylesheet size when storage is unavailable. */ }
  return null;
}

function TranscriptLine({ line }: { line: ConvLine }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const output = line.kind === 'out' && !expanded ? line.text.split(/\r?\n/) : null;
  const folded = output !== null && output.length > 40;
  return (
    <div className={`l c-${line.kind}`}>
      {folded ? output.slice(0, 40).join('\n') : line.text}
      {folded && <div><button type="button" className="linkbtn" onClick={() => setExpanded(true)}>{t('terminal.more')}</button></div>}
    </div>
  );
}

function TerminalContent({ target, connected, initialTab }: Omit<TerminalProps, 'onClose'>) {
  const t = useT();
  const [tab, setTab] = useState(initialTab);
  const [lines, setLines] = useState<ConvLine[]>([]);
  const heldLines = useRef(lines);
  const [files, setFiles] = useState<FileDiff[]>([]);
  const body = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const scrollTop = useRef(0);
  const prependAnchor = useRef<HTMLElement | null>(null);
  const pendingOlder = useRef<{ id: number; timer: ReturnType<typeof setTimeout> }>();
  const hasMore = useRef(false);
  const windowEnd = useRef<'live' | 'history' | 'loading'>('live');
  const { id, tokens, duration, project } = target;

  function clearOlder() {
    clearTimeout(pendingOlder.current?.timer);
    pendingOlder.current = undefined;
  }

  useEffect(() => {
    if (!connected) return;
    hasMore.current = false;
    const stop = onTerminal(message => {
      if (message.targetId !== id) return;
      if (message.type === 'diff') {
        setFiles(message.files);
        return;
      }
      if (message.reset) {
        clearOlder();
        windowEnd.current = 'live';
        hasMore.current = message.hasMore || message.lines.length > transcriptLimit;
        prependAnchor.current = null;
        heldLines.current = message.lines.slice(-transcriptLimit);
      } else if (message.older) {
        if (!pendingOlder.current || message.requestId !== pendingOlder.current.id) return;
        clearOlder();
        hasMore.current = message.hasMore;
        if (!message.lines.length) return;
        prependAnchor.current ??= (body.current?.firstElementChild as HTMLElement | null) ?? null;
        const prepended = [...message.lines, ...heldLines.current];
        if (prepended.length > transcriptLimit) windowEnd.current = 'history';
        heldLines.current = prepended.slice(0, transcriptLimit);
      } else if (windowEnd.current === 'live' && message.lines.length) {
        const appended = [...heldLines.current, ...message.lines];
        if (appended.length > transcriptLimit) {
          clearOlder();
          hasMore.current = true;
        }
        heldLines.current = appended.slice(-transcriptLimit);
      } else {
        return;
      }
      setLines(heldLines.current);
    });
    send({ type: 'subscribe', targetId: id });
    return () => {
      stop();
      clearOlder();
      send({ type: 'unsubscribe', targetId: id });
    };
  }, [connected, id]);

  useLayoutEffect(() => {
    const viewport = body.current;
    if (!viewport || tab !== 'conv') return;
    const anchor = prependAnchor.current;
    const first = viewport.firstElementChild as HTMLElement | null;
    if (anchor && first && viewport.contains(anchor)) scrollTop.current += anchor.offsetTop - first.offsetTop;
    prependAnchor.current = null;
    viewport.scrollTop = follow.current ? viewport.scrollHeight : scrollTop.current;
    scrollTop.current = viewport.scrollTop;
  }, [lines, tab]);

  function requestOlder() {
    const first = lines[0];
    if (!connected || !first || !hasMore.current || pendingOlder.current || first !== heldLines.current[0]) return;
    const requestId = ++nextOlderRequestId;
    pendingOlder.current = { id: requestId, timer: setTimeout(clearOlder, olderTimeout) };
    follow.current = false;
    send({ type: 'older', targetId: id, beforeSeq: first.seq, requestId });
  }

  return (
    <>
      <div className="ttabs">
        <button type="button" id="tt1" className={tab === 'conv' ? 'on' : undefined} aria-pressed={tab === 'conv'}
          onClick={() => setTab('conv')}>{t('terminal.conv')}</button>
        <button type="button" id="tt2" className={tab === 'diff' ? 'on' : undefined} aria-pressed={tab === 'diff'}
          onClick={() => setTab('diff')}>{t('terminal.changes', { n: files.length })}</button>
      </div>
      <div className="tstat" id="tstat">
        <span>{t('terminal.in')} <b>{formatTokens(tokens?.input ?? null)}</b></span>
        <span>{t('terminal.out')} <b>{formatTokens(tokens?.output ?? null)}</b></span>
        <span>{t('terminal.cache')} <b>{formatTokens(tokens?.cache ?? null)}</b></span>
        <span>{t('terminal.time')} <b>{duration}</b></span>
        <span title={project}>{t('terminal.dir')} <b>{project}</b></span>
      </div>
      <div className="tbody" id="tbody" ref={body} hidden={tab !== 'conv'} tabIndex={0}
        onScroll={({ currentTarget }) => {
          if (tab !== 'conv') return;
          scrollTop.current = currentTarget.scrollTop;
          follow.current = currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop <= 1;
          if (currentTarget.scrollTop <= 0) requestOlder();
          else if (connected && follow.current && windowEnd.current === 'history') {
            // Paging far back can evict the live end of the window. Reload it when scrolling to the bottom.
            windowEnd.current = 'loading';
            hasMore.current = false;
            clearOlder();
            send({ type: 'subscribe', targetId: id });
          }
        }}
        onWheel={({ currentTarget, deltaY }) => {
          if (tab === 'conv' && deltaY < 0 && currentTarget.scrollTop <= 0) requestOlder();
        }}>
        {lines.map(line => <TranscriptLine key={line.seq} line={line} />)}
        <span className="cursor" aria-hidden="true" />
      </div>
      {tab === 'diff' && <div className="tbody nopad" tabIndex={0}><DiffView files={files} /></div>}
    </>
  );
}

export function Terminal({ target, connected, initialTab, onClose, externalActions }: TerminalProps) {
  const t = useT();
  const [size, setSize] = useState(loadSize);
  const [maximized, setMaximized] = useState(false);
  const terminal = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = terminal.current;
    if (!element || maximized || typeof ResizeObserver === 'undefined') return;
    const { width, height } = element.style;
    const observer = new ResizeObserver(() => {
      // Native CSS resizing changes inline dimensions. Viewport changes only change computed dimensions.
      if ((element.style.width === width && element.style.height === height) || !element.offsetWidth) return;
      const next = { w: element.offsetWidth, h: element.offsetHeight };
      setSize(next);
      try { localStorage.setItem(sizeKey, JSON.stringify(next)); } catch { /* Keep the size for this open terminal. */ }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [maximized, size]);

  function resetSize() {
    if (terminal.current) {
      terminal.current.style.width = '';
      terminal.current.style.height = '';
    }
    setMaximized(false);
    setSize(null);
    try { localStorage.removeItem(sizeKey); } catch { /* The default size still applies. */ }
  }

  const title = `${target.provider} · ${target.model ?? '—'} — ${target.task || '—'}`;
  return (
    <div className="shade open" id="tshade" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className={maximized ? 'term max' : 'term'} id="term" ref={terminal} role="dialog" aria-modal="true" aria-labelledby="ttitle"
        style={size ? { width: size.w, height: size.h } : undefined}>
        <div className="tbar">
          <div className="dots">
            <button type="button" title={t('terminal.close')} aria-label={t('terminal.close')} autoFocus onClick={onClose} />
            <button type="button" title={t('terminal.defaultSize')} aria-label={t('terminal.defaultSize')} onClick={resetSize} />
            <button type="button" title={t('terminal.maximize')} aria-label={t('terminal.maximize')} aria-pressed={maximized} onClick={() => setMaximized(value => !value)} />
          </div>
          <div className="title" id="ttitle" title={title}>{title}</div>
          <span className="ro">{t('terminal.readonly')}</span>
        </div>
        {externalActions && <div className="terminal-external"><ExternalSessionActions actions={externalActions} /></div>}
        <TerminalContent key={target.id} target={target} initialTab={initialTab} connected={connected} />
      </div>
    </div>
  );
}
