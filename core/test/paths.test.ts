import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { APP_NAME } from '../../shared/appInfo';
import { defaultDataDir } from '../src/paths';

afterEach(() => vi.unstubAllEnvs());

test('defaultDataDir is <userData>/data from AGENT_DASHBOARD_USER_DATA', () => {
  vi.stubEnv('AGENT_DASHBOARD_USER_DATA', path.join('x', 'profile'));
  expect(defaultDataDir('h')).toBe(path.join('x', 'profile', 'data'));
});

test('defaultDataDir falls back to %APPDATA%/<APP_NAME>/data, then home', () => {
  vi.stubEnv('AGENT_DASHBOARD_USER_DATA', '');
  vi.stubEnv('APPDATA', path.join('r', 'roaming'));
  expect(defaultDataDir('h')).toBe(path.join('r', 'roaming', APP_NAME, 'data'));
  vi.stubEnv('APPDATA', '');
  expect(defaultDataDir('h')).toBe(path.join('h', 'AppData', 'Roaming', APP_NAME, 'data'));
});
