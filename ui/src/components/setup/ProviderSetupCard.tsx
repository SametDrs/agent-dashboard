import { useEffect, useRef, useState } from 'react';
import type { CliStatus, TerminalReplyMsg } from '@shared/types';
import { closeTerminal, openTerminal, useCore } from '../../coreStore';
import { useT } from '../../i18n';
import { providerName } from '../SessionGrid';
import { TermView } from '../term/TermView';
import { ErrorNote } from '../ui/State';

export interface InstallConfirmation { row: CliStatus; run(): void }

/** A docs URL as selectable mono text with a copy button and a copy-failure note. */
export function CopyUrl({ url }: { url: string }) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  return <>
    <span className="mono">{url}</span>
    <button type="button" className="btn" onClick={async () => {
      try { await navigator.clipboard.writeText(url); setFailed(false); }
      catch { setFailed(true); }
    }}>{t('setup.copy')}</button>
    {failed && <ErrorNote>{t('setup.copyFailed')}</ErrorNote>}
  </>;
}

export function ProviderSetupCard({ row, active, enabled, toggle, confirm, onExit }: {
  row: CliStatus; active: boolean; enabled: boolean; toggle(): void; confirm(value: InstallConfirmation): void; onExit(): void;
}) {
  const t = useT();
  const name = providerName[row.provider];
  const [id, setId] = useState<string>();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<TerminalReplyMsg['error'] | 'failure'>();
  const owner = useRef<{ id?: string }>();
  const reported = useRef<string>();
  const terminal = useCore().terminals.find(item => item.id === id);
  useEffect(() => {
    const current: { id?: string } = {};
    owner.current = current;
    return () => {
      owner.current = undefined;
      if (current.id) closeTerminal(current.id);
    };
  }, []);
  useEffect(() => {
    if (terminal?.exited && reported.current !== terminal.id) {
      reported.current = terminal.id;
      onExit();
    }
  }, [terminal, onExit]);

  async function launch(kind: 'install' | 'login') {
    const current = owner.current;
    if (!current || opening) return;
    setOpening(true);
    setError(undefined);
    try {
      const reply = await openTerminal({ kind, provider: row.provider }, { cols: 80, rows: 10 });
      if (reply.ok && reply.terminalId) {
        if (current !== owner.current) { closeTerminal(reply.terminalId); return; }
        if (current.id) closeTerminal(current.id);
        current.id = reply.terminalId;
        setId(reply.terminalId);
      } else setError(reply.error ?? 'failure');
    } catch { setError('failure'); }
    finally { setOpening(false); }
  }
  const busy = opening || !!terminal && !terminal.exited;
  return <section className="setup-card" style={{ borderTopColor: `var(--color-${row.provider})` }} aria-label={name}>
    <h4>{name}</h4>
    <p>{row.installed ? t('setup.installed') : t('setup.missing')}{row.installed && row.version && ` · v${row.version}`}</p>
    {row.versionOk === false && <p className="chip warning">{t('setup.old', { version: row.version ?? '—', min: row.minVersion })}</p>}
    <p>{row.signIn === 'unknown' ? '— ' + t(`setup.${row.signInReason ?? 'failed'}`) : t(`setup.${row.signIn}`)}</p>
    <label><input type="checkbox" role="switch" checked={enabled} onChange={toggle} /> {t('setup.use', { provider: name })}</label>
    {!row.installed && (row.installCommand
      ? <button className="btn" disabled={busy} onClick={() => confirm({ row, run: () => void launch('install') })}>{t('setup.install')}</button>
      : <CopyUrl url={row.docsUrl} />)}
    {row.canSignIn && <button className="btn" disabled={busy} onClick={() => void launch('login')}>{t('setup.login')}</button>}
    {error && <ErrorNote>{t(`pty.${error}`)}</ErrorNote>}
    {id && <div className="setup-terminal"><TermView terminalId={id} active={active} label={name} /></div>}
    {terminal?.exited && <span className="chip">{terminal.exitCode === null ? t('pty.exited') : t('pty.code', { code: terminal.exitCode })}</span>}
  </section>;
}
