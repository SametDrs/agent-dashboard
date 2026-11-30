import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { PermissionMode } from '@shared/types';
import { request } from '../coreStore';
import { useT } from '../i18n';
import { BypassConfirm } from './BypassConfirm';
import { permissionModes } from './Composer';
import { runCommand } from './ctlError';
import type { Failure } from './ctlError';

const modelAliases = ['opus', 'sonnet', 'haiku'];
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
// Core limits (clientMsg.ts): cwd 4096, model 256 without a leading dash or NUL.
const maxCwd = 4096;
const maxModel = 256;
const hasNul = (value: string) => value.includes(String.fromCharCode(0));

interface NewSessionProps {
  connected: boolean;
  onClose: () => void;
  /** Called with the new controlled session id. */
  onCreated: (sessionId: string) => void;
  onSettings: () => void;
}

export function NewSession({ connected, onClose, onCreated, onSettings }: NewSessionProps) {
  const t = useT();
  const [cwd, setCwd] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('ask');
  const [confirmBypass, setConfirmBypass] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [picking, setPicking] = useState(false);
  const mounted = useRef(true);
  const pickFolder = window.core?.pickFolder;
  const folder = cwd.trim();
  const modelName = model.trim();
  const cwdInvalid = folder.length > maxCwd || hasNul(folder);
  const modelInvalid = modelName.length > maxModel || modelName.startsWith('-') || hasNul(modelName);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function browse() {
    if (picking) return;
    setPicking(true);
    try {
      const chosen = await pickFolder?.();
      if (chosen && mounted.current) setCwd(chosen);
    } catch { /* the dialog was refused; the text field still works */ } finally {
      if (mounted.current) setPicking(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!folder || busy || cwdInvalid || modelInvalid) return;
    setBusy(true);
    setFailure(null);
    let created: string | undefined;
    const failed = await runCommand(async () => {
      const reply = await request({
        type: 'ctlCreate', provider: 'claude', cwd: folder, model: modelName || null, effort: effort || null, permissionMode,
      });
      created = reply.sessionId;
      return reply;
    }, t);
    if (!mounted.current) return; // closed while the request was pending: do not touch state or navigate
    setBusy(false);
    if (failed) setFailure(failed);
    else if (created) onCreated(created);
    else setFailure({ text: t('ctl.error.unknown'), settings: false });
  }

  return (
    <div className="shade open" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <form className="settings" role="dialog" aria-modal="true" aria-labelledby="new-title" onSubmit={event => void submit(event)}>
        <div className="sh"><h3 id="new-title">{t('new.title')}</h3><button type="button" className="x" aria-label={t('new.close')} onClick={onClose}>×</button></div>
        <div className="sb newform">
          <label htmlFor="new-cwd">{t('new.cwd')}</label>
          <div className="r">
            <input id="new-cwd" className="num wide" type="text" autoFocus value={cwd} onChange={event => setCwd(event.currentTarget.value)} />
            {pickFolder && <button type="button" className="btn" disabled={picking} onClick={() => void browse()}>{t('new.browse')}</button>}
          </div>
          <label htmlFor="new-model">{t('new.model')}<small>{t('new.modelHint')}</small></label>
          <input id="new-model" className="num wide" type="text" list="new-models" value={model} onChange={event => setModel(event.currentTarget.value)} />
          <datalist id="new-models">{modelAliases.map(alias => <option key={alias} value={alias} />)}</datalist>
          <label htmlFor="new-effort">{t('new.effort')}</label>
          <select id="new-effort" value={effort} onChange={event => setEffort(event.currentTarget.value)}>
            <option value="">{t('chat.default')}</option>
            {efforts.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
          <label htmlFor="new-permission">{t('new.permission')}</label>
          <select id="new-permission" value={permissionMode}
            onChange={event => { if (event.currentTarget.value === 'bypass') setConfirmBypass(true); else setPermissionMode(event.currentTarget.value as PermissionMode); }}>
            {permissionModes.map(mode => <option key={mode.value} value={mode.value}>{t(mode.label)}</option>)}
          </select>
          {cwdInvalid && <div className="cerr" role="alert">{t('new.cwdInvalid')}</div>}
          {modelInvalid && <div className="cerr" role="alert">{t('new.modelInvalid')}</div>}
          {failure && (
            <div className="cerr" role="alert">
              {failure.text}
              {failure.settings && <button type="button" className="linkbtn" onClick={onSettings}>{t('ctl.openSettings')}</button>}
            </div>
          )}
          <div className="opt">
            <button type="button" className="btn" onClick={onClose}>{t('new.cancel')}</button>
            <button type="submit" className="btn primary" disabled={!connected || busy || !folder || cwdInvalid || modelInvalid}>{busy ? t('new.creating') : t('new.create')}</button>
          </div>
        </div>
      </form>
      {confirmBypass && (
        <BypassConfirm onCancel={() => setConfirmBypass(false)} onConfirm={() => { setConfirmBypass(false); setPermissionMode('bypass'); }} />
      )}
    </div>
  );
}
