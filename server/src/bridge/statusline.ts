import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { paths } from '../paths';

const startMarker = '# >>> agent-dashboard (otomatik eklendi, dashboard kapanınca silinir)';
const endMarker = '# <<< agent-dashboard';
const rawLine = /^[\uFEFF \t]*\$raw[ \t]*=[ \t]*\[Console\]::In\.ReadToEnd\(\)[ \t]*(?:#[^\r\n]*)?(?=\r?$)/im;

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
    try { if (!$mutex.WaitOne(250)) { return } } catch [Threading.AbandonedMutexException] {}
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
  const markers = [...text.matchAll(/^# (?:>>>|<<<) agent-dashboard[^\r\n]*/gm)]
    .filter(m => m[0] === startMarker || m[0] === endMarker);
  if (!markers.length) return null;
  const [start, end] = markers;
  if (markers.length !== 2 || start[0] !== startMarker || end[0] !== endMarker) {
    throw new Error('Incomplete or ambiguous statusline bridge markers');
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

async function readOptional(file: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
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
    if (expected && !(await fs.readFile(file)).equals(expected)) {
      throw new Error('Statusline changed during bridge update. Retry with the current file.');
    }
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

export async function installBridge(...files: [] | [ps1: string, outDir: string, backup: string]): Promise<void> {
  if (files.length === 0) {
    const { statuslinePs1, claudeStatuslineDir, dataDir } = paths();
    return installBridge(statuslinePs1, claudeStatuslineDir, path.join(dataDir, 'statusline.ps1.bak'));
  }
  const [ps1, outDir, backup] = files;
  const original = await fs.readFile(ps1);
  const text = decode(original);
  const raw = rawLine.exec(text);
  if (!raw) throw new Error('Cannot install statusline bridge: missing $raw = [Console]::In.ReadToEnd() line');
  if (withoutBlock(text) !== null) return;
  const offset = raw.index + raw[0].length;
  const after = text.slice(offset);
  const eol = /^\r?\n/.exec(after)?.[0] ?? /\r?\n/.exec(text)?.[0] ?? '\n';
  const installed = text.slice(0, offset) + eol + bridgeBlock(outDir, eol) + after;
  const { mode } = await fs.stat(ps1);
  await fs.mkdir(path.dirname(backup), { recursive: true });
  await atomicWrite(backup, original, 0o600);
  await atomicWrite(ps1, Buffer.from(installed), mode, original);
}

export async function uninstallBridge(ps1: string, backup: string): Promise<'restored' | 'removed-block' | 'absent'> {
  const current = await readOptional(ps1);
  if (!current) return 'absent';
  const text = withoutBlock(decode(current));
  if (text === null) return 'absent';
  const clean = Buffer.from(text);
  const saved = await readOptional(backup);
  const restored = saved?.equals(clean) ? saved : null;
  await atomicWrite(ps1, restored ?? clean, (await fs.stat(ps1)).mode, current);
  return restored ? 'restored' : 'removed-block';
}
