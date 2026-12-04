import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { AgentRunView, WorktreeAction, WorktreePreview, WorktreeReplyMsg } from '@shared/types';
import { requestWorktree } from '../coreStore';
import { useT } from '../i18n';
import { DiffView } from './DiffView';
import { replyErrorText, requestErrorText } from './ctlError';

export function canReviewWorktree(run: AgentRunView): boolean {
  if (!run.worktree || run.worktree === 'merged' || run.worktree === 'discarded') return false;
  return run.state !== 'starting' && run.state !== 'pending-approval' && run.state !== 'waiting' && run.state !== 'running';
}

export function WorktreeReview({ run, connected, onClose }: { run: AgentRunView; connected: boolean; onClose: () => void }) {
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
  const cleanupAction = run.worktree === 'cleanup-merge' ? 'merge' : run.worktree === 'cleanup-discard' ? 'discard' : null;

  useLayoutEffect(() => {
    mounted.current = true;
    const opener = document.activeElement;
    close.current?.focus();
    return () => {
      mounted.current = false;
      if (opener instanceof HTMLElement) queueMicrotask(() => opener.focus({ preventScroll: true }));
    };
  }, []);

  useEffect(() => {
    let current = true;
    setLoading(connected);
    setPreview(undefined);
    setFailure(undefined);
    setTransportError(undefined);
    setConfirmDiscard(false);
    if (connected) {
      void requestWorktree({ type: 'ctlAgentWorktreePreview', agentId: run.id }).then(reply => {
        if (!current) return;
        if (reply.ok && reply.preview) setPreview(reply.preview);
        else setFailure(reply);
        setLoading(false);
      }, error => {
        if (!current) return;
        setTransportError(error);
        setLoading(false);
      });
    }
    return () => { current = false; };
  }, [run.id, connected, attempt]);

  async function resolve(action: WorktreeAction) {
    if (!connected || !preview || resolving.current || (!cleanupAction && action === 'merge' && preview.truncated)) return;
    resolving.current = true;
    setBusy(true);
    setFailure(undefined);
    setTransportError(undefined);
    try {
      const reply = await requestWorktree({ type: 'ctlAgentWorktreeResolve', agentId: run.id, revision: preview.revision, action });
      if (!mounted.current) return;
      if (reply.ok) onClose();
      else {
        setFailure(reply);
        if (reply.error === 'worktree-stale') setPreview(undefined);
      }
    } catch (error) {
      if (mounted.current) setTransportError(error);
    } finally {
      resolving.current = false;
      if (mounted.current) {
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
    code === 'worktree-unavailable' || code === 'worktree-stale' || code === 'worktree-conflict' ? t(`ctl.error.${code}`) :
      failure ? replyErrorText({ ...failure, error: code }, t) : '';
  const canResolve = connected && !!preview && !busy && !loading;
  return <div className="shade open" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="settings" style={{ width: 'min(900px, 100%)' }} ref={dialog} role="dialog" aria-modal="true" aria-labelledby={title} onKeyDown={keepFocus}>
      <div className="sh">
        <h3 id={title}>{t('worktree.title')}</h3>
        <button type="button" ref={close} className="x" aria-label={t('new.close')} onClick={onClose}>×</button>
      </div>
      <div className="sb" aria-busy={loading || busy || undefined}>
        {loading && <p role="status">{t('worktree.loading')}</p>}
        {error && <p className="cerr" role="alert">{error}</p>}
        {!!failure?.conflictPaths?.length && <ul>{failure.conflictPaths.map(file => <li key={file}>{file}</li>)}</ul>}
        {preview && !cleanupAction && <>
          {preview.truncated ? <p>{t('worktree.truncated')}</p> :
            <div style={preview.files.length ? { height: 'min(50vh, 500px)' } : undefined}><DiffView files={preview.files} /></div>}
          {!!preview.unassigned.length && <>
            <h4>{t('worktree.unassigned')}</h4>
            <ul>{preview.unassigned.map(file => <li key={file}>{file}</li>)}</ul>
          </>}
        </>}
        {cleanupAction && <p>{t(cleanupAction === 'merge' ? 'worktree.merged' : 'worktree.discarded')}</p>}
        {confirmDiscard && <p>{t('worktree.confirmDiscard')}</p>}
        <div className="role-actions">
          <button type="button" className="btn" disabled={!connected || loading || busy} onClick={() => setAttempt(value => value + 1)}>
            {t('worktree.refresh')}
          </button>
          {cleanupAction ? <button type="button" className="btn primary" disabled={!canResolve} onClick={() => void resolve(cleanupAction)}>
            {t('worktree.retryCleanup')}
          </button> : <>
            {confirmDiscard && <button type="button" className="btn" disabled={busy} onClick={() => setConfirmDiscard(false)}>{t('new.cancel')}</button>}
            <button type="button" className="btn" disabled={!canResolve}
              onClick={() => confirmDiscard ? void resolve('discard') : setConfirmDiscard(true)}>
              {t(confirmDiscard ? 'worktree.confirmDiscardAction' : 'worktree.discard')}
            </button>
            <button type="button" className="btn primary" disabled={!canResolve || preview?.truncated || confirmDiscard}
              onClick={() => void resolve('merge')}>{t('worktree.merge')}</button>
          </>}
        </div>
      </div>
    </div>
  </div>;
}
