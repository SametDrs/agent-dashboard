import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultDataDir, paths } from '../paths';

const startMarker = '# >>> agent-dashboard (otomatik eklendi, dashboard kapanınca silinir)';
const endMarker = '# <<< agent-dashboard';
// Deliberately loose: anything that looks like one of our markers counts, so an
// edited marker makes the file "bridged but malformed" (fail closed) rather than clean.
const markerLine = /^[^\S\r\n]*#[^\S\r\n]*(?:>>>|<<<)[^\S\r\n]*agent-dashboard[^\r\n]*/gim;
const rawLine = /^[\uFEFF \t]*\$raw[ \t]*=[ \t]*\[Console\]::In\.ReadToEnd\(\)[ \t]*(?:#[^\r\n]*)?(?=\r?$)/im;
// Names produced by `[Guid]::NewGuid().ToString() + '.tmp'` in the bridge block.
const bridgeTemp = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i;
const staleTempMs = 60_000;

/**
 * The bridge writes `<guid>.tmp` files into outDir before publishing `<session_id>.json`;
 * an interrupted PowerShell can leave the temp behind. Readers must only read names
 * accepted here.
 */
export function isStatuslineSnapshot(name: string): boolean {
  return name.toLowerCase().endsWith('.json');
}

function bridgeBlock(outDir: string, eol: string): string {
  // PowerShell treats smart single quotes as quote delimiters too.
  const quotedDir = outDir.replace(/['\u2018-\u201b]/g, '$&$&');
  return `${startMarker}
try { & {
  $ErrorActionPreference = 'Stop'
  $id = ($raw | ConvertFrom-Json).session_id
  if ($id -isnot [string] -or [string]::IsNullOrWhiteSpace($id) -or $id.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0) { return }
  if ($id -match '^(CON|NUL|AUX|PRN|COM[1-9¹²³]|LPT[1-9¹²³])(\\.|$)') { return }
  $dir = '${quotedDir}'
  [void][IO.Directory]::CreateDirectory($dir)
  $dest = [IO.Path]::Combine($dir, $id + '.json')
  $temp = [IO.Path]::Combine($dir, [Guid]::NewGuid().ToString() + '.tmp')
  $mutex = [Threading.Mutex]::new($false, 'agent-dashboard-statusline-' + $id)
  try {
    [IO.File]::WriteAllText($temp, $raw)
    try { if (!$mutex.WaitOne(20)) { return } } catch [Threading.AbandonedMutexException] {}
    try {
      if ([IO.File]::Exists($dest)) {
        # Windows PowerShell Move-Item -Force can unlink an existing destination first.
        [IO.File]::Replace($temp, $dest, [NullString]::Value)
      } else {
        Move-Item -LiteralPath $temp -Destination $dest -Force
      }
    } finally { $mutex.ReleaseMutex() }
  } finally { $mutex.Dispose(); [IO.File]::Delete($temp) }
} } catch {}
${endMarker}`.replace(/\n/g, eol);
}

function withoutBlock(text: string): string | null {
  const markers = [...text.matchAll(markerLine)];
  if (!markers.length) return null;
  const [start, end] = markers;
  if (markers.length !== 2 || start[0].trim() !== startMarker || end[0].trim() !== endMarker) {
    throw new Error(
      `Malformed or unpaired statusline bridge markers (${markers.length} "# >>>/<<< agent-dashboard" lines); ` +
      'nothing was written. Fix or remove the agent-dashboard block in statusline.ps1 by hand.',
    );
  }
  // Installation prefixes the block with its own newline. The terminator after
  // the end marker belongs to the original assignment and may even be absent.
  const before = text.slice(0, start.index).replace(/\r?\n$/, '');
  const after = text.slice(end.index + end[0].length);
  return before + (start.index === 0 ? after.replace(/^\r?\n/, '') : after);
}

function decode(bytes: Buffer): string {
  // Fail before writing if an editor has changed the encoding. Keep the BOM as text.
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

// A running PowerShell tick or an antivirus scan can briefly hold statusline.ps1.
const retryableCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
const retryDelaysMs = [25, 50, 100, 200, 400, 600, 800, 800]; // ~3 s in total

async function withRetry<T>(op: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (error) {
      if (attempt >= retryDelaysMs.length || !retryableCodes.has(errorCode(error) ?? '')) throw error;
      await delay(retryDelaysMs[attempt]);
    }
  }
}

async function readOptional(file: string): Promise<Buffer | null> {
  try {
    return await withRetry(() => fs.readFile(file));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

async function atomicWrite(file: string, bytes: Buffer, mode: number, expected?: Buffer): Promise<void> {
  const temp = path.join(path.dirname(file), '.' + randomUUID() + '.tmp');
  const handle = await fs.open(temp, 'wx', mode);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await withRetry(async () => {
      // Re-checked on every attempt: the file may change while we wait for a lock to clear.
      if (expected && !(await fs.readFile(file)).equals(expected)) {
        throw new Error('Statusline changed during bridge update. Retry with the current file.');
      }
      await fs.rename(temp, file);
    });
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

/** Rename-based publication would turn a link into a detached regular file. */
async function plainFileMode(ps1: string): Promise<number> {
  const stat = await fs.lstat(ps1);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to modify ${ps1}: it is a symbolic link. Point the statusline at the real file.`);
  }
  if (!stat.isFile()) throw new Error(`Refusing to modify ${ps1}: not a regular file`);
  if (stat.nlink > 1) throw new Error(`Refusing to modify ${ps1}: it has ${stat.nlink} hard links`);
  return stat.mode;
}

async function removeStaleTemps(outDir: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(outDir);
  } catch {
    return;
  }
  const now = Date.now();
  await Promise.all(names.filter(name => bridgeTemp.test(name)).map(async (name) => {
    const file = path.join(outDir, name);
    try {
      const stat = await fs.lstat(file);
      if (stat.isFile() && now - stat.mtimeMs > staleTempMs) await fs.rm(file);
    } catch {
      // Best effort: a temp in use or already gone is not our problem.
    }
  }));
}

// ---- Ownership lock (`<backup>.lock`): only the instance holding it may uninstall. ----

interface Owner { pid: number; startedAt: number }
const self: Owner = { pid: process.pid, startedAt: Math.round(performance.timeOrigin) };
const processStartedAt = Date.now() - process.uptime() * 1000;
const youngLockMs = 5_000;
const maxClaimGenerations = 8;

/** `id` names the file itself (device, inode/file ID, birth and modification time), not just its path. */
type LockFile = { bytes: Buffer; id: string };
type LockState = { kind: 'none' } | ({ kind: 'self' | 'live' | 'stale' } & LockFile);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

async function lockState(lock: string): Promise<LockState> {
  let bytes: Buffer, mtimeMs: number, id: string;
  try {
    const handle = await withRetry(() => fs.open(lock, 'r'));
    try {
      bytes = await handle.readFile();
      const stat = await handle.stat({ bigint: true });
      mtimeMs = Number(stat.mtimeMs);
      id = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.mtimeNs}`;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'none' };
    throw error;
  }
  let owner: Partial<Owner> | null = null;
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (parsed && typeof parsed === 'object') owner = parsed as Partial<Owner>;
  } catch {
    // Unparseable: possibly still being written by its creator.
  }
  const pid = owner?.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    return { kind: Date.now() - mtimeMs > youngLockMs ? 'stale' : 'live', bytes, id };
  }
  if (pid === self.pid) {
    if (owner?.startedAt === self.startedAt) return { kind: 'self', bytes, id };
    // Same pid but started before this process: a dead previous incarnation. Otherwise
    // it is another isolate (worker) of this very process and still counts as live.
    const startedAt = owner?.startedAt;
    return { kind: typeof startedAt === 'number' && startedAt < processStartedAt - 1000 ? 'stale' : 'live', bytes, id };
  }
  return { kind: alive(pid) ? 'live' : 'stale', bytes, id };
}

const sameFile = (state: LockState, file: LockFile) =>
  state.kind !== 'none' && state.id === file.id && state.bytes.equals(file.bytes);

/**
 * Deletes the stale lock `stale` unless it was already replaced. A check followed by a
 * delete by name is not enough: two contenders can both judge the same file stale, and
 * the slower one would then delete the fresh lock the faster one created meanwhile.
 *
 * So the deletion happens under a claim file named after that exact stale file and
 * created exclusively (`wx`): only one live contender can hold it. While it is held,
 * `lock` cannot stop being the stale file (nobody else may delete it, and `wx` creation
 * needs the name to be free), so a re-check under the claim stays true until the delete.
 * Once `lock` is no longer that file it can never become it again, which makes any claim
 * on it moot. A claim whose holder died mid-takeover is skipped by moving on to the next
 * generation, never deleted, so two contenders cannot race on deleting it either.
 */
async function removeStaleLock(lock: string, stale: LockFile): Promise<void> {
  const key = createHash('sha256').update(stale.id).update('\0').update(stale.bytes).digest('hex').slice(0, 32);
  const deadClaims: string[] = [];
  for (let generation = 0; generation < maxClaimGenerations; generation++) {
    const claim = `${lock}.${key}.${generation}.claim`;
    try {
      await withRetry(() => fs.writeFile(claim, JSON.stringify(self), { flag: 'wx', mode: 0o600 }));
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
      // Live (or still being written): another contender is deleting this very lock.
      if ((await lockState(claim)).kind !== 'stale') return;
      deadClaims.push(claim);
      continue;
    }
    let settled = false;
    try {
      if (sameFile(await lockState(lock), stale)) await withRetry(() => fs.rm(lock, { force: true }));
      settled = true;
    } finally {
      // Ours goes in any case; dead ones only once `lock` is provably no longer the stale file.
      for (const file of settled ? [claim, ...deadClaims] : [claim]) {
        await withRetry(() => fs.rm(file, { force: true })).catch(() => {});
      }
    }
    return;
  }
}

/** 'acquired' = created by this call, 'held' = already ours, 'busy' = live foreign owner. */
async function acquireLock(lock: string): Promise<'acquired' | 'held' | 'busy'> {
  const maxAttempts = 3;
  for (let attempt = 0; ; attempt++) {
    try {
      await withRetry(() => fs.writeFile(lock, JSON.stringify(self), { flag: 'wx', mode: 0o600 }));
      return 'acquired';
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
    const state = await lockState(lock);
    if (state.kind === 'self') return 'held';
    if (state.kind === 'live') return 'busy';
    // The last stale removal is always followed by one more create attempt, so a
    // successful takeover on the final attempt is never reported as 'busy'.
    if (attempt >= maxAttempts) return 'busy';
    if (state.kind === 'stale') await removeStaleLock(lock, state);
  }
}

/** Only our own lock is removed here; nobody else deletes a live lock, so it cannot change underneath. */
async function releaseLock(lock: string): Promise<void> {
  const state = await lockState(lock);
  if (state.kind === 'self') await withRetry(() => fs.rm(lock, { force: true }));
}

export interface BridgeInstall {
  /** This call inserted the block. */
  installed: boolean;
  /** This process holds the ownership lock and must call uninstallBridge on exit. */
  owner: boolean;
}

/**
 * Task 10 contract: call installBridge only after the HTTP port bind has succeeded,
 * and call uninstallBridge at shutdown only if the result had `owner: true`.
 * An instance that finds a live foreign lock gets `{ installed: false, owner: false }`
 * and writes nothing; a stale lock (owner pid gone) is taken over together with any
 * block its owner left behind.
 */
export async function installBridge(...files: [] | [ps1: string, outDir: string, backup: string]): Promise<BridgeInstall> {
  if (files.length === 0) {
    const { statuslinePs1, claudeStatuslineDir } = paths();
    return installBridge(statuslinePs1, claudeStatuslineDir, path.join(defaultDataDir(), 'statusline.ps1.bak'));
  }
  const [ps1, outDir, backup] = files;
  const lock = backup + '.lock';
  await fs.mkdir(path.dirname(backup), { recursive: true });
  const acquired = await acquireLock(lock);
  if (acquired === 'busy') return { installed: false, owner: false };
  try {
    const installed = await insertBlock(ps1, outDir, backup);
    await removeStaleTemps(outDir);
    return { installed, owner: true };
  } catch (error) {
    if (acquired === 'acquired') await releaseLock(lock).catch(() => {});
    throw error;
  }
}

async function insertBlock(ps1: string, outDir: string, backup: string): Promise<boolean> {
  const mode = await plainFileMode(ps1);
  const original = await withRetry(() => fs.readFile(ps1));
  const text = decode(original);
  // Already bridged (restart, or takeover after a crash) is a no-op even if the
  // $raw line was edited since; malformed markers throw before anything is written.
  if (withoutBlock(text) !== null) return false;
  const raw = rawLine.exec(text);
  if (!raw) throw new Error('Cannot install statusline bridge: missing $raw = [Console]::In.ReadToEnd() line');
  const offset = raw.index + raw[0].length;
  const after = text.slice(offset);
  const eol = /^\r?\n/.exec(after)?.[0] ?? /\r?\n/.exec(text)?.[0] ?? '\n';
  const installed = text.slice(0, offset) + eol + bridgeBlock(outDir, eol) + after;
  await atomicWrite(backup, original, 0o600);
  await atomicWrite(ps1, Buffer.from(installed), mode, original);
  return true;
}

export type UninstallResult = 'restored' | 'removed-block' | 'absent' | 'not-owner';

/** Returns 'not-owner' without touching anything while another live instance owns the bridge. */
export async function uninstallBridge(ps1: string, backup: string): Promise<UninstallResult> {
  const lock = backup + '.lock';
  await fs.mkdir(path.dirname(lock), { recursive: true });
  // Hold the lock while removing, or a dashboard starting meanwhile could claim the block we delete.
  const acquired = await acquireLock(lock);
  if (acquired === 'busy') return 'not-owner';
  let result: UninstallResult;
  try {
    result = await removeBlock(ps1, backup);
  } catch (error) {
    if (acquired === 'acquired') await releaseLock(lock).catch(() => {});
    throw error;
  }
  // The file is already clean; a lock left behind becomes stale once this process exits.
  await releaseLock(lock).catch(() => {});
  return result;
}

async function removeBlock(ps1: string, backup: string): Promise<'restored' | 'removed-block' | 'absent'> {
  const current = await readOptional(ps1);
  if (!current) return 'absent';
  const text = withoutBlock(decode(current));
  if (text === null) return 'absent';
  const mode = await plainFileMode(ps1);
  const clean = Buffer.from(text);
  const saved = await readOptional(backup);
  const restored = saved?.equals(clean) ? saved : null;
  await atomicWrite(ps1, restored ?? clean, mode, current);
  return restored ? 'restored' : 'removed-block';
}

/** `npm run unbridge`: never throws; returns the exit code and an English message. */
export async function runUnbridge(ps1: string, backup: string): Promise<{ code: 0 | 1; message: string }> {
  try {
    switch (await uninstallBridge(ps1, backup)) {
      case 'restored': return { code: 0, message: `The statusline bridge was removed; ${ps1} was restored byte for byte from the backup.` };
      case 'removed-block': return { code: 0, message: `The statusline bridge was removed; only the marked block was deleted from ${ps1}.` };
      case 'absent': return { code: 0, message: `The statusline bridge is not installed; ${ps1} was not changed.` };
      case 'not-owner': return {
        code: 1,
        message: `The bridge belongs to a dashboard process that is still running; ${ps1} was not changed. ` +
          `Close the dashboard first. If it is not running, delete ${backup}.lock and try again.`,
      };
    }
  } catch (error) {
    return {
      code: 1,
      message: `The statusline bridge could not be removed: ${error instanceof Error ? error.message : String(error)}\n` +
        `${ps1} may be in use by another process (PowerShell, antivirus). ` +
        'Wait a few seconds and run "npm run unbridge" again.',
    };
  }
}
