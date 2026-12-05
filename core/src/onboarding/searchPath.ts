import { execFile } from 'node:child_process';
import path from 'node:path';
import { binarySearchPath } from '../providers/resolveBinary';

/** Raw (unexpanded) registry Path values, machine first, then user. */
export type RegistryPathReader = (signal?: AbortSignal) => Promise<string[]>;

interface ExecOptions {
  encoding: 'utf8'; shell: false; windowsHide: true; timeout: number; maxBuffer: number; signal?: AbortSignal;
}
type Exec = (file: string, args: string[], opts: ExecOptions, cb: (error: Error | null, stdout: string) => void) => unknown;

const REG_TIMEOUT_MS = 3000;
const REG_KEYS = [
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  'HKCU\\Environment',
] as const;
const WIN_ABSOLUTE = /^(?:[a-zA-Z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;

const defaultExec: Exec = (file, args, opts, cb) => execFile(file, args, opts, (error, stdout) => cb(error, String(stdout)));

/** False under AD_E2E=1: E2E runs must search only the PATH they pass, never the host's registry PATH. */
export function registryPathRefresh(env: NodeJS.ProcessEnv): boolean {
  return env['AD_E2E'] !== '1';
}

/** Expands %NAME% from env (case-insensitive). Null when a variable is not set. */
export function expandWindowsVars(value: string, env: NodeJS.ProcessEnv): string | null {
  const lookup = new Map(Object.entries(env).map(([key, val]) => [key.toUpperCase(), val]));
  let missing = false;
  const expanded = value.replace(/%([^%;]+)%/g, (_match, name: string) => {
    const found = lookup.get(name.toUpperCase());
    if (found === undefined || found === '') { missing = true; return ''; }
    return found;
  });
  return missing ? null : expanded;
}

export function parseRegPath(output: string): string | null {
  return /^\s+Path\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/im.exec(output)?.[1] ?? null;
}

/** Reads the machine and user Path from the registry with reg.exe (absolute, no shell, timeout). Windows only. */
export async function readRegistryPath(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal,
  platform: NodeJS.Platform = process.platform, exec: Exec = defaultExec): Promise<string[]> {
  if (platform !== 'win32') return [];
  const systemRoot = expandWindowsVars('%SystemRoot%', env);
  if (!systemRoot || !WIN_ABSOLUTE.test(systemRoot) || systemRoot.includes('\0')) return [];
  const reg = path.win32.join(systemRoot, 'System32', 'reg.exe');
  const query = (key: string) => new Promise<string | null>(resolve => {
    try {
      exec(reg, ['query', key, '/v', 'Path'], {
        encoding: 'utf8', shell: false, windowsHide: true, timeout: REG_TIMEOUT_MS, maxBuffer: 64 * 1024, signal,
      }, (error, stdout) => resolve(error ? null : parseRegPath(stdout)));
    } catch { resolve(null); }
  });
  const values = await Promise.all(REG_KEYS.map(query));
  return values.filter((value): value is string => value !== null && value !== '');
}

/**
 * Installers update the registry PATH, not the PATH this process started with. Returns a copy of `env`
 * whose PATH is the process PATH followed by the registry entries: %VARS% expanded from `env`,
 * absolute entries only, duplicates (case-insensitive on Windows) removed. Returns `env` itself when nothing changes.
 */
export async function refreshSearchEnv(env: NodeJS.ProcessEnv, read: RegistryPathReader, signal?: AbortSignal,
  platform: NodeJS.Platform = process.platform): Promise<NodeJS.ProcessEnv> {
  let values: string[];
  try { values = await read(signal); } catch { return env; }
  const win = platform === 'win32';
  const delimiter = win ? ';' : ':';
  const isAbs = (dir: string) => win ? WIN_ABSOLUTE.test(dir) : path.posix.isAbsolute(dir);
  const keyOf = (dir: string) => win ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir;
  const current = binarySearchPath(env, platform).filter(Boolean);
  const seen = new Set<string>();
  for (const value of current) {
    for (const raw of value.split(delimiter)) {
      const dir = raw.trim().replace(/^"(.*)"$/, '$1');
      if (dir) seen.add(keyOf(dir));
    }
  }
  const added: string[] = [];
  for (const value of values) {
    for (const raw of value.split(delimiter)) {
      const expanded = win ? expandWindowsVars(raw.trim(), env) : raw.trim();
      const dir = expanded?.replace(/^"(.*)"$/, '$1');
      if (!dir || dir.includes('\0') || !isAbs(dir) || seen.has(keyOf(dir))) continue;
      seen.add(keyOf(dir));
      added.push(dir);
    }
  }
  if (added.length === 0) return env;
  const next: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(env)) {
    if (win ? key.toUpperCase() !== 'PATH' : key !== 'PATH') next[key] = val;
  }
  next.PATH = [...current, ...added].join(delimiter);
  return next;
}
