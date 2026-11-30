import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveAgyBinary, resolveClaudeBinary, resolveCodexBinary } from '../src/providers/resolveBinary'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function binDir(files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'ad-bin-'))
  dirs.push(root)
  const d = join(root, 'bin dir')
  mkdirSync(d)
  for (const f of files) writeFileSync(join(d, f), '')
  return d
}

function vendorExe(dir: string, prefix: string[]): string {
  const bin = join(dir, 'node_modules', '@openai', ...prefix, 'vendor', 'x86_64-pc-windows-msvc', 'bin')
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
    expect(resolveCodexBinary('', { PATH: [empty, shim].join(';') }, 'win32')).toBe(exe)
  })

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
