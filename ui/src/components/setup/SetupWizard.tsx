import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CliStatus, Provider, ServerSettings } from '@shared/types';
import { detectSetup, send } from '../../coreStore';
import { useT } from '../../i18n';
import { providerName } from '../SessionGrid';
import { ErrorNote } from '../ui/State';
import { CopyUrl, ProviderSetupCard, type InstallConfirmation } from './ProviderSetupCard';

type Choices = Record<Provider, boolean>;
type DetectError = 'unavailable' | 'detectTimeout' | 'cancelled' | 'detectFailed';
const none: Choices = { claude: false, codex: false, agy: false };
const detectError = (error: unknown): DetectError => {
  const message = error instanceof Error ? error.message : '';
  return message === 'setup-unavailable' ? 'unavailable' : message === 'timeout' ? 'detectTimeout' : 'detectFailed';
};
/** Escape typed inside an inline terminal belongs to the CLI (menus, prompts), not to the wizard. */
const inTerminal = (target: EventTarget | null) => target instanceof Element && !!target.closest('.setup-terminal, .pty-view');

export function SetupWizard({ settings, onFinish, onClose }: {
  settings: ServerSettings; onFinish(next: { enabledProviders: Choices }): void; onClose?: () => void;
}) {
  const t = useT();
  const [step, setStep] = useState<'welcome' | 'providers' | 'done'>('welcome');
  const [rows, setRows] = useState<CliStatus[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<DetectError>();
  const [overrides, setOverrides] = useState<Partial<Choices>>({});
  const [confirm, setConfirm] = useState<InstallConfirmation>();
  const root = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const confirmTrigger = useRef<HTMLElement>();
  const generation = useRef(0);
  const detect = useCallback(async () => {
    const run = ++generation.current;
    setBusy(true);
    setError(undefined);
    try {
      const result = await detectSetup();
      if (run !== generation.current) return;
      setRows(result);
    } catch (caught) { if (run === generation.current) setError(detectError(caught)); }
    finally { if (run === generation.current) setBusy(false); }
  }, []);
  const cancel = () => { ++generation.current; setBusy(false); setError('cancelled'); };
  useEffect(() => {
    void detect();
    return () => { ++generation.current; };
  }, [detect]);
  const onExit = useCallback(() => { send({ type: 'refreshProviders' }); void detect(); }, [detect]);

  useLayoutEffect(() => {
    const opener = document.activeElement;
    return () => { queueMicrotask(() => {
      const target = opener instanceof HTMLElement && opener.isConnected && opener !== document.body
        ? opener : document.querySelector<HTMLElement>('[role="dialog"] [data-open-setup]');
      if (target) target.focus();
      else if (document.activeElement === document.body) document.querySelector<HTMLElement>('main')?.focus();
    }); };
  }, []);
  useLayoutEffect(() => { dialog.current?.querySelector<HTMLElement>('h3')?.focus(); }, [step]);
  useLayoutEffect(() => {
    dialog.current?.toggleAttribute('inert', !!confirm);
    if (confirm) root.current?.querySelector<HTMLElement>('[role="alertdialog"] button')?.focus();
    else if (confirmTrigger.current) {
      if (confirmTrigger.current.matches(':enabled')) confirmTrigger.current.focus();
      else dialog.current?.querySelector<HTMLElement>('h3')?.focus();
      confirmTrigger.current = undefined;
    }
  }, [confirm]);

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape' && !inTerminal(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        if (confirm) setConfirm(undefined);
        else onClose?.();
      }
      if (event.key !== 'Tab' || event.ctrlKey || event.altKey || event.metaKey) return;
      const modal = confirm ? root.current?.querySelector('[role="alertdialog"]') : dialog.current;
      const controls = Array.from(modal?.querySelectorAll<HTMLElement>('button:enabled, select:enabled, input:enabled, textarea:enabled') ?? [])
        .filter(el => !el.closest('[hidden]') && el.tabIndex >= 0);
      const index = controls.indexOf(document.activeElement as HTMLElement);
      if (index < 0 || (event.shiftKey ? index === 0 : index === controls.length - 1)) {
        event.preventDefault();
        (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
      }
    }
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, [confirm, onClose]);
  const defaults = { ...none };
  for (const row of rows) defaults[row.provider] = row.installed;
  // Re-run from Settings starts from the saved choice; first run starts from detection.
  const selected = { ...(onClose ? settings.enabledProviders : defaults), ...overrides };
  // Without any detection result, Skip keeps the saved providers instead of writing an empty list.
  const skipChoice = rows.length ? defaults : settings.enabledProviders;
  const locked = busy && rows.length === 0;
  const names = rows.filter(row => selected[row.provider]).map(row => providerName[row.provider]);
  return <div className="shade open" ref={root}>
    <div ref={dialog} className="settings setup-wizard" role="dialog" aria-modal="true" aria-labelledby="setup-title">
      <div className="sh"><h3 id="setup-title" tabIndex={-1}>{t(`setup.${step}`)}</h3>
        {onClose && <button className="x" aria-label={t('new.close')} onClick={onClose}>×</button>}
      </div>
      <div className="sb setup-body">
        {step === 'welcome' && <>
          <p>{t('setup.about')}</p><p>{t('setup.privacy')}</p>
          <label>{t('settings.language')} <select value={settings.language} onChange={event =>
            send({ type: 'settings', settings: { ...settings, language: event.target.value === 'tr' ? 'tr' : 'en' } })}>
            <option value="en">{t('lang.en')}</option><option value="tr">{t('lang.tr')}</option>
          </select></label>
        </>}
        <div hidden={step !== 'providers'}>
          {busy && <div className="setup-status"><p role="status" aria-busy="true">{t(rows.length ? 'setup.rechecking' : 'setup.checking')}</p>
            {locked && <button className="btn sm" onClick={cancel}>{t('new.cancel')}</button>}</div>}
          <div className="setup-grid">{rows.map(row => <ProviderSetupCard key={row.provider} row={row} active={step === 'providers'} enabled={selected[row.provider]}
            toggle={() => setOverrides(current => ({ ...current, [row.provider]: !selected[row.provider] }))}
            confirm={value => { confirmTrigger.current = document.activeElement as HTMLElement; setConfirm(value); }} onExit={onExit} />)}</div>
          {!busy && !error && <button className="btn" onClick={detect}>{t('setup.check')}</button>}
        </div>
        {error && step !== 'done' && <ErrorNote retryLabel={t('office.retry')} onRetry={detect}>{t(`setup.${error}`)}</ErrorNote>}
        {step === 'done' && <p>{names.length ? names.join(', ') : t('setup.later')}</p>}
        <div className="setup-actions">
          {step !== 'done' && !onClose && <button className="btn" disabled={locked}
            onClick={() => onFinish({ enabledProviders: skipChoice })}>{t('setup.skip')}</button>}
          {step !== 'welcome' && <button className="btn" onClick={() => setStep(step === 'done' ? 'providers' : 'welcome')}>{t('setup.back')}</button>}
          {step === 'done' ? <button className="btn primary" onClick={() => onFinish({ enabledProviders: selected })}>{t('setup.finish')}</button>
            : <button className="btn primary" disabled={step === 'providers' && locked}
              onClick={() => setStep(step === 'welcome' ? 'providers' : 'done')}>{t('setup.next')}</button>}
        </div>
      </div>
    </div>
    {confirm && <div className="shade open"><div className="settings" role="alertdialog" aria-modal="true" aria-labelledby="install-title">
      <div className="sh"><h3 id="install-title">{t('setup.confirm', { provider: providerName[confirm.row.provider] })}</h3></div>
      <div className="sb setup-body"><code className="mono">{confirm.row.installCommand}</code><CopyUrl url={confirm.row.docsUrl} />
        <div className="setup-actions"><button className="btn" onClick={() => setConfirm(undefined)}>{t('new.cancel')}</button>
          <button className="btn primary" onClick={() => { setConfirm(undefined); confirm.run(); }}>{t('setup.run')}</button></div>
      </div>
    </div></div>}
  </div>;
}
