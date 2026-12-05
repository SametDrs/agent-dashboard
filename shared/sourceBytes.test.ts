import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');
const dirs = ['ui', 'app', 'core', 'shared'];
const exts = /\.(ts|tsx|mjs|js|css|html|json)$/;

function walk(dir: string, out: string[]): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'fixtures' || entry.name === 'generated') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (exts.test(entry.name)) out.push(full);
  }
  return out;
}

describe('source files', () => {
  it('contain no raw control bytes other than tab, LF and CR', () => {
    const bad: string[] = [];
    for (const dir of dirs) {
      for (const file of walk(join(root, dir), [])) {
        const bytes = readFileSync(file);
        for (const b of bytes) {
          if (b < 32 && b !== 9 && b !== 10 && b !== 13) { bad.push(file.slice(root.length + 1)); break; }
        }
      }
    }
    expect(bad).toEqual([]);
  });
});
