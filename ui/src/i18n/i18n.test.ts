import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { translate } from './index';

test('translate replaces {placeholders}', () => {
  expect(translate('en', 'card.steps', { project: 'p', n: 3 })).toBe('p · 3 steps');
  expect(translate('tr', 'card.steps', { project: 'p', n: 3 })).toBe('p · 3 adım');
  expect(translate('en', 'limits.stale', {})).toContain('{m}');
});

test('no hardcoded Turkish text in components', () => {
  const root = join(__dirname, '..');
  const files = [
    join(root, 'App.tsx'),
    ...readdirSync(join(root, 'components'))
      .filter(name => name.endsWith('.tsx') && !name.endsWith('.test.tsx'))
      .map(name => join(root, 'components', name)),
  ];
  const offenders: string[] = [];
  for (const file of files) {
    let inBlock = false;
    readFileSync(file, 'utf8').split(/\r?\n/).forEach((raw, index) => {
      let line = raw;
      if (inBlock) {
        const end = line.indexOf('*/');
        if (end < 0) return;
        inBlock = false;
        line = line.slice(end + 2);
      }
      line = line.replace(/\/\*.*?\*\//g, '');
      const start = line.indexOf('/*');
      if (start >= 0) { inBlock = true; line = line.slice(0, start); }
      line = line.replace(/(^|[^:])\/\/.*$/, '$1');
      if (/[ğüşıöçĞÜŞİÖÇ]/.test(line)) offenders.push(`${file}:${index + 1}`);
    });
  }
  expect(offenders).toEqual([]);
});
