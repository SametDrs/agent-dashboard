import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { PermissionMode, Provider, ProviderCapabilities, ProviderInfo, ServerSettings } from '@shared/types';
import { request } from '../coreStore';
import { useT } from '../i18n';
import { Mascot } from '../mascots';
import { BypassConfirm } from './BypassConfirm';
import { permissionModes } from './Composer';
import { runCommand } from './ctlError';
import type { Failure } from './ctlError';
import { providerName } from './SessionGrid';

const modelAliases = ['opus', 'sonnet', 'haiku'];
const providerOrder: Provider[] = ['claude', 'codex', 'agy'];
const fallbackCapabilities: ProviderCapabilities = {
  permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'],
  liveModel: false, liveEffort: false, livePermissionMode: false, allowSession: false, chooseSessionId: false,
};
// Core limits (clientMsg.ts): cwd 4096, model 256 without a leading dash or NUL.
const maxCwd = 4096;
const maxModel = 256;
const hasNul = (value: string) => value.includes(String.fromCharCode(0));

interface NewSessionProps {
  connected: boolean;
  providers?: ProviderInfo[];
  enabledProviders?: ServerSettings['enabledProviders'];
  initialCwd?: string;
  onClose: () => void;
  /** Called with the new controlled session id. */
  onCreated: (sessionId: string) => void;
  onSettings: () => void;
}

export function NewSession({ connected, providers = [], enabledProviders, initialCwd = '', onClose, onCreated, onSettings }: NewSessionProps) {
  const t = useT();
  const entries = providerOrder.map((provider): ProviderInfo =>
    providers.find(info => info.provider === provider) ?? { provider, available: false, efforts: [], capabilities: fallbackCapabilities });
  const choices = entries.filter(item => item.enabled !== false && enabledProviders?.[item.provider] !== false);
  const firstAvailable = choices.find(item => item.available)?.provider;
  const [provider, setProvider] = useState<Provider>(() => firstAvailable ?? 'claude');
  const [cwd, setCwd] = useState(initialCwd);
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('ask');
  const [confirmBypass, setConfirmBypass] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [picking, setPicking] = useState(false);
  const mounted = useRef(true);
  const pickFolder = window.core?.pickFolder;
  const current = entries.find(item => item.provider === provider) ?? entries[0];
  const available = current.available && choices.includes(current);
  const efforts = current.efforts;
  const allowedModes = current.capabilities.permissionModes;
  const activeEffort = effort && efforts.includes(effort) ? effort : '';
  const activeMode = allowedModes.includes(permissionMode) ? permissionMode : (allowedModes[0] ?? 'ask');
  const hasSuggestions = provider === 'claude';
  const providerLabel = providerName[provider];
  const folder = cwd.trim();
  const modelName = model.trim();
  const cwdInvalid = folder.length > maxCwd || hasNul(folder);
  const modelInvalid = modelName.length > maxModel || modelName.startsWith('-') || hasNul(modelName);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (available || !firstAvailable || firstAvailable === provider) return;
    setProvider(firstAvailable);
    setModel('');
    setConfirmBypass(false);
    setPermissionMode(mode => mode === 'bypass' ? 'ask' : mode);
  }, [available, firstAvailable, provider]);

  function pickProvider(next: Provider) {
    const info = choices.find(item => item.provider === next);
    if (!info?.available || next === provider) return;
    setProvider(next);
    setModel('');
    setConfirmBypass(false);
    if (effort && !info.efforts.includes(effort)) setEffort('');
    if (permissionMode === 'bypass') {
      setPermissionMode('ask');
    } else if (!info.capabilities.permissionModes.includes(permissionMode)) {
      setPermissionMode(info.capabilities.permissionModes[0] ?? 'ask');
    }
  }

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
    if (!connected || !folder || busy || cwdInvalid || modelInvalid || !available) return;
    setBusy(true);
    setFailure(null);
    let created: string | undefined;
    const failed = await runCommand(async () => {
      const reply = await request({
        type: 'ctlCreate', provider, cwd: folder, model: modelName || null, effort: activeEffort || null, permissionMode: activeMode,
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
          <div className="prov-label" id="new-provider-label">{t('new.provider')}</div>
          <div className="prov-picker" role="group" aria-labelledby="new-provider-label">
            {choices.map(item => {
              const p = item.provider;
              const selected = provider === p && item.available;
              return (
                <div key={p} className={`prov-opt ${p}${selected ? ' on' : ''}${item.available ? '' : ' off'}`}>
                  <button type="button" className="prov-pick" aria-pressed={selected} disabled={!item.available}
                    onClick={() => pickProvider(p)}>
                    <Mascot provider={p} size={24} />
                    <span>{providerName[p]}</span>
                  </button>
                  {!item.available && (
                    <div className="prov-missing">
                      <span>{t('new.providerNotFound')}</span>
                      <button type="button" className="linkbtn" onClick={onSettings}>{t('ctl.openSettings')}</button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {!choices.length && <p className="cmuted">{t('role.noProviders')} <button type="button" className="linkbtn"
            onClick={onSettings}>{t('ctl.openSettings')}</button></p>}
          <label htmlFor="new-cwd">{t('new.cwd')}</label>
          <div className="r">
            <input id="new-cwd" className="num wide" type="text" autoFocus value={cwd} onChange={event => setCwd(event.currentTarget.value)} />
            {pickFolder && <button type="button" className="btn" disabled={picking} onClick={() => void browse()}>{t('new.browse')}</button>}
          </div>
          <label htmlFor="new-model">{t('new.model')}<small>{t(hasSuggestions ? 'new.modelHint' : 'new.modelHintGeneric')}</small></label>
          <input id="new-model" className="num wide" type="text" list={hasSuggestions ? 'new-models' : undefined}
            value={model} onChange={event => setModel(event.currentTarget.value)} />
          {hasSuggestions && <datalist id="new-models">{modelAliases.map(alias => <option key={alias} value={alias} />)}</datalist>}
          {efforts.length > 0 ? (
            <>
              <label htmlFor="new-effort">{t('new.effort')}</label>
              <select id="new-effort" value={activeEffort} onChange={event => setEffort(event.currentTarget.value)}>
                <option value="">{t('chat.default')}</option>
                {efforts.map(value => <option key={value} value={value}>{value}</option>)}
              </select>
            </>
          ) : (
            <>
              <label>{t('new.effort')}</label>
              <div className="cmuted">{t('composer.effortUnavailable', { provider: providerLabel })}</div>
            </>
          )}
          <label htmlFor="new-permission">{t('new.permission')}</label>
          <select id="new-permission" value={activeMode}
            onChange={event => {
              const value = event.currentTarget.value as PermissionMode;
              if (!allowedModes.includes(value)) return;
              if (value === 'bypass') setConfirmBypass(true);
              else setPermissionMode(value);
            }}>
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
            <button type="submit" className="btn primary" disabled={!connected || busy || !folder || cwdInvalid || modelInvalid || !available}>
              {busy ? t('new.creating') : t('new.create')}
            </button>
          </div>
        </div>
      </form>
      {confirmBypass && (
        <BypassConfirm provider={provider} onCancel={() => setConfirmBypass(false)}
          onConfirm={() => { setConfirmBypass(false); setPermissionMode('bypass'); }} />
      )}
    </div>
  );
}
