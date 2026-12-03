import { accessSync, constants, readdirSync, realpathSync, statSync, type Dirent } from 'node:fs'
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

const ARCH_TRIPLE_PREFIX: Partial<Record<NodeJS.Architecture, string>> = {
  x64: 'x86_64',
  arm64: 'aarch64',
}

/** Look for a vendor binary inside Codex packages next to npm shims on Windows. */
function findVendorExe(dirs: string[], arch: NodeJS.Architecture): string | null {
  const preferred = ARCH_TRIPLE_PREFIX[arch]
  if (!preferred) return null
  const emulated = arch === 'arm64' ? ARCH_TRIPLE_PREFIX.x64 : undefined
  // Real path (case-folded: NTFS is case-insensitive) -> shallowest depth it was read at.
  // A directory first reached deep may be cut off by the depth cap, so a shallower
  // visit must read it again; an equal or deeper visit cannot find anything new.
  const visited = new Map<string, number>()
  let fallback: string | null = null

  function walk(cur: string, depth: number): string | null {
    let entries: Dirent[]
    try {
      const real = realpathSync(cur).toLowerCase()
      const seenAt = visited.get(real)
      if (seenAt !== undefined && seenAt <= depth) return null
      entries = readdirSync(cur, { withFileTypes: true })
      visited.set(real, depth)
    } catch {
      return null
    }
    for (const entry of entries) {
      if (depth === 0 && !entry.name.toLowerCase().startsWith('codex')) continue
      const full = path.win32.join(cur, entry.name)
      let isDir = entry.isDirectory()
      let isRegular = entry.isFile()
      if (!isDir && !isRegular) {
        try {
          const st = statSync(full)
          isDir = st.isDirectory()
          isRegular = st.isFile()
        } catch {
          continue
        }
      }
      // The executable itself may be eight components below the @openai scope.
      if (isDir && depth + 1 < 8) {
        const hit = walk(full, depth + 1)
        if (hit) return hit
      } else if (isRegular && entry.name.toLowerCase() === 'codex.exe') {
        const match = /\\vendor\\([^-\\]+)-[^-\\]+-windows-[^-\\]+\\bin$/i.exec(cur)
        if (match) {
          const vendorArch = match[1].toLowerCase()
          if (vendorArch === preferred) return full
          if (vendorArch === emulated) fallback ??= full
        }
      }
    }
    return null
  }

  for (const dir of dirs) {
    if (!isFile(path.win32.join(dir, 'codex.cmd'), false)) continue
    visited.clear()
    const hit = walk(path.win32.join(dir, 'node_modules', '@openai'), 0)
    if (hit) return hit
  }
  return fallback
}

export function binarySearchPath(env: NodeJS.ProcessEnv, platform = process.platform): string[] {
  return Object.keys(env)
    .filter(key => platform === 'win32' ? key.toUpperCase() === 'PATH' : key === 'PATH')
    .map(key => env[key] ?? '');
}

/** A non-blank setting is authoritative. PATH entries and settings must be absolute;
 * Windows requires a native .exe, POSIX requires an executable file. */
function resolveBinary(
  name: 'claude' | 'codex' | 'agy' | 'git',
  settingPath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture = process.arch,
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
  const executable = win ? name + '.exe' : name
  const codexDirs: string[] = []
  for (const value of binarySearchPath(env, platform)) {
    if (!value) continue
    for (const raw of value.split(win ? ';' : ':')) {
      const dir = raw.trim().replace(/^"(.*)"$/, '$1')
      if (!dir || dir.includes('\0') || !isAbs(dir)) continue
      const candidate = p.join(dir, executable)
      if (isFile(candidate, !win)) return candidate
      if (win && name === 'codex') codexDirs.push(dir)
    }
  }
  return findVendorExe(codexDirs, arch)
}

export function resolveClaudeBinary(settingPath: string, env: NodeJS.ProcessEnv, platform = process.platform): string | null {
  return resolveBinary('claude', settingPath, env, platform)
}

export function resolveCodexBinary(
  settingPath: string,
  env: NodeJS.ProcessEnv,
  platform = process.platform,
  arch = process.arch,
): string | null {
  return resolveBinary('codex', settingPath, env, platform, arch)
}

export function resolveAgyBinary(settingPath: string, env: NodeJS.ProcessEnv, platform = process.platform): string | null {
  return resolveBinary('agy', settingPath, env, platform)
}

export function resolveGitBinary(env: NodeJS.ProcessEnv): string | null {
  return resolveBinary('git', '', env, process.platform)
}
