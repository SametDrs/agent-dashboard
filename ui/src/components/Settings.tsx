import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { EventKind, NotifyKind, Provider, RoleView, ServerSettings, SpawnApprovalMode } from '@shared/types';
import { DEFAULT_SETTINGS, MAX_SIDEBAR_FOLDERS, MAX_SIDEBAR_FOLDER_LENGTH, sidebarFolderKey } from '@shared/types';
import { beep, type SoundSettings } from '../sound';
import { DEFAULT_OFFICE_PREFS, type OfficePrefs } from '../office/prefs';
import { send } from '../coreStore';
import { useT } from '../i18n';
import type { MessageKey } from '../i18n';
import { RoleSettings } from './RoleSettings';
import { providerName } from './SessionGrid';

const settingsEchoTimeout = 3000;
const providers: Provider[] = ['claude', 'codex', 'agy'];
const approvalModes: SpawnApprovalMode[] = ['never', 'threshold', 'always'];
const soundEvents: [EventKind, MessageKey][] = [
  ['done', 'settings.ev.done'], ['err', 'settings.ev.err'], ['stuck', 'settings.ev.stuck'], ['limit', 'settings.ev.limit'],
];

interface SettingsProps {
  settings: ServerSettings | null;
  connected: boolean;
  roles?: RoleView[];
  sound: SoundSettings;
  onSoundChange: (sound: SoundSettings) => void;
  office?: OfficePrefs;
  onOfficeChange?: (office: OfficePrefs) => void;
  onClose: () => void;
  onUsage: () => void;
  onSetup?: () => void;
}

interface SwitchProps {
  id?: string;
  label: string;
  value: boolean;
  disabled?: boolean;
  busy?: boolean;
  eventKind?: EventKind;
  onChange: (value: boolean) => void;
}

const notifyKinds: readonly NotifyKind[] = ['approval', 'agentDone', 'agentError', 'stuck'];

function Switch({ id, label, value, disabled, busy, eventKind, onChange }: SwitchProps) {
  return (
    <label className="sw">
      <input id={id} aria-label={label} type="checkbox" data-ev={eventKind}
        checked={value} disabled={disabled} aria-busy={busy || undefined} onChange={event => onChange(event.currentTarget.checked)} />
      <span />
    </label>
  );
}

interface SettingInputProps {
  id: string;
  label: string;
  value: number | string;
  disabled: boolean;
  min?: number;
  max?: number;
  step?: 'any';
  allowEmpty?: boolean;
  onCommit: (input: HTMLInputElement) => void;
}

function SettingInput({ id, label, value, disabled, min, max, step, allowEmpty, onCommit }: SettingInputProps) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input id={id} aria-label={label} className={min === undefined ? 'num project-root' : 'num'}
      type={min === undefined ? 'text' : 'number'} min={min} max={max} step={step} disabled={disabled}
      value={draft ?? value} onChange={event => setDraft(event.currentTarget.value)}
      onBlur={event => {
        if (draft !== null && (event.currentTarget.value.trim() || allowEmpty) && event.currentTarget.validity.valid) onCommit(event.currentTarget);
        setDraft(null);
      }}
      onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
  );
}

function sameSettings(a: ServerSettings, b: ServerSettings) {
  return (Object.keys(a) as (keyof ServerSettings)[]).every(key => {
    if (key === 'enabledProviders') return providers.every(provider => a.enabledProviders?.[provider] === b.enabledProviders?.[provider]);
    if (key === 'sidebarFolders') return a.sidebarFolders.length === b.sidebarFolders.length
      && a.sidebarFolders.every((folder, index) => folder === b.sidebarFolders[index]);
    return a[key] === b[key];
  });
}

export function Settings({ settings, connected, roles = [], sound, onSoundChange, office = DEFAULT_OFFICE_PREFS, onOfficeChange,
  onClose, onUsage, onSetup }: SettingsProps) {
  const t = useT();
  const pending = useRef<ServerSettings[]>([]);
  const latestSettings = useRef(connected ? settings : null);
  const echoTimer = useRef<ReturnType<typeof setTimeout>>();
  const [current, setCurrent] = useState(settings);
  const [confirmBridge, setConfirmBridge] = useState(false);
  // From the confirm click until core reports the bridge installed (or a failed install re-broadcasts it off).
  const [bridgePending, setBridgePending] = useState(false);
  const bridgeWait = useRef<{ acks: number } | null>(null);
  const [folderDraft, setFolderDraft] = useState('');
  const [folderError, setFolderError] = useState<MessageKey | null>(null);
  const [pickingFolder, setPickingFolder] = useState(false);
  const serverDisabled = !settings || !connected;
  const fields = current ?? DEFAULT_SETTINGS;

  useLayoutEffect(() => {
    latestSettings.current = connected ? settings : null;
    const wait = bridgeWait.current;
    // Core answers the request at once with the bridge still off; a second "off" snapshot means the install failed.
    if (wait && (!connected || !settings || settings.statuslineBridge || ++wait.acks >= 2)) {
      bridgeWait.current = null;
      setBridgePending(false);
      // A failed install never echoes the optimistic "on": drop it so the switch shows off right away.
      if (connected && settings && !settings.statuslineBridge) pending.current = pending.current.map(sent => ({ ...sent, statuslineBridge: false }));
    }
    if (!connected || !settings) pending.current = [];
    else {
      // Settings are broadcast back by the server in the order they are applied.
      const acknowledged = pending.current.findLastIndex(sent => sameSettings(sent, settings));
      if (acknowledged >= 0) pending.current.splice(0, acknowledged + 1);
    }
    if (!pending.current.length) clearTimeout(echoTimer.current);
    setCurrent(pending.current.at(-1) ?? settings);
  }, [settings, connected]);

  useLayoutEffect(() => () => {
    latestSettings.current = null;
    clearTimeout(echoTimer.current);
  }, []);

  // Escape closes only the confirmation, never the Settings dialog behind it.
  useEffect(() => {
    if (!confirmBridge) return;
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setConfirmBridge(false);
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [confirmBridge]);

  function update(patch: Partial<ServerSettings> | ((base: ServerSettings) => Partial<ServerSettings>)) {
    if (!latestSettings.current) return;
    const base = pending.current.at(-1) ?? latestSettings.current;
    const next = { ...base, ...(typeof patch === 'function' ? patch(base) : patch) };
    if (sameSettings(base, next)) return;
    pending.current.push(next);
    setCurrent(next);
    clearTimeout(echoTimer.current);
    echoTimer.current = setTimeout(() => {
      pending.current = [];
      setCurrent(latestSettings.current);
    }, settingsEchoTimeout);
    send({ type: 'settings', settings: next });
  }

  function addFolder(value: string): boolean {
    const folders = (pending.current.at(-1) ?? latestSettings.current)?.sidebarFolders;
    if (!folders) return false;
    const path = value.trim();
    const key = sidebarFolderKey(path);
    if (key === null) {
      setFolderError('settings.sidebarFolderInvalid');
      return false;
    }
    if (folders.some(folder => sidebarFolderKey(folder) === key)) {
      setFolderError(null);
      return true;
    }
    if (folders.length >= MAX_SIDEBAR_FOLDERS) {
      setFolderError('settings.sidebarFolderLimit');
      return false;
    }
    setFolderError(null);
    update({ sidebarFolders: [...folders, path] });
    return true;
  }

  async function browseFolder() {
    setPickingFolder(true);
    try {
      const path = await window.core?.pickFolder();
      if (path !== null && path !== undefined) addFolder(path);
    } catch {
      setFolderError('settings.sidebarFolderPickerError');
    } finally {
      setPickingFolder(false);
    }
  }

  return (
    <div className="shade open" id="sshade" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="settings" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <div className="sh"><h3 id="settings-title">{t('settings.title')}</h3><button type="button" className="x" aria-label={t('settings.close')} autoFocus onClick={onClose}>×</button></div>
        <div className={sound.snd ? 'sb' : 'sb disabled'} id="sb">
          <section aria-labelledby="sidebar-folders-title">
            <h5 id="sidebar-folders-title">{t('settings.sidebarFolders')}</h5>
            <div className="opt">
              <small>{t('settings.sidebarFoldersHint')}</small>
              <button type="button" className="btn" style={{ whiteSpace: 'nowrap' }} disabled={serverDisabled || pickingFolder || !window.core?.pickFolder}
                onClick={() => void browseFolder()}>{t('settings.sidebarFolderBrowse')}</button>
            </div>
            {fields.sidebarFolders.length > 0 && <ul aria-labelledby="sidebar-folders-title" style={{ listStyle: 'none' }}>
              {fields.sidebarFolders.map(path => (
                <li key={path} className="opt">
                  <span style={{ overflowWrap: 'anywhere' }}>{path}</span>
                  <button type="button" className="btn" disabled={serverDisabled}
                    aria-label={t('settings.sidebarFolderRemovePath', { path })} onClick={() => {
                      update(base => ({ sidebarFolders: base.sidebarFolders.filter(folder => folder !== path) }));
                      setFolderError(null);
                    }}>{t('settings.sidebarFolderRemove')}</button>
                </li>
              ))}
            </ul>}
            <form className="opt" onSubmit={event => {
              event.preventDefault();
              if (!serverDisabled && addFolder(folderDraft)) setFolderDraft('');
            }}>
              <label htmlFor="sidebar-folder-path">{t('settings.sidebarFolderPath')}</label>
              <input id="sidebar-folder-path" className="num project-root" value={folderDraft} disabled={serverDisabled}
                onChange={event => { setFolderDraft(event.target.value); setFolderError(null); }} />
              <button type="submit" className="btn" disabled={serverDisabled}>{t('settings.sidebarFolderAdd')}</button>
            </form>
            {folderError && <small role="alert" style={{ color: 'var(--color-danger)' }}>
              {t(folderError, { maxLength: MAX_SIDEBAR_FOLDER_LENGTH, maxFolders: MAX_SIDEBAR_FOLDERS })}
            </small>}
          </section>
          <h5>{t('settings.sound')}</h5>
          <div className="opt">
            <label htmlFor="snd">{t('settings.soundAlerts')}<small>{t('settings.soundAlertsHint')}</small></label>
            <Switch id="snd" label={t('settings.soundAlerts')} value={sound.snd} onChange={snd => onSoundChange({ ...sound, snd })} />
          </div>
          <div className="opt ev">
            <label htmlFor="vol">{t('settings.volume')}</label>
            <input type="range" id="vol" min={0} max={100} value={sound.vol} disabled={!sound.snd}
              onChange={event => onSoundChange({ ...sound, vol: event.currentTarget.valueAsNumber })} />
          </div>
          {soundEvents.map(([kind, key]) => {
            const label = t(key);
            return (
            <div className="opt ev" key={kind}>
              <label htmlFor={`sound-${kind}`}>{label}</label>
              <div className="r">
                <button type="button" className="play" aria-label={t('settings.play', { label })} disabled={!sound.snd}
                  onClick={() => beep(kind, sound.vol)}>▶</button>
                <Switch id={`sound-${kind}`} label={label} value={sound.ev[kind]} disabled={!sound.snd} eventKind={kind}
                  onChange={enabled => onSoundChange({ ...sound, ev: { ...sound.ev, [kind]: enabled } })} />
              </div>
            </div>
            );
          })}
          <div className="opt ev">
            <label htmlFor="sound-running">{t('settings.onlyRunning')}</label>
            <Switch id="sound-running" label={t('settings.onlyRunning')} value={sound.onlyWhenRunning} disabled={!sound.snd}
              onChange={onlyWhenRunning => onSoundChange({ ...sound, onlyWhenRunning })} />
          </div>
          <h5>{t('settings.appearance')}</h5>
          <div className="opt">
            <label htmlFor="theme">{t('settings.theme')}</label>
            <select id="theme" disabled={serverDisabled} value={fields.theme ?? DEFAULT_SETTINGS.theme}
              onChange={event => {
                const value = event.currentTarget.value;
                update({ theme: value === 'dark' || value === 'light' ? value : 'system' });
              }}>
              <option value="system">{t('settings.themeSystem')}</option>
              <option value="dark">{t('settings.themeDark')}</option>
              <option value="light">{t('settings.themeLight')}</option>
            </select>
          </div>
          <div className="opt">
            <label htmlFor="office-elevator">{t('settings.elevator')}<small>{t('settings.elevatorHint')}</small></label>
            <Switch id="office-elevator" label={t('settings.elevator')} value={office.elevator}
              onChange={elevator => onOfficeChange?.({ ...office, elevator })} />
          </div>
          <h5>{t('settings.notifications')}</h5>
          <div className="opt"><small>{t('settings.notificationsHint')}</small></div>
          {notifyKinds.map(kind => {
            const id = `notify-${kind}`;
            return <div className="opt" key={kind}>
              <label htmlFor={id}>{t(`settings.notify.${kind}`)}</label>
              <Switch id={id} label={t(`settings.notify.${kind}`)} value={fields.notifications?.[kind] !== false} disabled={serverDisabled}
                onChange={enabled => update(base => ({ notifications: {
                  ...DEFAULT_SETTINGS.notifications, ...base.notifications, [kind]: enabled,
                } }))} />
            </div>;
          })}
          <h5>{t('settings.language')}</h5>
          <div className="opt">
            <label htmlFor="language">{t('settings.language')}</label>
            <select id="language" aria-label={t('settings.language')} disabled={serverDisabled} value={fields.language}
              onChange={event => update({ language: event.currentTarget.value === 'tr' ? 'tr' : 'en' })}>
              <option value="en">{t('lang.en')}</option>
              <option value="tr">{t('lang.tr')}</option>
            </select>
          </div>
          <h5>{t('settings.integrations')}</h5>
          <button type="button" className="btn" data-open-setup disabled={serverDisabled} onClick={onSetup}>{t('setup.again')}</button>
          <div className="opt">
            <label htmlFor="bridge">{t('settings.bridge')}<small>{t('settings.bridgeHint')}</small></label>
            {bridgePending && <small className="sw-busy" role="status">{t('settings.bridgeInstalling')}</small>}
            <Switch id="bridge" label={t('settings.bridge')} value={fields.statuslineBridge || bridgePending} disabled={serverDisabled || bridgePending} busy={bridgePending}
              onChange={enabled => { if (enabled) setConfirmBridge(true); else update({ statuslineBridge: false }); }} />
          </div>
          <div className="opt">
            <label htmlFor="claudepath">{t('settings.claudePath')}<small>{t('settings.claudePathHint')}</small></label>
            <SettingInput id="claudepath" label={t('settings.claudePath')} value={fields.claudePath} disabled={serverDisabled} allowEmpty
              onCommit={input => update({ claudePath: input.value.trim() })} />
          </div>
          <div className="opt">
            <label htmlFor="codexpath">{t('settings.codexPath')}<small>{t('settings.codexPathHint')}</small></label>
            <SettingInput id="codexpath" label={t('settings.codexPath')} value={fields.codexPath} disabled={serverDisabled} allowEmpty
              onCommit={input => update({ codexPath: input.value.trim() })} />
          </div>
          <div className="opt">
            <label htmlFor="agypath">{t('settings.agyPath')}<small>{t('settings.agyPathHint')}</small></label>
            <SettingInput id="agypath" label={t('settings.agyPath')} value={fields.agyPath} disabled={serverDisabled} allowEmpty
              onCommit={input => update({ agyPath: input.value.trim() })} />
          </div>
          <div className="opt">
            <label htmlFor="term-shell">{t('pty.shell')}<small>{t('pty.shellHint')}</small></label>
            <SettingInput id="term-shell" label={t('pty.shell')} value={fields.terminalShell} disabled={serverDisabled} allowEmpty
              onCommit={input => update({ terminalShell: input.value.trim() })} />
          </div>
          <h5>{t('role.providers')}</h5>
          {providers.map(provider => {
            const id = `enable-${provider}`;
            const name = providerName[provider];
            return <div className="opt" key={provider}>
              <label htmlFor={id}>{name}</label>
              <Switch id={id} label={t('role.enableProvider', { provider: name })} value={fields.enabledProviders?.[provider] !== false}
                disabled={serverDisabled} onChange={enabled => update(base => ({ enabledProviders: {
                  ...DEFAULT_SETTINGS.enabledProviders, ...base.enabledProviders, [provider]: enabled,
                } }))} />
            </div>;
          })}
          <h5>{t('role.children')}</h5>
          <div className="opt">
            <label htmlFor="native-subagents">{t('role.nativeSetting')}</label>
            <Switch id="native-subagents" label={t('role.nativeSetting')} value={fields.nativeSubagents ?? DEFAULT_SETTINGS.nativeSubagents}
              disabled={serverDisabled} onChange={nativeSubagents => update({ nativeSubagents })} />
          </div>
          <div className="opt">
            <label htmlFor="spawn-approval-mode">{t('role.approvalMode')}</label>
            <select id="spawn-approval-mode" disabled={serverDisabled} value={fields.spawnApprovalMode ?? DEFAULT_SETTINGS.spawnApprovalMode}
              onChange={event => update({ spawnApprovalMode: event.currentTarget.value as SpawnApprovalMode })}>
              {approvalModes.map(mode => <option key={mode} value={mode}>{t(`role.mode.${mode}`)}</option>)}
            </select>
          </div>
          <div className="opt">
            <label htmlFor="concurrent-agent-limit">{t('role.concurrentLimit')}</label>
            <SettingInput id="concurrent-agent-limit" label={t('role.concurrentLimit')} min={1} max={20} disabled={serverDisabled}
              value={fields.concurrentAgentLimit ?? DEFAULT_SETTINGS.concurrentAgentLimit}
              onCommit={input => update({ concurrentAgentLimit: input.valueAsNumber })} />
          </div>
          <RoleSettings roles={roles} disabled={serverDisabled} />
          <h5>{t('settings.data')}</h5>
          <button type="button" className="opt opt-link" onClick={onUsage}>
            <span>{t('settings.usage')}<small>{t('settings.usageHint')}</small></span><span className="r">›</span>
          </button>
          <h5>{t('settings.thresholds')}</h5>
          <div className="opt">
            <label htmlFor="stuckmin">{t('settings.stuck')}<small>{t('settings.stuckHint')}</small></label>
            <div className="r"><SettingInput id="stuckmin" label={t('settings.stuck')} value={fields.stuckMinutes}
              disabled={serverDisabled} min={1} onCommit={input => update({ stuckMinutes: input.valueAsNumber })} /> {t('settings.minutes')}</div>
          </div>
          <div className="opt">
            <label htmlFor="limpct">{t('settings.limitWarn')}<small>{t('settings.limitWarnHint')}</small></label>
            <div className="r"><SettingInput id="limpct" label={t('settings.limitWarn')} value={fields.limitPct}
              disabled={serverDisabled} min={1} max={100} step="any" onCommit={input => update({ limitPct: input.valueAsNumber })} /> %</div>
          </div>
          <h5>{t('settings.agyQuota')}</h5>
          <div className="opt">
            <label htmlFor="agyint">{t('settings.agyInterval')}<small>{t('settings.agyIntervalHint')}</small></label>
            <div className="r"><SettingInput id="agyint" label={t('settings.agyInterval')} value={fields.agyIntervalMin}
              disabled={serverDisabled} min={1} step="any" onCommit={input => update({ agyIntervalMin: input.valueAsNumber })} /> {t('settings.minutes')}</div>
          </div>
          <div className="opt">
            <label htmlFor="agyrun">{t('settings.agyOnlyRunning')}</label>
            <Switch id="agyrun" label={t('settings.agyOnlyRunning')} value={fields.agyOnlyWhenRunning} disabled={serverDisabled}
              onChange={agyOnlyWhenRunning => update({ agyOnlyWhenRunning })} />
          </div>
        </div>
        {confirmBridge && (
          <div className="shade open" onClick={event => event.stopPropagation()}>
            <div className="settings" role="alertdialog" aria-modal="true" aria-labelledby="bridge-title" aria-describedby="bridge-body">
              <div className="sh"><h3 id="bridge-title">{t('bridge.title')}</h3></div>
              <div className="sb">
                <p id="bridge-body">{t('bridge.body')}</p>
                <div className="opt">
                  <button type="button" className="btn" autoFocus onClick={() => setConfirmBridge(false)}>{t('bridge.cancel')}</button>
                  <button type="button" className="btn" onClick={() => {
                    setConfirmBridge(false);
                    bridgeWait.current = { acks: 0 };
                    setBridgePending(true);
                    update({ statuslineBridge: true });
                  }}>{t('bridge.enable')}</button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
