import os from 'node:os';
import { parseCoreControl, type CoreStatus } from '../../shared/coreControl';
import { CoreHub } from './hub';
import { registryPathRefresh } from './onboarding/searchPath';
import { portClient, type PortLike } from './portClient';

/** Minimal typing of Electron's utilityProcess parentPort (no electron import). */
interface ParentPort {
  postMessage(msg: CoreStatus): void;
  on(ev: 'message', cb: (e: { data: unknown; ports: PortLike[] }) => void): void;
}

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find(a => a.startsWith(prefix))?.slice(prefix.length);
}

/**
 * `--<provider>-command=<json array of strings>` (claude, codex, agy): a fixed command instead of the resolved
 * binary. E2E only: ignored unless AD_E2E=1 (main passes them only from its test hooks as well).
 */
function fixedCommand(name: 'claude-command' | 'codex-command' | 'agy-command'): string[] | undefined {
  const raw = arg(name);
  if (raw === undefined || process.env['AD_E2E'] !== '1') return undefined;
  const parsed: unknown = JSON.parse(raw);
  const nul = String.fromCharCode(0);
  if (!Array.isArray(parsed) || parsed.length === 0
    || !parsed.every(s => typeof s === 'string' && s.length > 0 && !s.includes(nul))) {
    throw new Error(`invalid --${name}: expected a non-empty JSON array of non-empty strings without NUL`);
  }
  return parsed as string[];
}

function run() {
  const parent = (process as unknown as { parentPort?: ParentPort }).parentPort;
  if (!parent) throw new Error('core must run as an Electron utilityProcess (no parentPort)');
  const dataDir = arg('data-dir');
  if (!dataDir) throw new Error('missing --data-dir=<path>');
  const hub = new CoreHub({
    home: arg('home') || os.homedir(), dataDir,
    skipOnboarding: process.env['AD_E2E'] === '1' && process.argv.includes('--skip-onboarding'),
    setup: { registryPath: registryPathRefresh(process.env) },
    claudeCommand: fixedCommand('claude-command'), codexCommand: fixedCommand('codex-command'), agyCommand: fixedCommand('agy-command'),
  });
  const abort = new AbortController();
  let started = false;
  let stopping = false;

  const post = (msg: CoreStatus) => {
    try { parent.postMessage(msg); } catch (error) { console.error('core: cannot reach main:', error); }
  };
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    abort.abort();
    void hub.stop()
      .catch(error => console.error('core shutdown:', error))
      .finally(() => { post({ type: 'stopped' }); process.exit(0); });
  };

  // Registered before anything starts, so a shutdown during start is never missed.
  parent.on('message', e => {
    try {
      const control = parseCoreControl(e.data);
      if (control?.type === 'start') {
        if (started || stopping) return;
        started = true;
        hub.start(abort.signal).then(
          () => { if (!stopping) post({ type: 'ready' }); },
          error => {
            if (stopping) return; // aborted by shutdown; shutdown() exits.
            console.error('core failed to start:', error);
            process.exit(1);
          });
      } else if (control?.type === 'connect') {
        const port = e.ports?.[0];
        if (!port) return;
        if (stopping) port.close();
        else hub.attach(portClient(port));
      } else if (control?.type === 'shutdown') {
        shutdown();
      }
    } catch (error) {
      console.error('core control:', error);
    }
  });
}

try {
  run();
} catch (error) {
  console.error('core failed to start:', error);
  process.exit(1);
}
