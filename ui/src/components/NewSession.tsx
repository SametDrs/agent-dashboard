import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type { ModelOption, ModelSource, PermissionMode, Provider, ProviderCapabilities, ProviderInfo, ServerSettings } from '@shared/types';
import { request } from '../coreStore';
import { useT } from '../i18n';
import { Mascot } from '../mascots';
import { BypassConfirm } from './BypassConfirm';
import { permissionModes } from './Composer';
import { runCommand } from './ctlError';
import type { Failure } from './ctlError';
import { providerName } from './SessionGrid';
import { EmptyState, ErrorNote } from './ui/State';

const emptyCatalog = { models: [], source: 'none', at: null } satisfies Catalog;
const providerOrder: Provider[] = ['claude', 'codex', 'agy'];
const fallbackCapabilities: ProviderCapabilities = {
  permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'],
  liveModel: false, liveEffort: false, livePermissionMode: false, allowSession: false, chooseSessionId: false,
};
// Core limits (clientMsg.ts and roles/schema.ts): cwd 4096, model 256 without leading whitespace, a leading dash or NULs.
const maxCwd = 4096;
const maxModel = 256;
const hasNul = (value: string) => value.includes(String.fromCharCode(0));

interface Catalog {
  models: ModelOption[];
  source: ModelSource;
  at: number | null;
}

interface NewSessionProps {
  connected: boolean;
  providers?: ProviderInfo[];
  enabledProviders?: ServerSettings['enabledProviders'];
  initialCwd?: string;
  onClose: () => void;
  /** Called with the new controlled session id. */
  onCreated: (sessionId: string) => void;
  onSettings: () => void;
  onSetup?: () => void;
}

export function NewSession({ connected, providers = [], enabledProviders, initialCwd = '', onClose, onCreated, onSettings, onSetup }: NewSessionProps) {
  const t = useT();
  const entries = providerOrder.map((provider): ProviderInfo =>
    providers.find(info => info.provider === provider) ?? { provider, available: false, efforts: [], capabilities: fallbackCapabilities });
  const choices = entries.filter(item => item.enabled !== false && enabledProviders?.[item.provider] !== false);
  const emptyAction = useRef<HTMLButtonElement>(null);
  const noChoices = !choices.length;
  useEffect(() => { if (noChoices) emptyAction.current?.focus(); }, [noChoices]);
  const firstAvailable = choices.find(item => item.available)?.provider;
  const [provider, setProvider] = useState<Provider>(() => firstAvailable ?? 'claude');
  const [cwd, setCwd] = useState(initialCwd);
  const [model, setModel] = useState('');
  const [modelList, setModelList] = useState<'all' | 'filtered' | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [effort, setEffort] = useState('');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('ask');
  const [confirmBypass, setConfirmBypass] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [picking, setPicking] = useState(false);
  const [catalog, setCatalog] = useState<(Catalog & { provider: Provider; loading: boolean }) | null>(null);
  const catalogRequest = useRef(0);
  const modelPicker = useRef<HTMLDivElement>(null);
  const modelInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const pickFolder = window.core?.pickFolder;
  const current = entries.find(item => item.provider === provider) ?? entries[0];
  const available = current.available && choices.includes(current);
  const canLoadCatalog = connected && available;
  const currentCatalog = canLoadCatalog && catalog?.provider === provider ? catalog : null;
  const { models, source, at } = currentCatalog ?? emptyCatalog;
  const modelQuery = model.toLowerCase();
  const modelOptions = modelList === 'filtered' ? models.filter(option =>
    option.value.toLowerCase().includes(modelQuery) || option.label.toLowerCase().includes(modelQuery)) : models;
  const modelListOpen = modelList !== null && modelOptions.length > 0;
  const activeModelIndex = modelListOpen && highlightedIndex < modelOptions.length ? highlightedIndex : -1;
  const activeModelId = activeModelIndex >= 0 ? `new-model-option-${activeModelIndex}` : undefined;
  const loadingCatalog = canLoadCatalog && (currentCatalog?.loading ?? true);
  const modelEfforts = models.find(option => option.value === model)?.efforts;
  const efforts = modelEfforts?.filter(value => current.efforts.includes(value)) ?? current.efforts;
  const allowedModes = current.capabilities.permissionModes;
  const activeEffort = effort && efforts.includes(effort) ? effort : '';
  const activeMode = allowedModes.includes(permissionMode) ? permissionMode : (allowedModes[0] ?? 'ask');
  const providerLabel = providerName[provider];
  const folder = cwd.trim();
  const cwdInvalid = folder.length > maxCwd || hasNul(folder);
  const modelInvalid = model.length > maxModel || /^[\s-]/.test(model) || hasNul(model);
  const modelSource = models.length ? source : 'none';
  let modelSourceHint = t(loadingCatalog ? 'new.modelLoading' : `new.modelSource.${modelSource}`);
  if (!loadingCatalog && modelSource === 'cache' && at !== null) {
    const savedAt = new Date(at);
    if (Number.isFinite(savedAt.getTime())) {
      const time = new Intl.DateTimeFormat(t('locale'), { dateStyle: 'medium', timeStyle: 'short' }).format(savedAt);
      modelSourceHint = t('new.modelSource.cacheAt', { time });
    }
  }

  const loadCatalog = useCallback(async (refresh?: true) => {
    const id = ++catalogRequest.current;
    setCatalog(previous => ({
      ...(refresh && previous?.provider === provider ? previous : emptyCatalog), provider, loading: true,
    }));
    let result: Catalog = emptyCatalog;
    try {
      const reply = await request({ type: 'ctlModelList', provider, ...(refresh ? { refresh } : {}) });
      if (reply.ok) {
        result = { models: reply.models ?? [], source: reply.modelSource ?? 'none', at: reply.modelsAt ?? null };
      }
    } catch { /* Model entry stays available if the list request fails. */ }
    if (catalogRequest.current === id) setCatalog({ ...result, provider, loading: false });
  }, [provider]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!canLoadCatalog) return;
    void loadCatalog();
    return () => { ++catalogRequest.current; };
  }, [canLoadCatalog, loadCatalog]);

  useEffect(() => {
    if (effort !== activeEffort) setEffort(activeEffort);
  }, [effort, activeEffort]);

  useEffect(() => {
    if (!modelList) return;
    function closeOutside(event: MouseEvent) {
      if (event.target instanceof Node && !modelPicker.current?.contains(event.target)) closeModelList();
    }
    document.addEventListener('click', closeOutside);
    return () => document.removeEventListener('click', closeOutside);
  }, [modelList]);

  useEffect(() => {
    if (activeModelId) document.getElementById(activeModelId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeModelId]);

  useEffect(() => {
    if (available || !firstAvailable || firstAvailable === provider) return;
    setProvider(firstAvailable);
    setModel('');
    closeModelList();
    setConfirmBypass(false);
    setPermissionMode(mode => mode === 'bypass' ? 'ask' : mode);
  }, [available, firstAvailable, provider]);

  function closeModelList() {
    setModelList(null);
    setHighlightedIndex(-1);
  }

  function selectModel(value: string) {
    setModel(value);
    closeModelList();
    modelInput.current?.focus();
  }

  function handleModelKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && modelListOpen) {
      if (activeModelIndex >= 0) {
        event.preventDefault();
        selectModel(modelOptions[activeModelIndex].value);
      } else {
        closeModelList();
      }
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const options = modelListOpen ? modelOptions : models;
    if (!options.length) return;
    event.preventDefault();
    if (!modelListOpen) setModelList('all');
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    const next = modelListOpen && activeModelIndex >= 0
      ? Math.max(0, Math.min(activeModelIndex + direction, options.length - 1))
      : direction === 1 ? 0 : options.length - 1;
    setHighlightedIndex(next);
  }

  function pickProvider(next: Provider) {
    const info = choices.find(item => item.provider === next);
    if (!info?.available || next === provider) return;
    setProvider(next);
    setModel('');
    closeModelList();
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
        type: 'ctlCreate', provider, cwd: folder, model: model || null, effort: activeEffort || null, permissionMode: activeMode,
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
        {!choices.length ? <EmptyState title={t('setup.none')} action={
          <button ref={emptyAction} type="button" className="btn" data-open-setup onClick={onSetup ?? onSettings}>
            {t(onSetup ? 'setup.open' : 'ctl.openSettings')}</button>
        } /> : <div className="sb newform">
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

          <label htmlFor="new-cwd">{t('new.cwd')}</label>
          <div className="r">
            <input id="new-cwd" className="num wide" type="text" autoFocus value={cwd} onChange={event => setCwd(event.currentTarget.value)} />
            {pickFolder && <button type="button" className="btn" disabled={picking} onClick={() => void browse()}>{t('new.browse')}</button>}
          </div>
          <label htmlFor="new-model"><span id="new-model-label">{t('new.model')}</span><small id="new-model-hint">{t('new.modelHintGeneric')}</small></label>
          <div ref={modelPicker}
            onBlur={event => {
              if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) closeModelList();
            }}
            onKeyDown={event => {
              if (event.key === 'Tab' && modelList) closeModelList();
              if (event.key === 'Escape' && modelListOpen && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                closeModelList();
              }
            }}>
            <div className="new-model-row">
              <input ref={modelInput} id="new-model" className="num wide" type="text" role="combobox"
                autoComplete="off" aria-expanded={modelListOpen} aria-controls="new-models" aria-autocomplete="list"
                aria-activedescendant={activeModelId} aria-labelledby="new-model-label"
                aria-describedby="new-model-hint new-model-source" value={model}
                onChange={event => {
                  setModel(event.currentTarget.value);
                  setModelList('filtered');
                  setHighlightedIndex(-1);
                }} onKeyDown={handleModelKey} />
              <button type="button" className="btn" tabIndex={-1} disabled={!models.length}
                aria-label={t('new.modelToggle')} aria-controls="new-models" aria-expanded={modelListOpen}
                onClick={() => {
                  if (modelListOpen) closeModelList();
                  else setModelList('all');
                  modelInput.current?.focus();
                }}>▾</button>
            </div>
            <div id="new-models" className="new-model-list" role="listbox" aria-labelledby="new-model-label" hidden={!modelListOpen}>
              {modelListOpen && modelOptions.map((option, index) => (
                <div key={index} id={`new-model-option-${index}`} className="new-model-option" role="option"
                  aria-selected={index === activeModelIndex} onMouseDown={event => event.preventDefault()}
                  onClick={() => selectModel(option.value)}>
                  <div><div>{option.label}</div>{option.value !== option.label && <small className="mono">{option.value}</small>}</div>
                  {option.isDefault && <span className="badge">{t('chat.default')}</span>}
                </div>
              ))}
            </div>
          </div>
          <div className="r">
            <span className="cmuted" id="new-model-source" role="status">{modelSourceHint}</span>
            <button type="button" className="btn" disabled={!canLoadCatalog || loadingCatalog}
              onClick={() => void loadCatalog(true)}>{t('new.modelRefresh')}</button>
          </div>
          {efforts.length > 0 || modelEfforts !== undefined ? (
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
          {cwdInvalid && <ErrorNote>{t('new.cwdInvalid')}</ErrorNote>}
          {modelInvalid && <ErrorNote>{t('new.modelInvalid')}</ErrorNote>}
          {failure && (
            <ErrorNote>
              {failure.text}
              {failure.settings && <button type="button" className="linkbtn" onClick={onSettings}>{t('ctl.openSettings')}</button>}
            </ErrorNote>
          )}
          <div className="opt">
            <button type="button" className="btn" onClick={onClose}>{t('new.cancel')}</button>
            <button type="submit" className="btn primary" disabled={!connected || busy || !folder || cwdInvalid || modelInvalid || !available}>
              {busy ? t('new.creating') : t('new.create')}
            </button>
          </div>
        </div>}
      </form>
      {confirmBypass && (
        <BypassConfirm provider={provider} onCancel={() => setConfirmBypass(false)}
          onConfirm={() => { setConfirmBypass(false); setPermissionMode('bypass'); }} />
      )}
    </div>
  );
}
