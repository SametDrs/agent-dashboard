import os from 'node:os';
import type { CoreControl, CoreStatus } from '../../shared/coreControl';
import { CoreHub } from './hub';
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

function parseControl(data: unknown): CoreControl | undefined {
  if (!data || typeof data !== 'object' || !('type' in data)) return undefined;
  return data.type === 'connect' || data.type === 'shutdown' ? { type: data.type } : undefined;
}

async function run() {
  const parent = (process as unknown as { parentPort?: ParentPort }).parentPort;
  if (!parent) throw new Error('core must run as an Electron utilityProcess (no parentPort)');
  const dataDir = arg('data-dir');
  if (!dataDir) throw new Error('missing --data-dir=<path>');
  const hub = new CoreHub({ home: arg('home') || os.homedir(), dataDir });
  await hub.start();
  parent.on('message', e => {
    try {
      const control = parseControl(e.data);
      if (control?.type === 'connect') {
        const port = e.ports?.[0];
        if (port) hub.attach(portClient(port));
      } else if (control?.type === 'shutdown') {
        void hub.stop()
          .catch(error => console.error('core shutdown:', error))
          .finally(() => { parent.postMessage({ type: 'stopped' }); process.exit(0); });
      }
    } catch (error) {
      console.error('core control:', error);
    }
  });
  parent.postMessage({ type: 'ready' });
}

run().catch(error => {
  console.error('core failed to start:', error);
  process.exit(1);
});
