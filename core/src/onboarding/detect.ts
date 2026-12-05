import { execFile } from 'node:child_process';
import type { CliStatus, Provider } from '../../../shared/types';
import { scrubTerminalEnv } from '../terminal/shell';
import { CLI_SETUP, installCommand } from './cliSetup';

interface ProbeResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
type Run = (file: string, args: string[], timeoutMs: number) => Promise<ProbeResult>;
type SignIn = Pick<CliStatus, 'signIn' | 'signInReason'>;

export const runProbe: Run = (file, args, timeout) => new Promise(resolve => {
  execFile(file, args, {
    encoding: 'utf8', shell: false, timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    windowsHide: true, env: scrubTerminalEnv(process.env),
  }, (error, stdout, stderr) => {
    resolve({ code: !error ? 0 : typeof error.code === 'number' && !error.signal ? error.code : null,
      timedOut: error?.killed === true && error.signal === 'SIGKILL', stdout, stderr });
  });
});

export function parseVersion(text: string): string | null {
  return /\d+\.\d+\.\d+/.exec(text)?.[0] ?? null;
}

export function compareVersions(a: string, b: string): number {
  const other = b.split('.');
  for (const [index, part] of a.split('.').entries()) {
    const delta = BigInt(part) - BigInt(other[index]);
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
    const loggedIn = result.stdout.includes('Logged in') || result.stderr.includes('Logged in');
    return { signIn: signedInExit && loggedIn ? 'signed-in' : 'signed-out' };
  }
  if (!signedInExit && !status.signedOutExit.includes(result.code)) return failed;
  try {
    const loggedIn: unknown = JSON.parse(result.stdout)?.loggedIn;
    return typeof loggedIn === 'boolean' ? { signIn: loggedIn ? 'signed-in' : 'signed-out' } : failed;
  } catch { return failed; }
}

export async function detectCli(provider: Provider, deps: { command: string[] | null; run: Run }): Promise<CliStatus> {
  const entry = CLI_SETUP[provider];
  const [file, ...prefix] = deps.command ?? [];
  const base = { provider, installed: Boolean(file), canSignIn: Boolean(file && entry.login), minVersion: entry.minVersion,
    docsUrl: entry.docsUrl, installCommand: installCommand(provider, process.platform) };
  if (!file) return { ...base, version: null, versionOk: null, signIn: 'unknown', signInReason: 'not-installed' };
  async function probe(args: readonly string[]): Promise<ProbeResult> {
    try { return await deps.run(file, [...prefix, ...args], 5000); }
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
