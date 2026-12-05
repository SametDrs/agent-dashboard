import { spawn as nodeSpawn } from 'node:child_process';
import type { CliStatus, Provider } from '../../../shared/types';
import { killPidTree } from '../providers/processTree';
import { scrubTerminalEnv } from '../terminal/shell';
import { CLI_SETUP, installCommand } from './cliSetup';

export interface ProbeResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
export type Run = (file: string, args: string[], timeoutMs: number, signal?: AbortSignal) => Promise<ProbeResult>;
type SignIn = Pick<CliStatus, 'signIn' | 'signInReason'>;

export const PROBE_TIMEOUT_MS = 5000;
/** Overall limit for one detection round (all providers, version + status in parallel). */
export const SETUP_DEADLINE_MS = 15_000;
const MAX_OUTPUT = 64 * 1024;
const EXIT_GRACE_MS = 500;

export interface ProbeRunnerDeps {
  spawn?: typeof nodeSpawn;
  killTree?: (pid: number, leaderLive?: boolean) => Promise<void>;
  /** After the child exits, how long to wait for pipes a grandchild may still hold. */
  exitGraceMs?: number;
}

/** Runs a CLI probe without a shell. The timeout is a hard limit: it settles even when a grandchild
 * keeps the pipes open, destroys the pipes and kills the process tree. Output over the cap is a failure. */
export function createProbeRunner(deps: ProbeRunnerDeps = {}): Run {
  const spawn = deps.spawn ?? nodeSpawn;
  const killTree = deps.killTree ?? killPidTree;
  const graceMs = deps.exitGraceMs ?? EXIT_GRACE_MS;
  return (file, args, timeoutMs, signal) => new Promise<ProbeResult>(resolve => {
    const failed = (timedOut = false): ProbeResult => ({ code: null, stdout: '', stderr: '', timedOut });
    if (signal?.aborted) { resolve(failed()); return; }
    let child: ReturnType<typeof nodeSpawn>;
    try {
      child = spawn(file, args, {
        shell: false, windowsHide: true, env: scrubTerminalEnv(process.env), stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve(failed());
      return;
    }
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let size = 0;
    let settled = false;
    let exited = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const collected = (code: number | null): ProbeResult => ({ code, timedOut: false,
      stdout: Buffer.concat(chunks.stdout).toString('utf8'), stderr: Buffer.concat(chunks.stderr).toString('utf8') });
    const finish = (result: ProbeResult, kill: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      signal?.removeEventListener('abort', onAbort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const { pid } = child;
      // Once the leader has exited only its POSIX group remains; on Windows the pid may be reused.
      if (kill && pid !== undefined) void killTree(pid, !exited).catch(() => {});
      resolve(result);
    };
    const onAbort = () => finish(failed(), true);
    const timer = setTimeout(() => finish(failed(true), true), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream]?.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT) finish(failed(), true);
        else chunks[stream].push(chunk);
      });
      child[stream]?.on('error', () => {});
    }
    child.on('error', () => finish(failed(), true));
    child.on('exit', (code, sig) => {
      exited = true;
      const exitCode = sig ? null : code;
      graceTimer = setTimeout(() => finish(collected(exitCode), true), graceMs);
    });
    child.on('close', (code, sig) => finish(collected(sig ? null : code), false));
  });
}

export const runProbe: Run = createProbeRunner();

export function parseVersion(text: string): string | null {
  return /\d+\.\d+\.\d+/.exec(text)?.[0] ?? null;
}

/** Numeric dotted comparison. Missing parts count as 0, non-numeric parts as 0. */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => value.split('.').map(part => /^\d+$/.test(part) ? BigInt(part) : 0n);
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const delta = (left[index] ?? 0n) - (right[index] ?? 0n);
    if (delta !== 0n) return delta < 0n ? -1 : 1;
  }
  return 0;
}

function signInState(provider: Provider, result: ProbeResult | null): SignIn {
  const status = CLI_SETUP[provider].status;
  if (!status || !result) return { signIn: 'unknown', signInReason: 'no-status-command' };
  if (result.timedOut) return { signIn: 'unknown', signInReason: 'timeout' };
  const failed = { signIn: 'unknown', signInReason: 'failed' } as const;
  if (result.code === null) return failed;
  const signedInExit = status.signedInExit.includes(result.code);
  if (provider === 'codex') {
    // Exit 0 + "Logged in" = signed in; a non-zero exit that says "not logged in" = signed out; anything else is unknown.
    const output = `${result.stdout}\n${result.stderr}`;
    const notLoggedIn = /not logged in/i.test(output);
    if (signedInExit && !notLoggedIn && output.includes('Logged in')) return { signIn: 'signed-in' };
    if (!signedInExit && notLoggedIn) return { signIn: 'signed-out' };
    return failed;
  }
  if (!signedInExit && !status.signedOutExit.includes(result.code)) return failed;
  try {
    const loggedIn: unknown = JSON.parse(result.stdout)?.loggedIn;
    return typeof loggedIn === 'boolean' ? { signIn: loggedIn ? 'signed-in' : 'signed-out' } : failed;
  } catch { return failed; }
}

export async function detectCli(provider: Provider, deps: { command: string[] | null; run: Run; signal?: AbortSignal }): Promise<CliStatus> {
  const entry = CLI_SETUP[provider];
  const [file, ...prefix] = deps.command ?? [];
  const base = { provider, installed: Boolean(file), canSignIn: Boolean(file && entry.login), minVersion: entry.minVersion,
    docsUrl: entry.docsUrl, installCommand: installCommand(provider, process.platform) };
  if (!file) return { ...base, version: null, versionOk: null, signIn: 'unknown', signInReason: 'not-installed' };
  async function probe(args: readonly string[]): Promise<ProbeResult> {
    try { return await deps.run(file, [...prefix, ...args], PROBE_TIMEOUT_MS, deps.signal); }
    catch { return { code: null, stdout: '', stderr: '', timedOut: false }; }
  }
  const [versionResult, statusResult] = await Promise.all([
    probe(entry.versionArgs), entry.status ? probe(entry.status.args) : null,
  ]);
  const version = !versionResult.timedOut && versionResult.code === 0
    ? parseVersion(versionResult.stdout) ?? parseVersion(versionResult.stderr) : null;
  return { ...base, version, versionOk: version === null ? null : compareVersions(version, entry.minVersion) >= 0,
    ...signInState(provider, statusResult) };
}

/** Detects all providers in parallel. At the deadline (or on `signal`) the probes are aborted and it rejects. */
export function detectAll(
  commands: readonly { provider: Provider; command: string[] | null }[],
  deps: { run: Run; signal?: AbortSignal; deadlineMs?: number },
): Promise<CliStatus[]> {
  const controller = new AbortController();
  const signal = deps.signal ? AbortSignal.any([deps.signal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('CLI detection timed out'));
    }, deps.deadlineMs ?? SETUP_DEADLINE_MS);
  });
  const all = Promise.all(commands.map(({ provider, command }) => detectCli(provider, { command, run: deps.run, signal })));
  return Promise.race([all, deadline]).finally(() => clearTimeout(timer));
}
