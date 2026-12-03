import { useRef, useState } from 'react';
import type { RoleInput, RoleView } from '@shared/types';
import { request } from '../coreStore';
import { useT } from '../i18n';
import { permissionModes, roleNamePattern } from './Composer';
import { runCommand } from './ctlError';
import { providerName } from './SessionGrid';

const newRole: RoleInput = {
  name: '', provider: 'claude', model: null, effort: null, instructions: '',
  permissionMode: 'ask', workingFolder: 'shared', appearanceId: null, allowedTools: null,
};

export function RoleSettings({ roles, disabled }: { roles: RoleView[]; disabled: boolean }) {
  const t = useT();
  const [editor, setEditor] = useState<{ id: string | null; role: RoleInput } | null>(null);

  return <section className="role-settings" aria-label={t('role.settings')}>
    <h5>{t('role.settings')}</h5>
    <ul className="role-list">
      {roles.map(({ id, inactiveReason, ...role }) => {
        const reason = inactiveReason ?? (role.workingFolder === 'worktree' ? 'worktree-unavailable' : null);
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
  const submitting = useRef(false);

  function update<K extends keyof RoleInput>(key: K, value: RoleInput[K]) {
    setDraft(current => ({ ...current, [key]: value }));
  }

  async function save(removeId?: string) {
    if (disabled || submitting.current) return;
    const name = draft.name.trim();
    const allowedTools = !restricted ? null : tools === initialTools && role.allowedTools !== null
      ? role.allowedTools : tools.split(/\r?\n/).map(tool => tool.trim()).filter(Boolean);
    if (!removeId && (!roleNamePattern.test(name) || (draft.model && /^[\s-]/.test(draft.model)) ||
        (allowedTools && (allowedTools.length > 32 || allowedTools.some(tool => tool.length > 80))))) {
      setError(t('ctl.error.invalid-input'));
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError('');
    const failure = await runCommand(() => removeId ? request({ type: 'ctlRoleDelete', id: removeId }) :
      request({ type: 'ctlRoleSave', id, role: { ...draft, name, effort: draft.effort?.trim() || null, allowedTools } }), t);
    submitting.current = false;
    setBusy(false);
    if (failure) setError(failure.text);
    else onClose();
  }

  return <form className="role-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
    <fieldset disabled={disabled || busy}>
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
        onChange={event => update('permissionMode', event.currentTarget.value as RoleInput['permissionMode'])}>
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
    {confirmDelete && <p>{t('role.confirmDelete', { name: role.name })}</p>}
    <div className="role-actions">
      {id && <button type="button" className="btn btn-danger" disabled={disabled || busy}
        onClick={() => confirmDelete ? void save(id) : setConfirmDelete(true)}>{t(confirmDelete ? 'role.deleteConfirm' : 'role.delete')}</button>}
      <button type="button" className="btn" disabled={busy} onClick={() => confirmDelete ? setConfirmDelete(false) : onClose()}>{t('new.cancel')}</button>
      <button type="submit" className="btn primary" disabled={disabled || busy || confirmDelete}>{t('role.save')}</button>
    </div>
  </form>;
}
