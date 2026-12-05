import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { AgentRunView, WorktreeAction, WorktreePreview, WorktreeReplyMsg } from '@shared/types';
import { requestWorktree } from '../coreStore';
import { useT } from '../i18n';
import { DiffView } from './DiffView';
import { replyErrorText, requestErrorText } from './ctlError';
import { ErrorNote } from './ui/State';

export function canReviewWorktree(run: AgentRunView): boolean {
  if (!run.worktree || run.worktree === 'merged' || run.worktree === 'discarded') return false;
  return run.state !== 'starting' && run.state !== 'pending-approval' && run.state !== 'waiting' && run.state !== 'running';
}

export function WorktreeReview({ run, connected, onClose, onBusyChange }: {
  run: AgentRunView; connected: boolean; onClose: () => void; onBusyChange?: (busy: boolean) => void;
}) {
  const t = useT();
  const title = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const resolving = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<WorktreePreview>();
  const [failure, setFailure] = useState<WorktreeReplyMsg>();
  const [transportError, setTransportError] = useState<unknown>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [previewUnavailable, setPreviewUnavailable] = useState(false);
  const cleanupAction = run.worktree === 'cleanup-merge' ? 'merge' : run.worktree === 'cleanup-discard' ? 'discard' : null;
  const partial = run.worktree === 'partial';

  useLayoutEffect(() => {
    mounted.current = true;
    const opener = document.activeElement;
    close.current?.focus();
    return () => {
      mounted.current = false;
      onBusyChange?.(false);
      if (opener instanceof HTMLElement) queueMicrotask(() => opener.focus({ preventScroll: true }));
    };
  }, []);

  useEffect(() => {
    let current = true;
    setLoading(connected && !cleanupAction);
    setPreview(undefined);
    setFailure(undefined);
    setTransportError(undefined);
    setConfirmDiscard(false);
    setPreviewUnavailable(false);
    if (connected && !cleanupAction) {
      void requestWorktree({ type: 'ctlAgentWorktreePreview', agentId: run.id }).then(reply => {
        if (!current) return;
        if (reply.ok && reply.preview) setPreview(reply.preview);
        else {
          setFailure(reply);
          setPreviewUnavailable(reply.error === 'worktree-unavailable');
        }
        setLoading(false);
      }, error => {
        if (!current) return;
        setTransportError(error);
        setPreviewUnavailable(true);
        setLoading(false);
      });
    }
    return () => { current = false; };
  }, [run.id, connected, attempt]);

  const canResolve = connected && !busy && !loading && !partial;
  const canDiscard = canResolve && (!!preview || previewUnavailable);
  const canMerge = canResolve && !!preview && !preview.truncated && !preview.submodulePaths?.length;
  const unassigned = new Set(preview?.unassigned);
  const attributedFiles = preview?.files.filter(file => !unassigned.has(file.path)) ?? [];
  const unassignedFiles = preview?.files.filter(file => unassigned.has(file.path)) ?? [];
  const listedFiles = new Set(unassignedFiles.map(file => file.path));
  const pathsWithoutDiff = preview?.unassigned.filter(file => !listedFiles.has(file)) ?? [];

  async function resolve(action: WorktreeAction) {
    if (resolving.current || !(cleanupAction ? canResolve : action === 'merge' ? canMerge : canDiscard)) return;
    resolving.current = true;
    onBusyChange?.(true);
    setBusy(true);
    setFailure(undefined);
    setTransportError(undefined);
    try {
      const reply = await requestWorktree({ type: 'ctlAgentWorktreeResolve', agentId: run.id, action,
        ...(!cleanupAction && preview && { revision: preview.revision }) });
      if (!mounted.current) return;
      if (reply.ok) {
        onBusyChange?.(false);
        onClose();
      }
      else {
        setFailure(reply);
        if (reply.error === 'worktree-stale') setPreview(undefined);
      }
    } catch (error) {
      if (mounted.current) setTransportError(error);
    } finally {
      resolving.current = false;
      if (mounted.current) {
        onBusyChange?.(false);
        setBusy(false);
        setConfirmDiscard(false);
      }
    }
  }

  function keepFocus(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Tab') return;
    const controls = dialog.current?.querySelectorAll<HTMLElement>('button:enabled, [tabindex="0"]');
    const edge = event.shiftKey ? 0 : (controls?.length ?? 0) - 1;
    if (!controls?.length || controls[edge] !== event.target) return;
    event.preventDefault();
    controls[event.shiftKey ? controls.length - 1 : 0].focus();
  }

  const code = failure?.error;
  const error = !connected ? t('ctl.error.disconnected') : transportError ? requestErrorText(transportError, t) :
    code === 'worktree-unavailable' || code === 'worktree-stale' || code === 'worktree-conflict' ||
    code === 'worktree-partial' || code === 'worktree-cleanup-failed' ? t(`ctl.error.${code}`) :
      failure ? replyErrorText({ ...failure, error: code }, t) : '';
  function closeReview() { if (!resolving.current) onClose(); }
  return <div className="shade open" onClick={event => { if (event.target === event.currentTarget) closeReview(); }}>
    <div className="settings" style={{ width: 'min(900px, 100%)' }} ref={dialog} role="dialog" aria-modal="true" aria-labelledby={title} onKeyDown={keepFocus}>
      <div className="sh">
        <h3 id={title}>{t('worktree.title')}</h3>
        <button type="button" ref={close} className="x" aria-label={t('new.close')} disabled={busy} onClick={closeReview}>×</button>
      </div>
      <div className="sb" aria-busy={loading || busy || undefined}>
        {loading && <p role="status">{t('worktree.loading')}</p>}
        {error && <ErrorNote>{error}</ErrorNote>}
        {!!failure?.conflictPaths?.length && <ul>{failure.conflictPaths.map(file => <li key={file}>{file}</li>)}</ul>}
        {preview && !cleanupAction && <>
          {preview.truncated && <p>{t('worktree.truncated')}</p>}
          {!preview.truncated && !preview.files.length && <DiffView files={preview.files} />}
          {!!attributedFiles.length && <section aria-labelledby={title + '-attributed'}>
            <h4 id={title + '-attributed'}>{t('worktree.attributed', { role: run.role })}</h4>
            <div style={{ height: 'min(50vh, 500px)' }}><DiffView files={attributedFiles} /></div>
          </section>}
          {!!preview.unassigned.length && <section aria-labelledby={title + '-unassigned'}>
            {!!preview.submodulePaths?.length && <p role="status">{t('worktree.submodulePaths')}</p>}
            <h4 id={title + '-unassigned'}>{t('worktree.unassigned')}</h4>
            <p style={{ color: 'var(--color-text-muted)' }}>{t('worktree.unassignedNote')}</p>
            {!!unassignedFiles.length && <div style={{ height: 'min(50vh, 500px)' }}><DiffView files={unassignedFiles} /></div>}
            {!!pathsWithoutDiff.length && <ul>{pathsWithoutDiff.map(file => <li key={file}>{file}</li>)}</ul>}
          </section>}
        </>}
        {cleanupAction && <p>{t(cleanupAction === 'merge' ? 'worktree.merged' : 'worktree.discarded')}</p>}
        {confirmDiscard && <p>{t('worktree.confirmDiscard')}</p>}
        <div className="role-actions">
          {!cleanupAction && <button type="button" className="btn" disabled={!connected || loading || busy} onClick={() => setAttempt(value => value + 1)}>
            {t('worktree.refresh')}
          </button>}
          {cleanupAction ? <button type="button" className="btn primary" disabled={!canResolve} onClick={() => void resolve(cleanupAction)}>
            {t('worktree.retryCleanup')}
          </button> : !partial && <>
            {confirmDiscard && <button type="button" className="btn" disabled={busy} onClick={() => setConfirmDiscard(false)}>{t('new.cancel')}</button>}
            <button type="button" className="btn" disabled={!canDiscard}
              onClick={() => confirmDiscard ? void resolve('discard') : setConfirmDiscard(true)}>
              {t(confirmDiscard ? 'worktree.confirmDiscardAction' : 'worktree.discard')}
            </button>
            <button type="button" className="btn primary" disabled={!canMerge || confirmDiscard}
              onClick={() => void resolve('merge')}>{t('worktree.merge')}</button>
          </>}
        </div>
      </div>
    </div>
  </div>;
}
