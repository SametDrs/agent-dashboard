import { accessSync, constants, readdirSync, statSync, type Dirent } from 'node:fs'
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

/** Look for a vendor binary inside a Codex package next to the npm shim. */
function findVendorExe(dir: string, depth = 0): string | null {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (depth === 0 && !entry.name.toLowerCase().startsWith('codex')) continue
    const full = path.win32.join(dir, entry.name)
    // The executable itself may be eight components below the @openai scope.
    if (entry.isDirectory() && depth + 1 < 8) {
      const hit = findVendorExe(full, depth + 1)
      if (hit) return hit
    } else if (entry.isFile() && entry.name.toLowerCase() === 'codex.exe' && /\\vendor\\[^\\]+\\bin$/i.test(dir)) {
      return full
    }
  }
  return null
}

/** A non-blank setting is authoritative. PATH entries and settings must be absolute;
 * Windows requires a native .exe, POSIX requires an executable file. */
function resolveBinary(
  provider: 'claude' | 'codex' | 'agy',
  settingPath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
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
  const name = win ? provider + '.exe' : provider
  const codexDirs: string[] = []
  for (const key of keys) {
    const value = env[key]
    if (!value) continue
    for (const raw of value.split(win ? ';' : ':')) {
      const dir = raw.trim().replace(/^"(.*)"$/, '$1')
      if (!dir || dir.includes('\0') || !isAbs(dir)) continue
      const candidate = p.join(dir, name)
      if (isFile(candidate, !win)) return candidate
      if (win && provider === 'codex') codexDirs.push(dir)
    }
  }
  for (const dir of codexDirs) {
    if (!isFile(p.join(dir, 'codex.cmd'), false)) continue
    const hit = findVendorExe(p.join(dir, 'node_modules', '@openai'))
    if (hit) return hit
  }
  return null
}

export function resolveClaudeBinary(settingPath: string, env: NodeJS.ProcessEnv, platform = process.platform): string | null {
  return resolveBinary('claude', settingPath, env, platform)
}

export function resolveCodexBinary(settingPath: string, env: NodeJS.ProcessEnv, platform = process.platform): string | null {
  return resolveBinary('codex', settingPath, env, platform)
}

export function resolveAgyBinary(settingPath: string, env: NodeJS.ProcessEnv, platform = process.platform): string | null {
  return resolveBinary('agy', settingPath, env, platform)
}
