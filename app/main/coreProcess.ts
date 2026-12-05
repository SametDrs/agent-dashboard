import { app, dialog, MessageChannelMain, utilityProcess, type MessagePortMain, type UtilityProcess } from 'electron';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCoreStatus, type CoreControl } from '../../shared/coreControl';
import { createProcessJob, type ProcessJob } from '../../core/src/process/job';
import { recoverBridge } from '../../core/src/process/recoverBridge';

export interface CoreHandle {
  /** Hands one end of a MessageChannel to core. Throws when no core is running. */
  connect(port: MessagePortMain): void;
  /** Asks core to stop; kills it (and its job) if it does not exit in time. */
  shutdown(timeoutMs?: number): Promise<void>;
}

export interface CoreEvents {
  /** A restarted core is ready; windows need a fresh port. */
  onRestarted?(): void;
  /** The running core exited unexpectedly (a restart may follow). */
  onDisconnected?(): void;
}

interface Running {
  proc: UtilityProcess;
  job: ProcessJob;
  /** Posted 'ready': contained, started, accepting clients. */
  ready: boolean;
  exited: boolean;
  exit: Promise<void>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const restartWindowMs = 60_000;
const killWaitMs = 3000;
const defaultStopMs = 8000;

/** Test hooks (fixture home, pid/snapshot globals) exist only in unpackaged e2e runs. */
export const testHooks = () => !app.isPackaged && process.env['AD_E2E'] === '1';

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function waitExit(run: Running, ms: number) {
  if (run.exited) return Promise.resolve(true);
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    run.exit.then(() => true),
    new Promise<boolean>(r => { timer = setTimeout(() => r(false), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Forks core, contains it (and its CLI children) in a Job Object before letting it start,
 * restarts it once after a crash. On win32 a core that cannot be contained is killed.
 */
export async function startCore(dataDir: string, events: CoreEvents = {}, signal?: AbortSignal): Promise<CoreHandle> {
  const home = testHooks() && process.env['AD_E2E_HOME'] ? process.env['AD_E2E_HOME'] : os.homedir();
  let current: Running | undefined;
  let stopping = false;
  let lastCrash = 0;
  let restarted = false;

  // A core that died without restoring the statusline (it cannot after a kill) leaves its lock behind.
  // Runs are chained, so a later caller (shutdown) also waits for one already in flight.
  let recovering: Promise<void> = Promise.resolve();
  const recover = () => recovering = recovering.then(() => recoverBridge(home, dataDir))
    .then(result => { if (result !== 'no-lock') console.log(`statusline bridge recovery: ${result}`); })
    .catch(error => console.error('statusline bridge recovery failed:', error));

  // The error box blocks the main loop, so recovery finishes first; none while quitting.
  const fatal = (detail: string) => {
    void recover().finally(() => { if (!stopping) dialog.showErrorBox('Core stopped', detail); });
  };

  const spawn = (isRestart: boolean) => new Promise<void>((resolve, reject) => {
    const job = createProcessJob();
    const args = [`--data-dir=${dataDir}`];
    if (testHooks() && process.env['AD_E2E_ONBOARDING'] !== '1') args.push('--skip-onboarding');
    if (testHooks() && process.env['AD_E2E_HOME']) args.push(`--home=${home}`);
    // e2e only: fake provider commands (JSON arrays); core validates them.
    for (const [env, flag] of [['AD_E2E_CLAUDE_COMMAND', 'claude-command'], ['AD_E2E_CODEX_COMMAND', 'codex-command'], ['AD_E2E_AGY_COMMAND', 'agy-command']] as const) {
      if (testHooks() && process.env[env]) args.push(`--${flag}=${process.env[env]}`);
    }
    let proc: UtilityProcess;
    try {
      proc = utilityProcess.fork(path.join(here, 'core.js'), args, { serviceName: 'core', stdio: 'pipe' });
    } catch (error) {
      job.close();
      throw error;
    }
    let markExited!: () => void;
    const run: Running = { proc, job, ready: false, exited: false, exit: new Promise<void>(r => { markExited = r; }) };
    current = run;
    let settled = false;
    let ready = false;
    let uncontained: string | undefined;
    const fail = (error: Error) => { if (!settled) { settled = true; reject(error); } };

    proc.stderr?.on('data', d => process.stderr.write(`[core] ${d}`));
    proc.stdout?.on('data', d => process.stdout.write(`[core] ${d}`));
    proc.on('spawn', () => {
      if (testHooks()) (globalThis as { __corePid?: number }).__corePid = proc.pid;
      try {
        if (proc.pid === undefined) throw new Error('core has no pid');
        job.assign(proc.pid);
      } catch (error) {
        // Fail closed: never let core (and the CLIs it spawns) run outside the job.
        uncontained = `The background core could not be contained in a job object and was stopped: ${message(error)}`;
        console.error('core:', uncontained);
        fail(new Error(uncontained));
        proc.kill();
        return;
      }
      if (stopping) return; // a shutdown is already on its way; never start
      try {
        const control: CoreControl = { type: 'start' };
        proc.postMessage(control);
      } catch (error) {
        fail(new Error(`core start failed: ${message(error)}`));
        proc.kill();
      }
    });
    proc.on('message', (msg: unknown) => {
      if (!isCoreStatus(msg) || msg.type !== 'ready' || settled) return;
      settled = ready = run.ready = true;
      resolve();
      if (isRestart && !stopping) events.onRestarted?.();
    });
    proc.on('exit', code => {
      run.exited = true;
      markExited();
      // Whatever core left running (CLI children) goes with it.
      job.terminate();
      const wasCurrent = current === run;
      if (!isRestart && !ready) {
        // The first start reports to the caller, which exits the app: never restart it.
        if (!settled) {
          settled = true;
          const error = new Error(`core exited during startup (code ${code})`);
          void recover().finally(() => reject(error));
        }
        return;
      }
      if (!settled) {
        settled = true;
        reject(new Error(uncontained ?? `core exited during startup (code ${code})`));
      }
      if (stopping || !wasCurrent) return;
      events.onDisconnected?.();
      const now = Date.now();
      if (uncontained) {
        fatal(uncontained);
      } else if (!restarted || now - lastCrash > restartWindowMs) {
        restarted = true;
        lastCrash = now;
        spawn(true).catch(error => {
          console.error('core restart failed:', error);
          // No new process was forked (its exit handler covers every other failure).
          if (current === run && !stopping) fatal(`The background core could not be restarted: ${message(error)}`);
        });
      } else {
        fatal('The background core crashed repeatedly and was not restarted.');
      }
    });
  });

  let stopped: Promise<void> | undefined;
  /** Graceful stop with timeout, then kill; always ends with bridge recovery. Idempotent. */
  const stop = (timeoutMs: number) => stopped ??= (async () => {
    stopping = true;
    const run = current;
    if (!run) return;
    if (!run.exited) {
      try {
        const control: CoreControl = { type: 'shutdown' };
        run.proc.postMessage(control);
      } catch (error) {
        console.error('core shutdown request failed:', error);
      }
      if (!await waitExit(run, timeoutMs)) {
        console.error('core did not stop in time; killing it');
        try { run.proc.kill(); } catch { /* already gone */ }
        run.job.terminate();
        await waitExit(run, killWaitMs);
      }
    }
    run.job.close();
    // A graceful core released its lock (no-op); a killed or crashed one may not have.
    await recover();
  })();

  // Quitting during the first start: stop the starting core instead of waiting for 'ready'.
  if (signal?.aborted) throw new Error('core start aborted');
  const onAbort = () => { void stop(defaultStopMs); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await spawn(false);
  } catch (error) {
    if (stopped) await stopped;
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  const handle: CoreHandle = {
    connect(port) {
      const run = current;
      if (!run || !run.ready || run.exited || stopping) throw new Error('core is not running');
      const control: CoreControl = { type: 'connect' };
      run.proc.postMessage(control, [port]);
    },
    shutdown: (timeoutMs = defaultStopMs) => stop(timeoutMs),
  };
  if (testHooks()) {
    // Test hook: attach a throwaway client and return its first message (the snapshot).
    (globalThis as { __coreSnapshot?: () => Promise<unknown> }).__coreSnapshot = () => new Promise((resolve, reject) => {
      const { port1, port2 } = new MessageChannelMain();
      port2.once('message', e => { port2.close(); resolve(e.data); });
      port2.start();
      try { handle.connect(port1); } catch (error) { port1.close(); port2.close(); reject(error); }
    });
  }
  return handle;
}
