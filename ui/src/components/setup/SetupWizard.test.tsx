import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS, type CliStatus } from '@shared/types';
import { detectSetup, openTerminal, send, useCore, initialDashState } from '../../coreStore';
import { SetupWizard } from './SetupWizard';

vi.mock('../../coreStore', async original => ({
  ...await original<typeof import('../../coreStore')>(), detectSetup: vi.fn(), openTerminal: vi.fn(), closeTerminal: vi.fn(), send: vi.fn(), useCore: vi.fn(),
}));
vi.mock('../term/TermView', () => ({ TermView: ({ terminalId }: { terminalId: string }) => <span>{terminalId}</span> }));
const missing: CliStatus = { provider: 'agy', installed: false, version: null, minVersion: '1.0', versionOk: null,
  signIn: 'unknown', signInReason: 'not-installed', installCommand: 'example-install --official', docsUrl: 'https://example.org/setup', canSignIn: false };
const installed: CliStatus = { ...missing, provider: 'claude', installed: true, version: '0.9', versionOk: false, canSignIn: true, signIn: 'signed-in' };
const codex: CliStatus = { ...missing, provider: 'codex', installCommand: null };
const rows = [installed, codex, missing];
const defaults = { claude: true, codex: false, agy: false };
const button = (name: string) => screen.getByRole('button', { name });
const finish = vi.fn();
const wizard = () => <SetupWizard settings={DEFAULT_SETTINGS} onFinish={finish} />;
async function providers() {
  const view = render(wizard());
  fireEvent.click(button('Next'));
  await screen.findByText('Signed in');
  return view;
}
beforeEach(() => {
  vi.mocked(detectSetup).mockResolvedValue(rows);
  vi.mocked(useCore).mockReturnValue(initialDashState);
  vi.mocked(openTerminal).mockResolvedValue({ type: 'ctlReply', ok: true, requestId: 1, terminalId: 'term-test' });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

test('welcome changes language', () => {
  render(wizard());
  fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'tr' } });
  expect(send).toHaveBeenCalledWith({ type: 'settings', settings: { ...DEFAULT_SETTINGS, language: 'tr' } });
});
test('detection shows versions, old-version warning, sign-in reason and selectable defaults', async () => {
  await providers();
  expect(screen.getByText(/v0.9.*older than v1.0/)).toBeTruthy();
  expect(screen.getAllByText(/—.*not installed/i)).toHaveLength(2);
  expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Use Claude' }).checked).toBe(true);
  expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Use agy' }).checked).toBe(false);
  expect(screen.getAllByText(missing.docsUrl)).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: 'Install' })).toHaveLength(1);
});
test('install requires confirmation and runs inline, then exit refreshes providers', async () => {
  const view = await providers();
  fireEvent.click(button('Install'));
  const confirm = within(screen.getByRole('alertdialog'));
  expect(confirm.getByText(missing.installCommand!)).toBeTruthy();
  expect(confirm.getByText(missing.docsUrl)).toBeTruthy();
  expect(openTerminal).not.toHaveBeenCalled();
  fireEvent.click(confirm.getByRole('button', { name: 'Run' }));
  expect(await screen.findByText('term-test')).toBeTruthy();
  expect(openTerminal).toHaveBeenCalledWith({ kind: 'install', provider: 'agy' }, { cols: 80, rows: 10 });
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, terminals: [{ id: 'term-test', kind: 'install', title: 'agy', workspaceId: null,
    provider: 'agy', cwd: '/work', cols: 80, rows: 10, createdAt: 1, exited: true, exitCode: 0 }] });
  view.rerender(wizard());
  await waitFor(() => expect(detectSetup).toHaveBeenCalledTimes(2));
  expect(send).toHaveBeenCalledWith({ type: 'refreshProviders' });
});
test('sign-in opens the provider login terminal', async () => {
  await providers();
  fireEvent.click(button('Sign in'));
  expect(await screen.findByText('term-test')).toBeTruthy();
  expect(openTerminal).toHaveBeenCalledWith({ kind: 'login', provider: 'claude' }, { cols: 80, rows: 10 });
});
test.each([false, true])('finish saves selected providers including zero=%s', async zero => {
  await providers();
  if (zero) fireEvent.click(screen.getByRole('switch', { name: 'Use Claude' }));
  fireEvent.click(button('Next'));
  if (zero) expect(screen.getByText(/later in Settings/)).toBeTruthy();
  fireEvent.click(button('Finish'));
  expect(finish).toHaveBeenCalledWith({ enabledProviders: { ...defaults, claude: !zero } });
});
test('skip uses detection defaults', async () => {
  render(wizard());
  await waitFor(() => expect(button('Skip setup').hasAttribute('disabled')).toBe(false));
  fireEvent.click(button('Skip setup'));
  expect(finish).toHaveBeenCalledWith({ enabledProviders: defaults });
});
test('failed detection offers retry', async () => {
  vi.mocked(detectSetup).mockRejectedValueOnce(new Error());
  render(wizard());
  fireEvent.click(button('Next'));
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Signed in')).toBeTruthy();
});
