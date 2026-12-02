import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { ControlledSession, PermissionMode } from '@shared/types';
import { request } from '../coreStore';
import type { CtlRequest } from '../coreStore';
import { useT } from '../i18n';
import type { MessageKey } from '../i18n';
import { BypassConfirm } from './BypassConfirm';
import { runCommand } from './ctlError';
import type { Failure } from './ctlError';
import { providerName } from './SessionGrid';

export const permissionModes: { value: PermissionMode; label: MessageKey }[] = [
  { value: 'ask', label: 'perm.ask' },
  { value: 'acceptEdits', label: 'perm.acceptEdits' },
  { value: 'plan', label: 'perm.plan' },
  { value: 'bypass', label: 'perm.bypass' },
];

/** The model shown for a session: the chosen one, else what the CLI reported. */
export function currentModel(session: ControlledSession) {
  return session.model ?? session.resolvedModel ?? '';
}

function withCurrent(options: { value: string; label: string }[], current: string) {
  return current && !options.some(option => option.value === current) ? [...options, { value: current, label: current }] : options;
}

/** Core limit for one message (clientMsg.ts MAX_SEND). */
export const maxSend = 200_000;

export function Composer({ session, onSettings }: { session: ControlledSession; onSettings: () => void }) {
  const t = useT();
  const [text, setText] = useState('');
  const [error, setError] = useState<Failure | null>(null);
  const [sending, setSending] = useState(false);
  const [confirmBypass, setConfirmBypass] = useState(false);
  const { id, status } = session;
  const ended = status === 'ended';
  const busy = status === 'running' || status === 'waiting';
  const tooLong = text.trim().length > maxSend;
  const model = currentModel(session);
  const providerLabel = providerName[session.provider];
  const allowedModes = session.capabilities?.permissionModes ?? permissionModes.map(mode => mode.value);
  const hasEfforts = session.efforts.length > 0;
  const efforts = session.effort === null ? session.efforts : [...new Set([...session.efforts, session.effort])];

  async function command(message: CtlRequest) {
    const failure = await runCommand(() => request(message), t);
    setError(failure);
    return failure;
  }

  async function submit() {
    const body = text.trim();
    if (!body || sending || ended || body.length > maxSend) return;
    setSending(true);
    setText('');
    try {
      const failure = await command({ type: 'ctlSend', sessionId: id, text: body });
      // Restore only on an explicit refusal; after a timeout the message may have gone through (no double send).
      if (failure && !failure.rejected) setText(current => current || body);
    } finally {
      setSending(false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void submit();
  }

  function pickPermission(value: string) {
    if (!allowedModes.includes(value as PermissionMode)) return;
    if (value === 'bypass') setConfirmBypass(true);
    else void command({ type: 'ctlSet', sessionId: id, permissionMode: value as PermissionMode });
  }

  return (
    <div className="composer">
      {error && (
        <div className="cerr" role="alert">
          {error.text}
          {error.settings && <button type="button" className="linkbtn" onClick={onSettings}>{t('ctl.openSettings')}</button>}
        </div>
      )}
      {tooLong && <div className="cerr" role="alert">{t('composer.tooLong', { max: maxSend })}</div>}
      <textarea aria-label={t('composer.message')} placeholder={t('composer.placeholder', { provider: providerLabel })} rows={2} value={text} disabled={ended}
        onChange={event => setText(event.currentTarget.value)} onKeyDown={onKeyDown} />
      <div className="cbar">
        <select aria-label={t('composer.model')} value={model} disabled={ended}
          onChange={event => void command({ type: 'ctlSet', sessionId: id, model: event.currentTarget.value })}>
          {!model && <option value="" disabled>{t('chat.default')}</option>}
          {withCurrent(session.models, model).map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
        {hasEfforts ? (
          <select aria-label={t('composer.effort')} value={session.effort ?? ''} disabled={ended}
            onChange={event => void command({ type: 'ctlSet', sessionId: id, effort: event.currentTarget.value })}>
            {session.effort === null && <option value="" disabled>{t('chat.default')}</option>}
            {efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
          </select>
        ) : (
          <span className="cmuted">{t('composer.effortUnavailable', { provider: providerLabel })}</span>
        )}
        <select aria-label={t('composer.permission')} value={session.permissionMode} disabled={ended}
          onChange={event => pickPermission(event.currentTarget.value)}>
          {permissionModes.map(mode => {
            const supported = allowedModes.includes(mode.value);
            return (
              <option key={mode.value} value={mode.value} disabled={!supported}
                title={supported ? undefined : t('perm.notAvailable', { provider: providerLabel })}>
                {t(mode.label)}
              </option>
            );
          })}
        </select>
        <span className="cspace" />
        {busy && <button type="button" className="btn" onClick={() => void command({ type: 'ctlInterrupt', sessionId: id })}>{t('composer.stop')}</button>}
        {status === 'error' && <button type="button" className="btn" onClick={() => void command({ type: 'ctlRestart', sessionId: id })}>{t('composer.restart')}</button>}
        <button type="button" className="btn primary" disabled={ended || sending || !text.trim() || tooLong} onClick={() => void submit()}>{t('composer.send')}</button>
        {!ended && (
          <details className="cmenu">
            <summary aria-label={t('composer.menu')}>⋯</summary>
            <button type="button" className="btn" onClick={() => void command({ type: 'ctlEnd', sessionId: id })}>{t('composer.end')}</button>
          </details>
        )}
      </div>
      {confirmBypass && (
        <BypassConfirm provider={session.provider} onCancel={() => setConfirmBypass(false)}
          onConfirm={() => { setConfirmBypass(false); void command({ type: 'ctlSet', sessionId: id, permissionMode: 'bypass' }); }} />
      )}
    </div>
  );
}
