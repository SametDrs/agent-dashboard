import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

test('core does not import electron, app or ui', () => {
  const src = path.resolve(__dirname, '../src');
  const files = walk(src);
  expect(files.length).toBeGreaterThan(0);
  const bad = files.filter(file => /from ['"](electron|.*\/(app|ui)\/)/.test(readFileSync(file, 'utf8')));
  expect(bad).toEqual([]);
});
