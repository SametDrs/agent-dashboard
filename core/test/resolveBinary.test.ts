import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveClaudeBinary } from '../src/providers/resolveBinary'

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
