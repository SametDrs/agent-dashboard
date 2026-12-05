import { expect, test, vi } from 'vitest';
import { compareVersions, detectCli, parseVersion } from '../src/onboarding/detect';
import type { Provider } from '../../shared/types';

const result = (stdout = '', code: number | null = 0, stderr = '', timedOut = false) => ({ stdout, code, stderr, timedOut });
function probe(provider: Provider, status = result(), version = result('1.0.0')) {
  const run = vi.fn(async (_file: string, args: string[]) => args.includes('--version') ? version : status);
  return { run, status: detectCli(provider, { command: ['fake', 'prefix'], run }) };
}

test('parses versions from real-looking outputs and compares numerically', () => {
  for (const value of ['9.9.9 (Claude Code)', 'codex-cli 9.9.9', '9.9.9']) expect(parseVersion(value)).toBe('9.9.9');
  expect(parseVersion('error')).toBeNull();
  expect(compareVersions('2.10.1', '2.9.99')).toBeGreaterThan(0);
});

test('missing binary is not-installed', async () => {
  const run = vi.fn();
  expect(await detectCli('claude', { command: null, run })).toMatchObject({
    installed: false, version: null, versionOk: null, signInReason: 'not-installed', canSignIn: false,
  });
  expect(run).not.toHaveBeenCalled();
});

test('version below minimum sets versionOk false and timeout leaves it unknown', async () => {
  expect(await probe('claude').status).toMatchObject({ versionOk: false });
  expect(await probe('claude', result('{"loggedIn":true}'), result('9.9.9', null, '', true)).status)
    .toMatchObject({ version: null, versionOk: null, signIn: 'signed-in' });
});

test('Claude requires a boolean loggedIn, and a recognized exit', async () => {
  for (const [output, code, expected] of [
    ['{"loggedIn":true}', 0, 'signed-in'], ['{"loggedIn":false}', 1, 'signed-out'],
    ['invalid', 1, 'unknown'], ['{"loggedIn":"false"}', 0, 'unknown'], ['{}', 0, 'unknown'], ['{"loggedIn":true}', 7, 'unknown'],
  ] as const) {
    const status = await probe('claude', result(output, code)).status;
    expect(status.signIn).toBe(expected);
    if (expected === 'unknown') expect(status.signInReason).toBe('failed');
  }
});

test('Codex uses exit and both streams, distinguishing failure to execute', async () => {
  for (const [response, expected, reason] of [
    [result('', 0, 'Logged in using ChatGPT'), 'signed-in'], [result('Logged in'), 'signed-in'],
    [result('Logged in', 3), 'signed-out'], [result('No session'), 'signed-out'],
    [result('', null), 'unknown', 'failed'], [result('', null, '', true), 'unknown', 'timeout'],
  ] as const) {
    const status = await probe('codex', response).status;
    expect([status.signIn, status.signInReason]).toEqual([expected, reason]);
  }
});

test('login is unknown without a status command', async () => {
  const agy = probe('agy');
  expect(await agy.status).toMatchObject({ signIn: 'unknown', signInReason: 'no-status-command', canSignIn: true });
  expect(agy.run.mock.calls).toEqual([['fake', ['prefix', '--version'], 5000]]);
});
