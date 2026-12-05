import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(?:[cm]?[jt]s|[jt]sx)$/.test(full) ? [full] : [];
  });
}

// from '…', side-effect import '…', import('…') and require('…') of electron or an app/ ui/ path.
const forbidden = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"`](?:electron(?:\/[^'"`]*)?|(?:[^'"`]*\/)?(?:app|ui)(?:\/[^'"`]*)?)['"`]/;

test('forbidden pattern catches every import form', () => {
  for (const code of [
    "import x from 'electron'", "import 'electron'", "import('electron')", "require('electron')",
    "import x from '../app/main'", "import '../ui/x'", "await import('../../ui/y')", "require('../app/z')",
  ]) expect(forbidden.test(code), code).toBe(true);
  for (const code of ["import x from './util/app-thing'", "import { a } from 'node:path'"]) {
    expect(forbidden.test(code), code).toBe(false);
  }
});

test('core does not import electron, app or ui', () => {
  const src = path.resolve(__dirname, '../src');
  const files = walk(src);
  expect(files.length).toBeGreaterThan(0);
  const bad = files.filter(file => forbidden.test(readFileSync(file, 'utf8')));
  expect(bad).toEqual([]);
});

test('only terminal/pty.ts imports node-pty in core or app', () => {
  const src = path.resolve(__dirname, '../src');
  const app = path.resolve(__dirname, '../../app');
  const nodePty = /['"`]node-pty(?:\/[^'"`]*)?['"`]/;
  expect(nodePty.test("import x from 'node-pty'")).toBe(true);
  expect(nodePty.test("require('node-pty')")).toBe(true);
  const allowed = path.join(src, 'terminal', 'pty.ts');
  const bad = [...walk(src), ...walk(app)].filter(file => file !== allowed && nodePty.test(readFileSync(file, 'utf8')));
  expect(bad).toEqual([]);
  expect(nodePty.test(readFileSync(allowed, 'utf8'))).toBe(true);
});
