import { createRequire } from 'node:module';

/** The subset of a node-pty process the terminal manager uses. */
export interface PtyProcess {
  readonly pid: number;
  onData(cb: (data: string) => void): { dispose(): void };
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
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
    spawn = (file, args, opts) => nodeSpawn(file, args, {
      cwd: opts.cwd, env: opts.env, cols: opts.cols, rows: opts.rows, name: opts.name,
      ...(process.platform === 'win32' ? { useConpty: true } : {}),
    });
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
