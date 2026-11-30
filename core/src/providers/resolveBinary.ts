import { accessSync, constants, statSync } from 'node:fs'
import path from 'node:path'

function isFile(p: string, needExec: boolean): boolean {
  try {
    if (!statSync(p).isFile()) return false
    if (needExec) accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Windows: drive-absolute (`C:\…`) or UNC (`\\server\share…`). Rejects drive-relative `C:x` and rooted `\x`. */
const WIN_ABSOLUTE = /^(?:[a-zA-Z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/

/**
 * Finds the Claude CLI binary.
 * - A non-blank `settingPath` must be an absolute path to an existing file, else null. On Windows it must be
 *   drive-absolute or UNC and end in `.exe` (case-insensitive; a trailing dot or space is rejected, since
 *   Windows would strip it and could resolve a `.cmd`). It is used as given (not trimmed).
 * - Otherwise the first `claude.exe` (Windows) / `claude` (elsewhere) in an absolute PATH entry. Every
 *   PATH-like key is searched on Windows (`Path`, `PATH`, …, in key order). Relative, drive-relative and
 *   rooted-without-drive entries are skipped (no cwd hijack). `.cmd` shims are not supported in phase 2.
 */
export function resolveClaudeBinary(
  settingPath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const win = platform === 'win32'
  const p = win ? path.win32 : path.posix
  const isAbs = (x: string): boolean => (win ? WIN_ABSOLUTE.test(x) : p.isAbsolute(x))
  if (settingPath.trim() !== '') {
    const setting = settingPath
    if (setting.includes('\0') || !isAbs(setting)) return null
    if (win && !/\.exe$/i.test(setting)) return null
    return isFile(setting, !win) ? setting : null
  }
  const keys = Object.keys(env).filter((k) => (win ? k.toUpperCase() === 'PATH' : k === 'PATH'))
  const name = win ? 'claude.exe' : 'claude'
  for (const key of keys) {
    const value = env[key]
    if (!value) continue
    for (const raw of value.split(win ? ';' : ':')) {
      const dir = raw.trim().replace(/^"(.*)"$/, '$1')
      if (!dir || dir.includes('\0') || !isAbs(dir)) continue
      const candidate = p.join(dir, name)
      if (isFile(candidate, !win)) return candidate
    }
  }
  return null
}
