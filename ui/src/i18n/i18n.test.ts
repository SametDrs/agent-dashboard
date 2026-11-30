import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { en } from './en';
import { eventMessage } from './eventText';
import { translate } from './index';
import { tr } from './tr';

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

test('en and tr define the same keys and {placeholders}', () => {
  const vars = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
  expect(Object.keys(tr).sort()).toEqual(Object.keys(en).sort());
  for (const key of Object.keys(en) as (keyof typeof en)[]) expect(vars(tr[key]), key).toEqual(vars(en[key]));
});

test('uses the singular form when n is 1', () => {
  expect(translate('en', 'session.agents', { n: 1 })).toBe('1 agent');
  expect(translate('en', 'session.agents', { n: 2 })).toBe('2 agents');
  expect(translate('en', 'diff.files', { n: 1 })).toBe('± 1 file');
});

test('event text from core is translated, other text passes through', () => {
  const agent = JSON.stringify({ k: 'agent', provider: 'codex', task: 'x', status: 'stuck' });
  const limit = JSON.stringify({ k: 'limit', window: 'agy.geminiWeekly', pct: 85 });
  expect(eventMessage(agent, (k, v) => translate('en', k, v))).toBe('Codex · x stuck');
  expect(eventMessage(agent, (k, v) => translate('tr', k, v))).toBe('Codex · x takıldı');
  expect(eventMessage(limit, (k, v) => translate('en', k, v))).toBe('agy · Gemini weekly usage 85%');
  expect(eventMessage('hi', (k, v) => translate('en', k, v))).toBe('hi');
});

test('malformed event text is shown raw instead of throwing', () => {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate('en', k, v);
  for (const bad of [
    { k: 'agent', provider: 'codex', task: 'x', status: 'weird' },
    { k: 'agent', provider: 'codex', task: 'x' },
    { k: 'agent', provider: 'nope', task: 'x', status: 'done' },
    { k: 'agent', provider: 'codex', task: 5, status: 'done' },
    { k: 'limit', window: 5, pct: 1 },
    { k: 'limit', window: 'claude.toString', pct: 1 },
    { k: 'limit', window: 'toString.weekly', pct: 1 },
    { k: 'limit', window: 'claude.weekly', pct: 'x' },
    null, 42, [],
  ]) {
    const raw = JSON.stringify(bad);
    expect(() => eventMessage(raw, t)).not.toThrow();
    expect(eventMessage(raw, t)).toBe(raw);
  }
});
