import { dialog, MessageChannelMain, utilityProcess, type MessagePortMain, type UtilityProcess } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CoreControl, CoreStatus } from '../../shared/coreControl';
import { createProcessJob, type ProcessJob } from '../../core/src/process/job';

export interface CoreHandle {
  /** Hands one end of a MessageChannel to core. */
  connect(port: MessagePortMain): void;
  /** Asks core to stop; terminates the job if it does not exit in time. */
  shutdown(timeoutMs?: number): Promise<void>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const restartWindowMs = 60_000;

/** Forks core, contains it (and its CLI children) in a Job Object, restarts it once after a crash. */
export async function startCore(dataDir: string, onRestarted?: () => void): Promise<CoreHandle> {
  let job: ProcessJob = createProcessJob();
  let child!: UtilityProcess;
  let stopping = false;
  let lastCrash = 0;
  let restarted = false;

  const spawn = (isRestart = false) => new Promise<void>((resolve, reject) => {
    const args = [`--data-dir=${dataDir}`];
    // Test hook: point core at a fixture home (never set outside e2e runs).
    if (process.env['AD_E2E'] === '1' && process.env['AD_E2E_HOME']) args.push(`--home=${process.env['AD_E2E_HOME']}`);
    const proc = utilityProcess.fork(path.join(here, 'core.js'), args, {
      serviceName: 'core',
      stdio: 'pipe',
    });
    child = proc;
    proc.stderr?.on('data', d => process.stderr.write(`[core] ${d}`));
    proc.stdout?.on('data', d => process.stdout.write(`[core] ${d}`));
    let settled = false;
    proc.on('spawn', () => {
      if (process.env['AD_E2E'] === '1') (globalThis as { __corePid?: number }).__corePid = proc.pid;
      try { if (proc.pid !== undefined) job.assign(proc.pid); }
      catch (error) { console.error('core: job assign failed:', error); }
    });
    proc.on('message', (msg: CoreStatus) => {
      if (msg?.type === 'ready' && !settled) { settled = true; resolve(); if (isRestart) onRestarted?.(); }
    });
    proc.on('exit', code => {
      if (!settled) { settled = true; reject(new Error(`core exited during startup (code ${code})`)); }
      if (stopping || child !== proc) return;
      job.terminate();
      job = createProcessJob();
      const now = Date.now();
      if (!restarted || now - lastCrash > restartWindowMs) {
        restarted = true;
        lastCrash = now;
        spawn(true).catch(error => console.error('core restart failed:', error));
      } else {
        dialog.showErrorBox('Core stopped', 'The background core crashed repeatedly and was not restarted.');
      }
    });
  });

  await spawn();
  const handle: CoreHandle = {
    connect(port) {
      const control: CoreControl = { type: 'connect' };
      child.postMessage(control, [port]);
    },
    async shutdown(timeoutMs = 8000) {
      stopping = true;
      const proc = child;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { job.terminate(); resolve(); }, timeoutMs);
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
        const control: CoreControl = { type: 'shutdown' };
        proc.postMessage(control);
      });
      job.close();
    },
  };
  if (process.env['AD_E2E'] === '1') {
    // Test hook: attach a throwaway client and return its first message (the snapshot).
    (globalThis as { __coreSnapshot?: () => Promise<unknown> }).__coreSnapshot = () => new Promise(resolve => {
      const { port1, port2 } = new MessageChannelMain();
      port2.once('message', e => { port2.close(); resolve(e.data); });
      port2.start();
      handle.connect(port1);
    });
  }
  return handle;
}
