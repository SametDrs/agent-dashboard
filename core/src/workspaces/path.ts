import { statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

export interface NormalizedWorkspacePath { path: string; key: string }

/** Transcript metadata may name a UNC share or a Windows device. Do not use those as working directories. */
export function localTranscriptCwd(cwd: string | null | undefined): string | null {
  return cwd && !/^[\\/](?:[\\/]|\?\?[\\/])/u.test(cwd) ? cwd : null;
}

export function normalizeWorkspacePath(input: string, platform = process.platform): NormalizedWorkspacePath | null {
  const windows = platform === 'win32';
  const paths = windows ? win32 : posix;
  if (input.includes('\0') || !paths.isAbsolute(input)) return null;

  const normalized = paths.normalize(input);
  const { root } = paths.parse(normalized);
  // A Windows path rooted on the current drive does not identify a folder on its own.
  if (windows && root === win32.sep) return null;

  const path = normalized !== root && normalized.endsWith(paths.sep) ? normalized.slice(0, -1) : normalized;
  return { path, key: windows ? path.toLowerCase() : path };
}

export function existingWorkspacePath(input: string): NormalizedWorkspacePath | null {
  const folder = normalizeWorkspacePath(input);
  if (!folder) return null;
  try {
    return statSync(folder.path).isDirectory() ? folder : null;
  } catch {
    return null;
  }
}
