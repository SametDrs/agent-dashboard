import { createRequire } from 'node:module';

/** The subset of a node-pty process the terminal manager uses. */
export interface PtyProcess {
  readonly pid: number;
  onData(cb: (data: string) => void): { dispose(): void };
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(): void;
  /** Release an exited ConPTY by its handle, without enumerating console PIDs. */
  release?(): void;
}

export interface PtySpawnOptions {
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  name: 'xterm-256color';
}

export type PtySpawn = (file: string, args: string[], opts: PtySpawnOptions) => PtyProcess;

type NodePtySpawn = (file: string, args: string[], opts: PtySpawnOptions & { useConpty?: boolean }) => PtyProcess;

// node-pty is the only native PTY entry; it is required on first use, like koffi in jobWin32.ts.
const req = createRequire(import.meta.url);
const defaultLoad = (): unknown => req('node-pty');

let cached: { spawn: PtySpawn | null } | undefined;

/**
 * Loads node-pty once and caches the result (also a failure). Returns null and logs one error when the
 * module cannot be required or has no `spawn`; then only terminals are unavailable.
 */
export function loadPty(load: () => unknown = defaultLoad): PtySpawn | null {
  if (cached) return cached.spawn;
  let spawn: PtySpawn | null = null;
  try {
    const mod = load() as { spawn?: unknown } | null | undefined;
    const raw = mod && typeof mod === 'object' ? mod.spawn : undefined;
    if (typeof raw !== 'function') throw new Error('node-pty has no spawn function');
    const nodeSpawn = raw as NodePtySpawn;
    spawn = (file, args, opts) => {
      const pty = nodeSpawn(file, args, {
        cwd: opts.cwd, env: opts.env, cols: opts.cols, rows: opts.rows, name: opts.name,
        ...(process.platform === 'win32' ? { useConpty: true } : {}),
      });
      if (process.platform === 'win32') {
        // node-pty 1.1.0 has no public handle-only disposal. Its kill() also looks up
        // processes by PID, which is unsafe once the console leader has exited.
        const { _agent } = pty as PtyProcess & { _agent: {
          _pty: number; _ptyNative: { kill(handle: number, useConptyDll: boolean): void };
          _conoutSocketWorker: { dispose(): void };
        } };
        if (typeof _agent?._pty !== 'number' || typeof _agent._ptyNative?.kill !== 'function'
          || typeof _agent._conoutSocketWorker?.dispose !== 'function') {
          pty.release = () => pty.kill();
        } else pty.release = () => {
          try { _agent._ptyNative.kill(_agent._pty, false); }
          finally { _agent._conoutSocketWorker.dispose(); }
        };
      }
      return pty;
    };
  } catch (error) {
    console.error('terminal: node-pty unavailable:', error instanceof Error ? error.message : String(error));
    spawn = null;
  }
  cached = { spawn };
  return spawn;
}

/** Tests only: forget the cached load result. */
export function resetPtyForTest(): void {
  cached = undefined;
}
