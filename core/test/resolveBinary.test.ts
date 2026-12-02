import { chmodSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveAgyBinary, resolveClaudeBinary, resolveCodexBinary } from '../src/providers/resolveBinary'

const simulatedRealpaths = vi.hoisted(() => new Map<string, string>())
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    readdirSync: vi.fn(fs.readdirSync),
    realpathSync: (dir: string) => fs.realpathSync(simulatedRealpaths.get(dir) ?? dir),
  }
})

const dirs: string[] = []
afterEach(() => {
  simulatedRealpaths.clear()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function linksUnavailable(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException
  return code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP'
}

function binDir(files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'ad-bin-'))
  dirs.push(root)
  const d = join(root, 'bin dir')
  mkdirSync(d)
  for (const f of files) writeFileSync(join(d, f), '')
  return d
}

function vendorExe(dir: string, prefix: string[], triple = 'x86_64-pc-windows-msvc'): string {
  const bin = join(dir, 'node_modules', '@openai', ...prefix, 'vendor', triple, 'bin')
  mkdirSync(bin, { recursive: true })
  const exe = join(bin, 'codex.exe')
  writeFileSync(exe, '')
  return exe
}

describe('Codex and agy binary resolution', () => {
  it('codex.exe on PATH', () => {
    const shim = binDir(['codex.cmd'])
    vendorExe(shim, ['codex-win32-x64'])
    const native = binDir(['codex.exe'])
    expect(resolveCodexBinary('', { Path: shim, PATH: '"' + native + '"' }, 'win32')).toBe(join(native, 'codex.exe'))
  })

  it('codex.cmd only → finds vendor codex.exe', () => {
    const empty = binDir(['codex.cmd'])
    const shim = binDir(['codex.cmd'])
    const exe = vendorExe(shim, ['codex', 'node_modules', '@openai', 'codex-win32-x64'])
    expect(resolveCodexBinary('', { PATH: [empty, shim].join(';') }, 'win32', 'x64')).toBe(exe)
  })

  it('codex.cmd follows symlink/junction vendor directories', ({ skip }) => {
    const shim = binDir(['codex.cmd'])
    const store = mkdtempSync(join(tmpdir(), 'ad-store-'))
    dirs.push(store)
    const realPkg = join(store, 'codex-pkg')
    const realBin = join(realPkg, 'vendor', 'x86_64-pc-windows-msvc', 'bin')
    mkdirSync(realBin, { recursive: true })
    writeFileSync(join(realBin, 'codex.exe'), '')

    const scope = join(shim, 'node_modules', '@openai')
    mkdirSync(scope, { recursive: true })
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    const brokenTarget = join(store, 'missing-pkg')
    mkdirSync(brokenTarget)
    try {
      symlinkSync(brokenTarget, join(scope, 'codex-broken'), linkType)
      symlinkSync(realPkg, join(scope, 'codex'), linkType)
    } catch (error) {
      if (linksUnavailable(error)) return skip('Filesystem links are unavailable')
      throw error
    }
    renameSync(brokenTarget, join(store, 'moved-pkg'))

    expect(resolveCodexBinary('', { PATH: shim }, 'win32', 'x64')).toBe(
      join(scope, 'codex', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
    )
  })

  it('codex.cmd skips a circular junction without reading the same directory again', () => {
    const shim = binDir(['codex.cmd'])
    const scope = join(shim, 'node_modules', '@openai')
    const pkg = join(scope, 'codex')
    const loop = join(pkg, 'loop')
    mkdirSync(pkg, { recursive: true })
    try {
      symlinkSync(pkg, loop, 'junction')
    } catch (error) {
      if (!linksUnavailable(error)) throw error
      mkdirSync(loop)
      simulatedRealpaths.set(loop, pkg)
    }

    vi.mocked(readdirSync).mockClear()
    expect(resolveCodexBinary('', { PATH: shim }, 'win32', 'x64')).toBeNull()
    expect(vi.mocked(readdirSync).mock.calls.map(([dir]) => dir)).toEqual([scope, pkg])
  })

  it('codex.cmd revisits a package first reached too deep to find its vendor exe', () => {
    const shim = binDir(['codex.cmd'])
    const exe = vendorExe(shim, ['codex-win32-x64'])
    const scope = join(shim, 'node_modules', '@openai')
    // Depth-first order reaches codex-a/... first; its deepest dir resolves to the real package
    // at a depth where vendor/<triple>/bin is past the depth cap.
    const deep = join(scope, 'codex-a', 'b', 'c', 'd', 'e', 'f')
    mkdirSync(deep, { recursive: true })
    simulatedRealpaths.set(deep, join(scope, 'codex-win32-x64'))
    expect(resolveCodexBinary('', { PATH: shim }, 'win32', 'x64')).toBe(exe)
  })

  it('codex.cmd prefers vendor dir matching arch within a PATH directory', () => {
    const shim = binDir(['codex.cmd'])
    const armExe = vendorExe(shim, ['codex'], 'aarch64-pc-windows-msvc')
    const x64Exe = vendorExe(shim, ['codex'], 'x86_64-pc-windows-msvc')
    expect(resolveCodexBinary('', { PATH: shim }, 'win32', 'x64')).toBe(x64Exe)
    expect(resolveCodexBinary('', { PATH: shim }, 'win32', 'arm64')).toBe(armExe)

    const splitShim = binDir(['codex.cmd'])
    const splitArm = vendorExe(splitShim, ['codex-win32-arm64'], 'aarch64-pc-windows-msvc')
    const splitX64 = vendorExe(splitShim, ['codex-win32-x64'], 'x86_64-pc-windows-msvc')
    expect(resolveCodexBinary('', { PATH: splitShim }, 'win32', 'x64')).toBe(splitX64)
    expect(resolveCodexBinary('', { PATH: splitShim }, 'win32', 'arm64')).toBe(splitArm)
  })

  it('codex.cmd searches later PATH directories for a native binary before using x64 emulation', () => {
    const x64Shim = binDir(['codex.cmd'])
    const armShim = binDir(['codex.cmd'])
    const x64Exe = vendorExe(x64Shim, ['codex'])
    const armExe = vendorExe(armShim, ['codex'], 'aarch64-pc-windows-msvc')
    expect(resolveCodexBinary('', { PATH: [x64Shim, armShim].join(';') }, 'win32', 'arm64')).toBe(armExe)
    expect(resolveCodexBinary('', { PATH: x64Shim }, 'win32', 'arm64')).toBe(x64Exe)
  })

  it('codex.cmd never picks an arm64 vendor binary on x64', () => {
    const armShim = binDir(['codex.cmd'])
    const x64Shim = binDir(['codex.cmd'])
    vendorExe(armShim, ['codex'], 'aarch64-pc-windows-msvc')
    const x64Exe = vendorExe(x64Shim, ['codex'])
    expect(resolveCodexBinary('', { PATH: [armShim, x64Shim].join(';') }, 'win32', 'x64')).toBe(x64Exe)
    expect(resolveCodexBinary('', { PATH: armShim }, 'win32', 'x64')).toBeNull()
  })

  it.each(['x86_64extra-pc-windows-msvc', 'x86_64-unknown-linux-gnu'])(
    'codex.cmd ignores invalid Windows x64 vendor triple %s', (triple) => {
      const invalid = binDir(['codex.cmd'])
      const valid = binDir(['codex.cmd'])
      vendorExe(invalid, ['codex'], triple)
      const exe = vendorExe(valid, ['codex'])
      expect(resolveCodexBinary('', { PATH: [invalid, valid].join(';') }, 'win32', 'x64')).toBe(exe)
      expect(resolveCodexBinary('', { PATH: invalid }, 'win32', 'arm64')).toBeNull()
    },
  )

  it('codex.cmd without vendor → null', () => {
    const shim = binDir(['codex.cmd'])
    vendorExe(shim, ['other'])
    vendorExe(shim, ['codex', 'a', 'b', 'c', 'too-deep'])
    const decoy = join(shim, 'node_modules', '@openai', 'codex', 'bin')
    mkdirSync(decoy)
    writeFileSync(join(decoy, 'codex.exe'), '')
    const noShim = binDir([])
    vendorExe(noShim, ['codex'])
    expect(resolveCodexBinary('', { PATH: [shim, noShim].join(';') }, 'win32')).toBeNull()
  })

  it('agy.exe on PATH', () => {
    const shim = binDir(['agy.cmd'])
    const native = binDir(['agy.exe'])
    expect(resolveAgyBinary('', { Path: [shim, native].join(';') }, 'win32')).toBe(join(native, 'agy.exe'))
    expect(resolveAgyBinary('', { PATH: shim }, 'win32')).toBeNull()
  })

  it.each([['codex', resolveCodexBinary], ['agy', resolveAgyBinary]] as const)(
    '%s uses an explicit executable or fails without falling back', (name, resolve) => {
      const dir = binDir([name + '.exe', 'custom.EXE', name + '.cmd'])
      const env = { PATH: dir }
      expect(resolve(join(dir, 'custom.EXE'), env, 'win32')).toBe(join(dir, 'custom.EXE'))
      for (const bad of [join(dir, 'missing.exe'), join(dir, name + '.cmd'), name + '.exe', dir]) {
        expect(resolve(bad, env, 'win32')).toBeNull()
      }
    })

  it.skipIf(process.platform === 'win32')('uses executable plain names on POSIX', () => {
    const dir = binDir(['agy', 'codex'])
    for (const [name, resolve] of [['agy', resolveAgyBinary], ['codex', resolveCodexBinary]] as const) {
      const exe = join(dir, name)
      chmodSync(exe, 0o644)
      expect(resolve('', { PATH: dir })).toBeNull()
      chmodSync(exe, 0o755)
      expect(resolve('', { PATH: dir })).toBe(exe)
    }
  })
})
describe('resolveClaudeBinary (win32)', () => {
  it('picks claude.exe', () => {
    const a = binDir(['other.exe'])
    const b = binDir(['claude.exe'])
    expect(resolveClaudeBinary('', { PATH: [a, b].join(';') }, 'win32')).toBe(join(b, 'claude.exe'))
  })

  it('reads Path case-insensitively and strips quotes', () => {
    const b = binDir(['claude.exe'])
    expect(resolveClaudeBinary('', { Path: `"${b}"` }, 'win32')).toBe(join(b, 'claude.exe'))
  })

  it('ignores claude.cmd', () => {
    const a = binDir(['claude.cmd'])
    const b = binDir(['claude.exe'])
    expect(resolveClaudeBinary('', { PATH: [a, b].join(';') }, 'win32')).toBe(join(b, 'claude.exe'))
    expect(resolveClaudeBinary('', { PATH: a }, 'win32')).toBeNull()
  })

  it('skips relative PATH entries', () => {
    expect(resolveClaudeBinary('', { PATH: '.;bin' }, 'win32')).toBeNull()
  })

  it('an explicit setting path that does not exist → null', () => {
    const b = binDir(['claude.exe'])
    expect(resolveClaudeBinary(join(b, 'missing.exe'), { PATH: b }, 'win32')).toBeNull()
  })

  it('an explicit setting path that exists wins over PATH', () => {
    const a = binDir(['claude.exe'])
    const b = binDir(['claude.exe'])
    expect(resolveClaudeBinary(join(a, 'claude.exe'), { PATH: b }, 'win32')).toBe(join(a, 'claude.exe'))
  })

  it('an explicit .cmd shim or a directory → null', () => {
    const a = binDir(['claude.cmd'])
    expect(resolveClaudeBinary(join(a, 'claude.cmd'), {}, 'win32')).toBeNull()
    expect(resolveClaudeBinary(a, {}, 'win32')).toBeNull()
  })

  it('a relative setting path → null', () => {
    expect(resolveClaudeBinary('claude.exe', {}, 'win32')).toBeNull()
  })

  it('drive-relative and rooted-without-drive PATH entries are skipped', () => {
    expect(resolveClaudeBinary('', { PATH: '\\bin;/bin;C:bin' }, 'win32')).toBeNull()
  })

  it('setting path must be a drive-absolute or UNC .exe', () => {
    const a = binDir(['claude.exe', 'claude.ps1', 'claude.cmd'])
    expect(resolveClaudeBinary(join(a, 'claude.ps1'), {}, 'win32')).toBeNull()
    expect(resolveClaudeBinary(join(a, 'claude.cmd') + '.', {}, 'win32')).toBeNull()
    expect(resolveClaudeBinary(join(a, 'claude.exe') + '.', {}, 'win32')).toBeNull()
    expect(resolveClaudeBinary(join(a, 'claude.exe') + ' ', {}, 'win32')).toBeNull()
    expect(resolveClaudeBinary(join(a, 'claude.EXE'), {}, 'win32')).toBe(join(a, 'claude.EXE'))
    expect(resolveClaudeBinary('\\claude.exe', {}, 'win32')).toBeNull()
    expect(resolveClaudeBinary('/claude.exe', {}, 'win32')).toBeNull()
  })

  it('every PATH-like key is searched', () => {
    const b = binDir(['claude.exe'])
    expect(resolveClaudeBinary('', { Path: '', PATH: b }, 'win32')).toBe(join(b, 'claude.exe'))
    expect(resolveClaudeBinary('', { Path: 'C:\\nope-dir-xyz', PATH: b }, 'win32')).toBe(join(b, 'claude.exe'))
  })

  it('no PATH → null', () => {
    expect(resolveClaudeBinary('   ', {}, 'win32')).toBeNull()
  })
})
