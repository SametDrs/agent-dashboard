import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { ControlledSession, PermissionMode, Provider, ProviderInfo } from '@shared/types';
import { useT } from '../i18n';
import type { MessageKey } from '../i18n';
import { BypassConfirm } from './BypassConfirm';
import type { Failure } from './ctlError';
import { ComposerStateContext, handoffError, useComposerState } from './composerState';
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
export const maxRoleTask = 16_000;
export const roleNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i;

export type ComposerCommand = { type: 'new' } | { type: 'handoff'; provider: Provider }
  | { type: 'role'; name?: string; task?: string } | { type: 'invalidRole' }
  | { type: 'invalid' } | { type: 'send'; text: string };

export function parseComposerCommand(text: string): ComposerCommand {
  if (/[\r\n]/.test(text)) return { type: 'send', text };
  const trimmed = text.trim();
  if (/^\/role(?:\s|$)/i.test(trimmed)) {
    const args = trimmed.slice(5).trimStart();
    const name = args.match(/^\S+/)?.[0];
    if (text.includes('\0') || (name && (name.length > 64 || !roleNamePattern.test(name)))) return { type: 'invalidRole' };
    if (!name) return { type: 'role' };
    const task = args.slice(name.length).trimStart();
    return task.length > maxRoleTask ? { type: 'invalidRole' } : task ? { type: 'role', name, task } : { type: 'role', name };
  }
  const [command, argument, extra] = trimmed.split(/\s+/);
  if (command === '/new') return argument === undefined ? { type: 'new' } : { type: 'invalid' };
  if (command === '/handoff') {
    const provider = argument?.toLowerCase();
    if (extra === undefined && (provider === 'claude' || provider === 'codex' || provider === 'agy')) return { type: 'handoff', provider };
    return { type: 'invalid' };
  }
  return { type: 'send', text };
}

interface ComposerProps {
  session: ControlledSession;
  onSettings: () => void;
  providers?: ProviderInfo[];
  providersKnown?: boolean;
  onNew?: () => void;
  onHandoff?: (sessionId: string) => void;
  onRole?: (name?: string, task?: string) => void;
}

export function Composer(props: ComposerProps) {
  const composer = useContext(ComposerStateContext);
  return composer ? <ComposerBody {...props} composer={composer} /> : <StandaloneComposer {...props} />;
}

function StandaloneComposer(props: ComposerProps) {
  const { session } = props;
  const controlled = useMemo(() => [session], [session]);
  const composer = useComposerState({ controlled });
  return <ComposerBody {...props} composer={composer} />;
}

function ComposerBody({ session, onSettings, providers = [], providersKnown = providers.length > 0, onNew, onHandoff, onRole, composer }:
  ComposerProps & { composer: ReturnType<typeof useComposerState> }) {
  const t = useT();
  const [sending, setSending] = useState(false);
  const [confirmBypass, setConfirmBypass] = useState(false);
  const submitting = useRef(false);
  const menu = useRef<HTMLDetailsElement>(null);
  const { id, status, handoffPending } = session;
  const state = composer.sessions.get(id);
  const text = state?.draft ?? '';
  const error = state?.failure;
  const ended = status === 'ended' || session.endedAt !== null;
  const pending = !ended && composer.connected && (handoffPending || state?.pending !== undefined);
  const busy = status === 'running' || status === 'waiting';
  const blocked = ended || pending;
  const tooLong = text.trim().length > maxSend;
  const model = currentModel(session);
  const providerLabel = providerName[session.provider];
  const allowedModes = session.capabilities?.permissionModes ?? permissionModes.map(mode => mode.value);
  const hasEfforts = session.efforts.length > 0;
  const efforts = session.effort === null ? session.efforts : [...new Set([...session.efforts, session.effort])];
  const targets = providers.filter(info => info.provider !== session.provider && info.enabled !== false);
  const canSpawn = !!onRole && !session.parentId && !session.agentId;

  useLayoutEffect(() => { if (blocked) setConfirmBypass(false); }, [blocked]);

  useEffect(() => {
    function onClick(event: MouseEvent) {
      const details = menu.current;
      if (details?.open && event.target instanceof Node && !details.contains(event.target)) details.open = false;
    }
    function onEscape(event: KeyboardEvent) {
      const details = menu.current;
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || !details?.open) return;
      event.preventDefault();
      const restoreFocus = details.contains(document.activeElement);
      details.open = false;
      if (restoreFocus) details.querySelector('summary')?.focus();
    }
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onEscape, true);
    return () => {
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onEscape, true);
    };
  }, []);

  function targetFailure(provider: Provider, info?: ProviderInfo): Failure | null {
    if (!info?.available) return handoffError(t, 'cli-not-found', provider);
    if (info.capabilities.permissionModes.includes('ask')) return null;
    return { text: t('composer.handoffNeedsAsk', { provider: providerName[provider] }), settings: false };
  }

  function startHandoff(provider: Provider, submittedText?: string) {
    if (blocked || submitting.current || composer.hasAttempt(id)) return;
    if (provider === session.provider) {
      composer.setFailure(id, { text: t('composer.handoffSameProvider'), settings: false });
      return;
    }
    const failure = providersKnown ? targetFailure(provider, targets.find(info => info.provider === provider)) : null;
    if (failure) {
      composer.setFailure(id, failure);
      return;
    }
    void composer.startHandoff(id, provider, submittedText, onHandoff);
  }

  async function submit() {
    const body = text.trim();
    if (!body || blocked || submitting.current || composer.hasAttempt(id) || tooLong) return;
    const parsed = parseComposerCommand(text);
    switch (parsed.type) {
      case 'invalidRole':
        composer.setFailure(id, { text: t('composer.roleUsage'), settings: false });
        return;
      case 'role':
        if (!canSpawn) {
          composer.setFailure(id, { text: t('role.spawnError.depth-limit'), settings: false });
        } else if (!composer.connected) {
          composer.setFailure(id, { text: t('ctl.error.disconnected'), settings: false });
        } else {
          composer.setFailure(id, null);
          if (parsed.task !== undefined) onRole(parsed.name, parsed.task);
          else if (parsed.name !== undefined) onRole(parsed.name);
          else onRole();
        }
        return;
      case 'invalid':
        composer.setFailure(id, { text: t(body.startsWith('/new') ? 'composer.newUsage' : 'composer.handoffUsage'), settings: false });
        return;
      case 'new':
        composer.setFailure(id, null);
        composer.setDraft(id, '');
        onNew?.();
        return;
      case 'handoff':
        startHandoff(parsed.provider, text);
        return;
    }

    submitting.current = true;
    setSending(true);
    try {
      await composer.command({ type: 'ctlSend', sessionId: id, text: body });
    } finally {
      submitting.current = false;
      setSending(false);
    }
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void submit();
  }

  function pickPermission(value: string) {
    if (blocked || !allowedModes.includes(value as PermissionMode)) return;
    if (value === 'bypass') setConfirmBypass(true);
    else void composer.command({ type: 'ctlSet', sessionId: id, permissionMode: value as PermissionMode });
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
      <div role="status" className="cmuted composer-status">{pending && t('composer.handoffPending')}</div>
      <textarea aria-label={t('composer.message')} placeholder={t('composer.placeholder', { provider: providerLabel })} rows={2} value={text} disabled={ended}
        onChange={event => composer.setDraft(id, event.currentTarget.value)} onKeyDown={onKeyDown} />
      <div className="cbar">
        <select aria-label={t('composer.model')} value={model} disabled={blocked}
          onChange={event => void composer.command({ type: 'ctlSet', sessionId: id, model: event.currentTarget.value })}>
          {!model && <option value="" disabled>{t('chat.default')}</option>}
          {withCurrent(session.models, model).map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
        {hasEfforts ? (
          <select aria-label={t('composer.effort')} value={session.effort ?? ''} disabled={blocked}
            onChange={event => void composer.command({ type: 'ctlSet', sessionId: id, effort: event.currentTarget.value })}>
            {session.effort === null && <option value="" disabled>{t('chat.default')}</option>}
            {efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
          </select>
        ) : (
          <span className="cmuted">{t('composer.effortUnavailable', { provider: providerLabel })}</span>
        )}
        <select aria-label={t('composer.permission')} value={session.permissionMode} disabled={blocked}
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
        {busy && <button type="button" className="btn" onClick={() => void composer.command({ type: 'ctlInterrupt', sessionId: id })}>{t('composer.stop')}</button>}
        {status === 'error' && <button type="button" className="btn" disabled={blocked} onClick={() => void composer.command({ type: 'ctlRestart', sessionId: id })}>{t('composer.restart')}</button>}
        <button type="button" className="btn primary" disabled={blocked || sending || !text.trim() || tooLong} onClick={() => void submit()}>{t('composer.send')}</button>
        {!ended && (
          <details className="cmenu" ref={menu}>
            <summary aria-label={t('composer.menu')}>⋯</summary>
            <div className="cmenu-actions">
              {canSpawn && <button type="button" className="btn" disabled={sending || blocked || !composer.connected} onClick={() => {
                if (menu.current) {
                  menu.current.querySelector('summary')?.focus();
                  menu.current.open = false;
                }
                onRole();
              }}>{t('role.launch')}</button>}
              {targets.map(info => {
                const failure = targetFailure(info.provider, info);
                return <button key={info.provider} type="button" className="btn" disabled={sending || blocked || !!failure} title={failure?.text}
                  onClick={event => {
                    event.currentTarget.closest('details')?.removeAttribute('open');
                    startHandoff(info.provider);
                  }}>{t('composer.handoff', { provider: providerName[info.provider] })}</button>;
              })}
              <button type="button" className="btn" onClick={event => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                void composer.command({ type: 'ctlEnd', sessionId: id });
              }}>{t('composer.end')}</button>
            </div>
          </details>
        )}
      </div>
      {confirmBypass && !blocked && (
        <BypassConfirm provider={session.provider} onCancel={() => setConfirmBypass(false)}
          onConfirm={() => { setConfirmBypass(false); void composer.command({ type: 'ctlSet', sessionId: id, permissionMode: 'bypass' }); }} />
      )}
    </div>
  );
}
