import { spawn } from 'node:child_process';
import { win32 } from 'node:path';
import type { ConvLine, ExternalLiveness, FileDiff, Provider } from '../../../shared/types';

export const EXTERNAL_FRESH_MS = 120_000;
export const PROCESS_CHECK_TIMEOUT_MS = 2_000;
const WINDOWS_PROCESS_CHECK_TIMEOUT_MS = 8_000;
export const SESSION_IDLE_MS = 10 * 60_000;

export interface ExternalSessionMetadata {
  targetId: string; provider: Provider; nativeId: string; cwd: string | null;
  title: string; firstUserText: string | null; mtime: number;
  liveness: ExternalLiveness;
}

export interface ExternalSessionSnapshot extends ExternalSessionMetadata {
  agentRunId?: string;
  activityUnknown?: true;
  lines: readonly ConvLine[]; diffs: readonly FileDiff[];
}

type LivenessEvidence = Pick<ExternalSessionMetadata, 'liveness' | 'mtime'>;

export function resumeLivenessError(initial: LivenessEvidence | null, current: LivenessEvidence | null,
  foreign: boolean | null, confirmed: boolean): 'busy' | 'confirm-required' | null {
  if (foreign === true || initial?.liveness === 'live' || current?.liveness === 'live' ||
      (initial && current && current.mtime > initial.mtime) ||
      (initial?.liveness === 'stopped' && current?.liveness === 'uncertain')) return 'busy';
  if (!confirmed && (foreign !== false || initial?.liveness === 'uncertain' || current?.liveness === 'uncertain' ||
      (initial && !current))) return 'confirm-required';
  return null;
}

export function classifyExternalLiveness(input: {
  provider: Provider; now: number; mtime?: number; livePid?: boolean;
  finished?: 'done' | 'err' | null; openToolCall?: boolean; foreignProcess?: boolean;
}): ExternalLiveness {
  const { provider, now, mtime, livePid, openToolCall, foreignProcess } = input;
  const age = mtime === undefined ? null : now - mtime;
  if (foreignProcess || (provider === 'claude' && livePid)) return 'live';
  if (provider === 'claude') return age !== null && age >= EXTERNAL_FRESH_MS ? 'stopped' : 'uncertain';
  return age !== null && (age < EXTERNAL_FRESH_MS || (openToolCall && age < SESSION_IDLE_MS)) ? 'live' : 'uncertain';
}

export function isLivePid(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

type ProcessEntry = { pid: number; parentPid?: number; name?: string; cmd: string | null };
const MAX_PROCESS_OUTPUT = 4 * 1024 * 1024;
const PROVIDER_PROCESS_NAME = /^(?:claude|node|codex|agy)(?:\.(?:exe|cmd))?$/i;
const WINDOWS_LIST = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
  'Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress';

function processOutput(file: string, args: string[], signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise(resolve => {
    const child = spawn(file, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (output: string | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', stop);
      chunks.length = 0;
      resolve(output);
    };
    const stop = () => {
      if (settled) return;
      finish(null);
      try { child.kill('SIGKILL'); } catch { /* The listing has already settled. */ }
    };
    child.on('error', () => finish(null));
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_PROCESS_OUTPUT) stop();
      else chunks.push(chunk);
    });
    child.once('close', (code: number | null) => {
      if (settled) return;
      if (code !== 0) { finish(null); return; }
      const bytes = Buffer.concat(chunks);
      const utf16 = (bytes[0] === 0xff && bytes[1] === 0xfe) || bytes[1] === 0;
      finish(bytes.toString(utf16 ? 'utf16le' : 'utf8').replace(/^\ufeff/, ''));
    });
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
  });
}

async function listLocalProcesses(signal: AbortSignal): Promise<ProcessEntry[] | null> {
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot;
    if (!root || !win32.isAbsolute(root)) return null;
    const powershell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const output = await processOutput(powershell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LIST], signal);
    if (!output) return null;
    const parsed: unknown = JSON.parse(output);
    const rows: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
    const entries: ProcessEntry[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object' || !('ProcessId' in row) || !('ParentProcessId' in row) ||
          !('Name' in row) || typeof row.Name !== 'string' || !('CommandLine' in row) ||
          typeof row.ProcessId !== 'number' || !Number.isSafeInteger(row.ProcessId) ||
          typeof row.ParentProcessId !== 'number' || !Number.isSafeInteger(row.ParentProcessId) ||
          (row.CommandLine !== null && typeof row.CommandLine !== 'string')) return null;
      entries.push({ pid: row.ProcessId, parentPid: row.ParentProcessId, name: row.Name, cmd: row.CommandLine });
    }
    return entries.length ? entries : null;
  }

  const output = await processOutput('ps', ['-ww', '-eo', 'pid=,ppid=,args='], signal);
  if (!output?.trim()) return null;
  const entries: ProcessEntry[] = [];
  for (const line of output.trimEnd().split('\n')) {
    if (!line.trim()) continue;
    const match = /^\s*(\d+)\s+(\d+)(?:[ \t]+(.*))?$/u.exec(line);
    if (!match) return null;
    const cmd = match[3]?.trim() || null;
    // ps can report only the process name in brackets or parentheses when arguments are unavailable.
    const nameOnly = cmd?.match(/^(?:\[([^\]]+)\]|\(([^)]+)\))$/u);
    entries.push({ pid: Number(match[1]), parentPid: Number(match[2]), name: nameOnly?.[1] ?? nameOnly?.[2], cmd: nameOnly ? null : cmd });
  }
  return entries;
}

function localProcessTree(rows: ProcessEntry[], excluded?: ReadonlySet<number>): Set<number> {
  const children = new Map<number, number[]>();
  for (const { pid, parentPid } of rows) {
    if (parentPid === undefined) continue;
    const group = children.get(parentPid);
    if (group) group.push(pid);
    else children.set(parentPid, [pid]);
  }
  const roots = [process.pid, ...(excluded ?? [])];
  const owned = new Set(roots);
  for (const pid of roots) {
    for (const child of children.get(pid) ?? []) {
      if (owned.has(child)) continue;
      owned.add(child);
      roots.push(child);
    }
  }
  return owned;
}

export async function hasForeignSessionProcess(
  nativeId: string,
  { excludePids, timeoutMs, listProcesses, signal }: {
    excludePids?: ReadonlySet<number>; timeoutMs?: number;
    listProcesses?: (signal: AbortSignal) => Promise<ProcessEntry[] | null>; signal?: AbortSignal;
  } = {},
): Promise<boolean | null> {
  const limit = process.platform === 'win32' ? WINDOWS_PROCESS_CHECK_TIMEOUT_MS : PROCESS_CHECK_TIMEOUT_MS;
  const timeout = Math.min(timeoutMs ?? limit, limit);
  if (nativeId.length < 8 || !Number.isFinite(timeout) || timeout <= 0 || signal?.aborted) return null;
  const abort = new AbortController();
  const active = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  const timer = setTimeout(() => abort.abort(), timeout);
  let cancelListing!: () => void;
  const cancelled = new Promise<null>(resolve => {
    cancelListing = () => resolve(null);
    active.addEventListener('abort', cancelListing, { once: true });
  });
  try {
    const rows = await Promise.race([(listProcesses ?? listLocalProcesses)(active), cancelled]);
    if (!rows?.length || active.aborted) return null;
    const managed = localProcessTree(rows, excludePids);
    const escapedId = nativeId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp('(?:^|[^\\w-])' + escapedId + '(?=$|[^\\w-])', 'u');
    let unreadable = false;
    for (const { pid, name, cmd } of rows) {
      if (managed.has(pid)) continue;
      if (cmd && match.test(cmd)) return true;
      if (!cmd?.trim() && name && PROVIDER_PROCESS_NAME.test(name)) unreadable = true;
    }
    return unreadable ? null : false;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    active.removeEventListener('abort', cancelListing);
  }
}
