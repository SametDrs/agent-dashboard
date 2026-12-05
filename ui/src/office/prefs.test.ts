import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DEFAULT_OFFICE_PREFS, loadOfficePrefs, saveOfficePrefs } from './prefs';

let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  });
});

afterEach(() => vi.unstubAllGlobals());

test('missing preferences load the defaults', () => {
  expect(loadOfficePrefs()).toEqual(DEFAULT_OFFICE_PREFS);
});

test.each(['{', '5', '{"elevator":"yes"}', 'null', '[]'])('unreadable preferences %s fall back to the defaults', saved => {
  store.set('ad-office', saved);
  expect(loadOfficePrefs()).toEqual(DEFAULT_OFFICE_PREFS);
});

test('saved preferences load back', () => {
  saveOfficePrefs({ elevator: false });
  expect(store.get('ad-office')).toBe('{"elevator":false}');
  expect(loadOfficePrefs()).toEqual({ elevator: false });
  saveOfficePrefs({ elevator: true });
  expect(loadOfficePrefs()).toEqual({ elevator: true });
});

test('storage errors keep the defaults and do not throw on save', () => {
  vi.stubGlobal('localStorage', {
    getItem: () => { throw new Error('denied'); },
    setItem: () => { throw new Error('denied'); },
  });
  expect(loadOfficePrefs()).toEqual(DEFAULT_OFFICE_PREFS);
  expect(() => saveOfficePrefs({ elevator: false })).not.toThrow();
});

test('elevator defaults off under reduced motion unless set', () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }));
  expect(loadOfficePrefs()).toEqual({ elevator: false });
  saveOfficePrefs({ elevator: true });
  expect(loadOfficePrefs()).toEqual({ elevator: true });
});
