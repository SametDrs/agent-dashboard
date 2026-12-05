import { expect, test } from 'vitest';
import { CLI_SETUP, installLaunch, loginLaunch } from '../src/onboarding/cliSetup';

test('table is frozen and has an entry per provider', () => {
  expect(Object.keys(CLI_SETUP).sort()).toEqual(['agy', 'claude', 'codex']);
  expect(Object.isFrozen(CLI_SETUP)).toBe(true);
  for (const entry of Object.values(CLI_SETUP)) {
    expect(Object.isFrozen(entry.install)).toBe(true);
    expect(Object.isFrozen(entry.login?.args)).toBe(true);
  }
});

test('install runs only the table command for the provider', () => {
  const file = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
  expect(installLaunch('claude', 'win32', { file, args: ['ignored'] })).toMatchObject({
    file, args: ['-NoLogo', '-NoProfile', '-Command', 'irm https://claude.ai/install.ps1 | iex'],
  });
  expect(installLaunch('agy', 'linux', null)).toMatchObject({
    file: '/bin/sh', args: ['-c', 'curl -fsSL https://antigravity.google/cli/install.sh | bash'],
  });
});

test('unverified platforms and unsuitable Windows shells give null', () => {
  expect(installLaunch('codex', 'aix', null)).toBeNull();
  expect(installLaunch('codex', 'win32', { file: 'C:/system/cmd.exe', args: [] })).toBeNull();
});

test('login uses the resolved binary and table args without a shell', () => {
  expect(loginLaunch('claude', ['fake', 'prefix'])).toMatchObject({ file: 'fake', args: ['prefix', 'auth', 'login'] });
  expect(loginLaunch('agy', ['fake'])).toMatchObject({ file: 'fake', args: [] });
});
