import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { ProviderInfo, ServerSettings, Workspace, WorkspaceHistoryEntry } from '@shared/types';
import { request } from '../coreStore';
import { useT } from '../i18n';
import { requestErrorKey } from './ctlError';
import { providerName } from './SessionGrid';
import type { ControlledLinks } from './SessionGrid';
import type { ExternalActions } from './composerState';
import { ExternalSessionActions } from './Terminal';
import { ErrorNote } from './ui/State';

interface WorkspaceHistoryProps {
  workspace: Workspace;
  connected: boolean;
  snapshotEpoch?: number;
  onClose: () => void;
  onResumed: (sessionId: string) => void;
  providers?: ProviderInfo[];
  enabledProviders?: ServerSettings['enabledProviders'];
  controlledLinks?: ControlledLinks;
  externalActions?: (targetId: string, entry: WorkspaceHistoryEntry) => Omit<ExternalActions, 'providers'> | undefined;
  externalResumePending?: boolean;
  hasExternalResume?: () => boolean;
  onEntries?: (entries: WorkspaceHistoryEntry[] | undefined) => void;
}

type ConnectionError = ReturnType<typeof requestErrorKey>;
type SearchResult = { entries: WorkspaceHistoryEntry[] } |
  { error: ConnectionError | 'history.loadFailed' | 'history.workspaceUnavailable' } | null;
type ResumeError = { key: ConnectionError | 'history.resumeFailed' | 'history.resumeUnsupported' | 'history.workspaceUnavailable'; title: string };
type PendingResume = { relevant: boolean };
const searchDelayMs = 200;
const maxQueryLength = 256;

export function WorkspaceHistory(props: WorkspaceHistoryProps): React.JSX.Element {
  return <HistoryDialog key={props.workspace.id} {...props} />;
}

function HistoryDialog({
  workspace, connected, snapshotEpoch, onClose, onResumed, providers = [], enabledProviders, controlledLinks, externalActions,
  externalResumePending = false, hasExternalResume, onEntries,
}: WorkspaceHistoryProps) {
  const t = useT();
  const workspaceId = workspace.id;
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchResult>(null);
  const [resuming, setResuming] = useState<string | null>(null);
  const [resumeError, setResumeError] = useState<ResumeError | null>(null);
  const pendingResume = useRef<PendingResume | null>(null);
  const dialog = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<{ target: HTMLElement; fallback: HTMLElement | null } | null>(null);
  const locale = t('locale');
  const endedDate = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }), [locale]);
  const visibleResult: SearchResult = connected ? result : { error: 'ctl.error.disconnected' };
  const results = visibleResult && 'entries' in visibleResult ? visibleResult.entries : undefined;
  const entries = results?.filter(entry => !entry.targetId || !controlledLinks?.has(entry.targetId));
  const error = visibleResult && 'error' in visibleResult ? t(visibleResult.error) : resumeError &&
    t(resumeError.key, { title: resumeError.title || t('history.untitled') });
  const status = visibleResult === null ? t('history.loading') : entries?.length
    ? t('history.matches', { n: entries.length }) : entries ? t('history.empty') : '';

  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && !dialog.current?.contains(focused)) {
      previousFocus.current = { target: focused, fallback: focused.closest<HTMLElement>('main[tabindex="-1"]') };
    }
    return () => { pendingResume.current = null; };
  }, []);

  useEffect(() => {
    // App removes inert in its layout effect before focus returns to the opener.
    return () => {
      if (dialog.current || document.activeElement !== document.body || !previousFocus.current) return;
      const { target, fallback } = previousFocus.current;
      target.focus({ preventScroll: true });
      if (document.activeElement !== target) fallback?.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (!dialog.current?.contains(focused) || (!connected && focused === search.current)) {
      (connected ? search : close).current?.focus();
    }
  }, [connected, result]);

  useLayoutEffect(() => {
    onEntries?.(results);
    return () => onEntries?.(undefined);
  }, [results, onEntries]);

  useLayoutEffect(() => {
    setResumeError(null);
    if (!connected) return;
    setResult(null);
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const reply = await request({ type: 'ctlWorkspaceHistory', workspaceId, query });
        if (current) setResult(reply.ok ? { entries: reply.history ?? [] } : {
          error: reply.error === 'unknown-workspace' ? 'history.workspaceUnavailable' : 'history.loadFailed',
        });
      } catch (failure) {
        if (current) setResult({ error: requestErrorKey(failure) });
      }
    }, searchDelayMs);
    return () => {
      current = false;
      clearTimeout(timer);
      if (pendingResume.current) pendingResume.current.relevant = false;
    };
  }, [connected, query, snapshotEpoch, workspaceId]);

  function changeQuery(value: string) {
    if (value === query) return;
    if (pendingResume.current) pendingResume.current.relevant = false;
    onEntries?.(undefined);
    setQuery(value);
  }

  function focusSearch(button: HTMLButtonElement) {
    if (document.activeElement === button) search.current?.focus();
  }

  async function resume(entry: WorkspaceHistoryEntry) {
    if (!connected || !entry.canResume || entry.source === 'external' || enabledProviders?.[entry.provider] === false ||
        pendingResume.current || hasExternalResume?.()) return;
    const { sessionId, title } = entry;
    const pending = { relevant: true };
    pendingResume.current = pending;
    setResuming(sessionId);
    setResumeError(null);
    try {
      const reply = await request({ type: 'ctlHistoryResume', workspaceId, sessionId });
      if (pendingResume.current !== pending || !pending.relevant) return;
      if (reply.ok && reply.sessionId) {
        onResumed(reply.sessionId);
      } else {
        let key: ResumeError['key'] = 'history.resumeFailed';
        if (reply.error === 'unsupported') key = 'history.resumeUnsupported';
        if (reply.error === 'unknown-workspace') key = 'history.workspaceUnavailable';
        setResumeError({ key, title });
      }
    } catch (failure) {
      if (pendingResume.current === pending && pending.relevant) setResumeError({ key: requestErrorKey(failure), title });
    } finally {
      if (pendingResume.current === pending) {
        pendingResume.current = null;
        setResuming(null);
      }
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (event.target === search.current && query) changeQuery('');
      else onClose();
    } else if (event.key === 'Tab') {
      const focusable = event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input:enabled, [tabindex="0"]');
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }
  }

  return (
    <div className="shade open" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={dialog} className="settings workspace-history" role="dialog" aria-modal="true"
        aria-labelledby="history-title" onKeyDown={handleKeyDown}>
        <div className="sh">
          <h3 id="history-title">{t('history.title', { workspace: workspace.name })}</h3>
          <button ref={close} type="button" className="x" aria-label={t('new.close')} onClick={onClose}>×</button>
        </div>
        <div className="sb history-body">
          <label htmlFor="history-search">{t('history.search')}</label>
          <input ref={search} id="history-search" className="num wide" type="search" value={query} maxLength={maxQueryLength}
            disabled={!connected} onChange={event => changeQuery(event.currentTarget.value)} />
          <p className="cmuted history-status" role="status">{status}</p>
          {error && <ErrorNote>{error}</ErrorNote>}
          {entries && entries.length > 0 && <ul className="history-entries" tabIndex={0}>
            {entries.map((entry, index) => {
              const endedAt = Number.isFinite(entry.endedAt) ? new Date(entry.endedAt) : null;
              const titleId = `history-entry-title-${index}`;
              const unavailableId = `history-entry-unavailable-${index}`;
              const pending = resuming === entry.sessionId;
              const external = entry.source === 'external';
              const providerDisabled = enabledProviders?.[entry.provider] === false;
              const canResume = entry.canResume && !providerDisabled;
              const actions = external && !providerDisabled && entry.targetId ? externalActions?.(entry.targetId, entry) : undefined;
              return <li className="history-entry" key={entry.sessionId}>
                <div>
                  <h4 id={titleId}>{entry.title || t('history.untitled')}</h4>
                  <div className="history-meta">
                    <span>{providerName[entry.provider]}</span>
                    {entry.parentId && <span className="badge">{t('role.childSession')}</span>}
                    {external && <span className="badge">{t('external.badge')}</span>}
                    {endedAt && Number.isFinite(endedAt.getTime())
                      ? <span>{t('history.ended')} <time dateTime={endedAt.toISOString()}>{endedDate.format(endedAt)}</time></span>
                      : <span>{t('history.endedUnavailable')}</span>}
                  </div>
                  {entry.firstUserText && <p className="history-preview">{entry.firstUserText}</p>}
                  {!actions && (!canResume || external) && <p className="history-preview" id={unavailableId}>
                    {t(entry.resumeUnavailableReason === 'worktree-resolved' ? 'history.worktreeResolved'
                      : providerDisabled ? 'role.spawnError.provider-disabled' : 'history.resumeUnavailable')}
                  </p>}
                </div>
                {actions ? <ExternalSessionActions actions={{ ...actions, providers }} describedBy={titleId}
                  disabled={resuming !== null} onActionStart={button => {
                    if (pendingResume.current) return false;
                    focusSearch(button);
                    return true;
                  }} />
                : !external && <button type="button" className="btn" disabled={!canResume || resuming !== null || externalResumePending}
                  aria-describedby={canResume ? titleId : `${titleId} ${unavailableId}`} aria-busy={pending || undefined}
                  onClick={event => {
                    focusSearch(event.currentTarget);
                    void resume(entry);
                  }}>{t(pending ? 'history.resuming' : 'history.resume')}</button>}
              </li>;
            })}
          </ul>}
        </div>
      </section>
    </div>
  );
}
