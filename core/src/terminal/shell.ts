import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { binarySearchPath } from '../providers/resolveBinary';

export interface ShellLaunch { file: string; args: string[] }

/** Windows: drive-absolute (`C:\…`) or UNC (`\\server\share…`). Rejects drive-relative `C:x` and rooted `\x`. */
const WIN_ABSOLUTE = /^(?:[a-zA-Z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;
const NUL = String.fromCharCode(0);
export const MAX_SHELL_PATH = 1024;

function defaultIsFile(platform: NodeJS.Platform) {
  return (p: string): boolean => {
    try {
      if (!statSync(p).isFile()) return false;
      if (platform !== 'win32') accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
}

function isAbsolute(p: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? WIN_ABSOLUTE.test(p) : path.posix.isAbsolute(p);
}

/** An absolute path to an existing file without NUL; on Windows a native `.exe` (never `.cmd` / `.bat`). */
function usableExe(p: string, platform: NodeJS.Platform, isFile: (p: string) => boolean): boolean {
  return p.length > 0 && p.length <= MAX_SHELL_PATH && !p.includes(NUL) && isAbsolute(p, platform)
    && (platform !== 'win32' || /\.exe$/i.test(p)) && isFile(p);
}

/** The `terminalShell` setting rule: '' (auto) or an absolute path to an existing executable (`.exe` on Windows). */
export function isValidShellSetting(value: unknown, platform: NodeJS.Platform = process.platform,
  isFile: (p: string) => boolean = defaultIsFile(platform)): value is string {
  return typeof value === 'string' && (value === '' || usableExe(value, platform, isFile));
}

/** Windows env names are case-insensitive; a plain object passed in may use any case. */
function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[name];
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) if (key.toUpperCase() === upper && typeof env[key] === 'string') return env[key];
  return undefined;
}

const NO_LOGO = /^(?:pwsh|powershell)\.exe$/i;

/**
 * The shell for a terminal. A set `setting` is authoritative (invalid = null, never auto). Auto on Windows:
 * `pwsh.exe` from absolute PATH entries, then Windows PowerShell under SystemRoot/windir, then an absolute
 * `ComSpec` `.exe`. POSIX: an absolute existing `SHELL`, else `/bin/sh`. Never a hard-coded user folder.
 */
export function resolveShell(setting: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform,
  isFile: (p: string) => boolean = defaultIsFile(platform)): ShellLaunch | null {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  if (setting !== '') {
    if (!usableExe(setting, platform, isFile)) return null;
    return { file: setting, args: win && NO_LOGO.test(p.basename(setting)) ? ['-NoLogo'] : [] };
  }
  if (!win) {
    const shell = envValue(env, 'SHELL', platform);
    if (shell && usableExe(shell, platform, isFile)) return { file: shell, args: [] };
    return isFile('/bin/sh') ? { file: '/bin/sh', args: [] } : null;
  }
  for (const value of binarySearchPath(env, 'win32')) {
    for (const raw of value.split(';')) {
      const dir = raw.trim().replace(/^"(.*)"$/, '$1');
      if (!dir || dir.includes(NUL) || !isAbsolute(dir, platform)) continue;
      const candidate = p.join(dir, 'pwsh.exe');
      if (isFile(candidate)) return { file: candidate, args: ['-NoLogo'] };
    }
  }
  for (const name of ['SystemRoot', 'windir']) {
    const root = envValue(env, name, platform);
    if (!root || root.includes(NUL) || !isAbsolute(root, platform)) continue;
    const candidate = p.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (isFile(candidate)) return { file: candidate, args: ['-NoLogo'] };
  }
  const comspec = envValue(env, 'ComSpec', platform);
  if (comspec && usableExe(comspec, platform, isFile)) return { file: comspec, args: [] };
  return null;
}

/** Variables a terminal never inherits from the core process (compared case-insensitively). */
const DROPPED_EXACT = new Set(['NODE_OPTIONS', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_THREAD_ID', 'TERM', 'COLORTERM']);
const DROPPED_PREFIXES = ['ELECTRON_', 'CODEX_SANDBOX', 'AD_', 'AGENT_DASHBOARD_'];

/** The terminal env: the core env without app secrets, Electron/Node flags and agent markers, plus TERM/COLORTERM. */
export function scrubTerminalEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || key.includes(NUL) || value.includes(NUL)) continue;
    const upper = key.toUpperCase();
    if (DROPPED_EXACT.has(upper) || DROPPED_PREFIXES.some(prefix => upper.startsWith(prefix))) continue;
    out[key] = value;
  }
  out['TERM'] = 'xterm-256color';
  out['COLORTERM'] = 'truecolor';
  return out;
}
