import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import type { RoleInput, RoleView } from '@shared/types';
import { request } from '../coreStore';
import { useT } from '../i18n';
import { BypassConfirm } from './BypassConfirm';
import { permissionModes, roleNamePattern } from './Composer';
import { runCommand } from './ctlError';
import { providerName } from './SessionGrid';

const newRole: RoleInput = {
  name: '', provider: 'claude', model: null, effort: null, instructions: '',
  permissionMode: 'ask', workingFolder: 'shared', appearanceId: null, allowedTools: null,
};

export const WorkspaceWorktreeContext = createContext<boolean | undefined>(undefined);

function validRole({ name, model, effort, instructions, appearanceId, allowedTools }: RoleInput) {
  const noNul = (value: string) => !value.includes('\0');
  return name.length <= 64 && roleNamePattern.test(name) &&
    (model === null || (model.length <= 256 && !/^[\s-]/.test(model) && noNul(model))) &&
    (effort === null || (effort.length <= 32 && noNul(effort))) &&
    instructions.length <= 8000 && noNul(instructions) &&
    (appearanceId === null || (appearanceId.length <= 64 && noNul(appearanceId))) &&
    (allowedTools === null || (allowedTools.length <= 32 &&
      allowedTools.every(tool => tool.length > 0 && tool.length <= 80 && noNul(tool))));
}

export function RoleSettings({ roles, disabled }: { roles: RoleView[]; disabled: boolean }) {
  const t = useT();
  const worktreeAvailable = useContext(WorkspaceWorktreeContext);
  const [editor, setEditor] = useState<{ id: string | null; role: RoleInput } | null>(null);

  return <section className="role-settings" aria-label={t('role.settings')}>
    <h5>{t('role.settings')}</h5>
    <ul className="role-list">
      {roles.map(({ id, inactiveReason, ...role }) => {
        const reason = inactiveReason ?? (worktreeAvailable === false && role.workingFolder === 'worktree' ? 'worktree-unavailable' : null);
        return <li key={id}>
          <div>
            <strong>{role.name}</strong> <span className="cmuted">{providerName[role.provider]}</span>
            {reason && <p className="cmuted">{t(`role.spawnError.${reason}`)}</p>}
          </div>
          <button type="button" className="btn" disabled={disabled || !!editor}
            aria-label={t('role.edit', { name: role.name })} onClick={() => setEditor({ id, role })}>{t('role.editButton')}</button>
        </li>;
      })}
    </ul>
    {editor ? <RoleEditor {...editor} disabled={disabled} onClose={() => setEditor(null)} /> :
      <button type="button" className="btn" disabled={disabled} onClick={() => setEditor({ id: null, role: newRole })}>{t('role.add')}</button>}
  </section>;
}

function RoleEditor({ id, role, disabled, onClose }: { id: string | null; role: RoleInput; disabled: boolean; onClose: () => void }) {
  const t = useT();
  const [draft, setDraft] = useState(role);
  const [restricted, setRestricted] = useState(role.allowedTools !== null);
  const initialTools = role.allowedTools?.join('\n') ?? '';
  const [tools, setTools] = useState(initialTools);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmBypass, setConfirmBypass] = useState(false);
  const submitting = useRef(false);

  useLayoutEffect(() => { if (disabled) setConfirmBypass(false); }, [disabled]);

  function update<K extends keyof RoleInput>(key: K, value: RoleInput[K]) {
    setDraft(current => ({ ...current, [key]: value }));
  }

  async function save(removeId?: string) {
    if (disabled || submitting.current || confirmBypass || confirmDelete !== (removeId !== undefined)) return;
    const allowedTools = !restricted ? null : tools === initialTools && role.allowedTools !== null
      ? role.allowedTools : tools.split(/\r?\n/).map(tool => tool.trim()).filter(Boolean);
    const input = { ...draft, name: draft.name.trim(), allowedTools, model: draft.model?.trim() || null,
      effort: draft.effort?.trim() || null, appearanceId: draft.appearanceId?.trim() || null };
    if (!removeId && (draft.name.length > 256 || !validRole(input))) {
      setError(t('ctl.error.invalid-input'));
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError('');
    const failure = await runCommand(() => removeId ? request({ type: 'ctlRoleDelete', id: removeId }) :
      request({ type: 'ctlRoleSave', id, role: input }), t);
    submitting.current = false;
    setBusy(false);
    if (failure) setError(failure.text);
    else onClose();
  }

  return <form className="role-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
    <fieldset disabled={disabled || busy || confirmDelete}>
      <legend>{t(id ? 'role.edit' : 'role.add', { name: role.name })}</legend>
      <label>{t('role.name')}<input autoFocus required maxLength={64} className="num wide" value={draft.name}
        onChange={event => update('name', event.currentTarget.value)} /></label>
      <label>{t('new.provider')}<select value={draft.provider} onChange={event => update('provider', event.currentTarget.value as RoleInput['provider'])}>
        {Object.entries(providerName).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select></label>
      <label>{t('composer.model')}<input className="num wide" maxLength={256} value={draft.model ?? ''} placeholder={t('chat.default')}
        onChange={event => update('model', event.currentTarget.value || null)} /></label>
      <label>{t('composer.effort')}<input className="num wide" maxLength={32} value={draft.effort ?? ''} placeholder={t('chat.default')}
        onChange={event => update('effort', event.currentTarget.value || null)} /></label>
      <label>{t('composer.permission')}<select value={draft.permissionMode}
        onChange={event => {
          const mode = event.currentTarget.value as RoleInput['permissionMode'];
          if (mode === 'bypass') setConfirmBypass(true);
          else update('permissionMode', mode);
        }}>
        {permissionModes.map(mode => <option key={mode.value} value={mode.value}>{t(mode.label)}</option>)}
      </select></label>
      <label>{t('role.workingFolder')}<select value={draft.workingFolder}
        onChange={event => update('workingFolder', event.currentTarget.value as RoleInput['workingFolder'])}>
        <option value="shared">{t('role.folder.shared')}</option>
        <option value="worktree">{t('role.folder.worktree')}</option>
      </select></label>
      <label>{t('role.appearance')}<input className="num wide" maxLength={64} value={draft.appearanceId ?? ''}
        placeholder={t('chat.default')} onChange={event => update('appearanceId', event.currentTarget.value || null)} /></label>
      <label className="role-checkbox"><input type="checkbox" checked={restricted}
        onChange={event => setRestricted(event.currentTarget.checked)} />{t('role.restrictTools')}</label>
      {restricted && <label className="role-wide">{t('role.tools')}<textarea rows={3} value={tools}
        onChange={event => setTools(event.currentTarget.value)} /></label>}
      <label className="role-wide">{t('role.instructions')}<textarea rows={4} maxLength={8000} value={draft.instructions}
        onChange={event => update('instructions', event.currentTarget.value)} /></label>
    </fieldset>
    {error && <p className="cerr" role="alert">{error}</p>}
    {id && confirmDelete ? <div>
      <p role="alert">{t('role.confirmDelete', { name: role.name })}</p>
      <div className="role-actions">
        <button type="button" className="btn" autoFocus disabled={busy} onClick={() => setConfirmDelete(false)}>{t('new.cancel')}</button>
        <button type="button" className="btn btn-danger" disabled={disabled || busy}
          onClick={() => void save(id)}>{t('role.deleteConfirm')}</button>
      </div>
    </div> : <div className="role-actions">
      {id && <button type="button" className="btn btn-danger" disabled={disabled || busy}
        onClick={() => { setError(''); setConfirmDelete(true); }}>{t('role.delete')}</button>}
      <button type="button" className="btn" disabled={busy} onClick={onClose}>{t('new.cancel')}</button>
      <button type="submit" className="btn primary" disabled={disabled || busy}>{t('role.save')}</button>
    </div>}
    {confirmBypass && !disabled && <BypassConfirm provider={draft.provider} onCancel={() => setConfirmBypass(false)}
      onConfirm={() => { setConfirmBypass(false); update('permissionMode', 'bypass'); }} />}
  </form>;
}
