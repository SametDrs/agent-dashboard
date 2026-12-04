import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { RoleView } from '@shared/types';
import { request } from '../coreStore';
import { useT } from '../i18n';
import { BypassConfirm } from './BypassConfirm';
import { maxRoleTask } from './Composer';
import { runCommand } from './ctlError';
import { providerName } from './SessionGrid';

interface RoleLauncherProps {
  sessionId: string;
  roles: RoleView[];
  name?: string;
  initialTask?: string;
  disabled?: boolean;
  onClose: () => void;
  onSpawned?: () => void;
}

export function RoleLauncher({ sessionId, roles, name, initialTask, disabled, onClose, onSpawned }: RoleLauncherProps) {
  const t = useT();
  const active = roles.filter(role => !role.inactiveReason && role.workingFolder === 'shared');
  const named = roles.find(role => role.name.toLowerCase() === name?.toLowerCase());
  const [roleId, setRoleId] = useState(named?.id ?? (name ? '' : active[0]?.id ?? ''));
  const [task, setTask] = useState(initialTask ?? '');
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const attemptedCommand = useRef(false);
  const mounted = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const opener = useRef<Element | null>(null);
  const close = useRef<HTMLButtonElement>(null);
  const taskField = useRef<HTMLTextAreaElement>(null);
  const role = active.find(item => item.id === roleId);
  const description = named && !role && roleId === named.id
    ? named.inactiveReason ?? (named.workingFolder === 'worktree' ? 'worktree-unavailable' : null) : null;
  const invalid = task.includes('\0') || task.trim().length > maxRoleTask;
  const canSubmit = !disabled && !busy && !!role && !!task.trim() && !invalid;
  const confirming = role?.permissionMode === 'bypass' && role.id === confirmId && canSubmit;

  useLayoutEffect(() => {
    mounted.current = true;
    if (!form.current?.contains(document.activeElement)) opener.current = document.activeElement;
    (taskField.current && !taskField.current.disabled ? taskField.current : close.current)?.focus();
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => () => {
    if (!form.current && document.activeElement === document.body && opener.current instanceof HTMLElement) {
      opener.current.focus({ preventScroll: true });
    }
  }, []);

  useLayoutEffect(() => {
    if (confirmId && !confirming) setConfirmId(null);
  }, [confirmId, confirming]);

  async function spawn(bypassConfirmed = false) {
    if (submitting.current || !role || !canSubmit || (confirming && !bypassConfirmed)) return;
    if (role.permissionMode === 'bypass' && !bypassConfirmed) {
      setConfirmId(role.id);
      return;
    }
    setConfirmId(null);
    submitting.current = true;
    setBusy(true);
    setError('');
    const failure = await runCommand(() => request({ type: 'ctlRoleSpawn', sessionId, role: role.name, task: task.trim() }), t);
    if (!mounted.current) return;
    submitting.current = false;
    setBusy(false);
    if (failure) setError(failure.text);
    else if (onSpawned) onSpawned();
    else onClose();
  }

  useEffect(() => {
    if (!initialTask || attemptedCommand.current) return;
    attemptedCommand.current = true;
    void spawn();
  });

  function keepFocus(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key !== 'Tab' || confirming) return;
    const fields = event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, select:enabled, textarea:enabled');
    const first = fields[0];
    const last = fields[fields.length - 1];
    if (event.target !== (event.shiftKey ? first : last)) return;
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }

  return <div className="shade open" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <form ref={form} className="settings" role="dialog" aria-modal="true" aria-labelledby="role-launch-title" onKeyDown={keepFocus}
      onSubmit={event => { event.preventDefault(); void spawn(); }}>
      <div className="sh">
        <h3 id="role-launch-title">{t('role.launch')}</h3>
        <button type="button" ref={close} className="x" aria-label={t('new.close')} onClick={onClose}>×</button>
      </div>
      <div className="sb newform">
        {!active.length && <p>{t('role.noActive')}</p>}
        {name && !named && !roleId && <p className="cerr" role="alert">{t('ctl.error.unknown-role')}</p>}
        {description && <p className="cerr" role="alert">{t(`role.spawnError.${description}`)}</p>}
        {active.length > 0 && <>
          <label htmlFor="role-choice">{t('role.pick')}</label>
          <select id="role-choice" value={role?.id ?? ''} disabled={disabled || busy}
            onChange={event => { setRoleId(event.currentTarget.value); setError(''); setConfirmId(null); }}>
            {!role && <option value="" disabled>{t('role.choose')}</option>}
            {active.map(item => <option key={item.id} value={item.id}>{item.name} · {providerName[item.provider]}</option>)}
          </select>
          <label htmlFor="role-task">{t('role.task')}</label>
          <textarea id="role-task" ref={taskField} rows={4} maxLength={maxRoleTask} value={task}
            disabled={disabled || busy} onChange={event => setTask(event.currentTarget.value)} />
          {invalid && <p className="cerr" role="alert">{t('ctl.error.invalid-input')}</p>}
        </>}
        {error && <p className="cerr" role="alert">{error}</p>}
        <div className="role-actions">
          <button type="button" className="btn" onClick={onClose}>{t('new.cancel')}</button>
          <button type="submit" className="btn primary" disabled={!canSubmit}
            aria-busy={busy || undefined}>{t(busy ? 'role.launching' : 'role.start')}</button>
        </div>
      </div>
    </form>
    {confirming && <BypassConfirm provider={role.provider} onCancel={() => setConfirmId(null)}
      onConfirm={() => void spawn(true)} />}
  </div>;
}
