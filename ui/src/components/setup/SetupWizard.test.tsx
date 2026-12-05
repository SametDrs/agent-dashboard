import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS, type CliStatus } from '@shared/types';
import { closeTerminal, detectSetup, openTerminal, send, useCore, initialDashState } from '../../coreStore';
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

test('opens on welcome and switches language', () => {
  render(wizard());
  expect(screen.getByRole('heading', { name: 'Agent Dashboard' })).toBeTruthy();
  expect(screen.getByText('Agent Dashboard sends no data anywhere.')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'tr' } });
  expect(send).toHaveBeenCalledWith({ type: 'settings', settings: { ...DEFAULT_SETTINGS, language: 'tr' } });
});
test('providers step lists detected versions and sign-in states', async () => {
  await providers();
  expect(screen.getByText(/Installed.*v0.9/)).toBeTruthy();
  expect(screen.getAllByText('Not found')).toHaveLength(2);
  expect(screen.getAllByText(/—.*not installed/i)).toHaveLength(2);
  expect(screen.getAllByText(missing.docsUrl)).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: 'Install' })).toHaveLength(1);
});
test('missing CLI defaults to off, installed defaults to on', async () => {
  await providers();
  expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Use Claude' }).checked).toBe(true);
  expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Use agy' }).checked).toBe(false);
  expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Use Codex' }).checked).toBe(false);
});
test('old version shows the warning and stays selectable', async () => {
  await providers();
  expect(screen.getByText(/v0.9.*older than v1.0/)).toBeTruthy();
  const claude = screen.getByRole<HTMLInputElement>('switch', { name: 'Use Claude' });
  fireEvent.click(claude);
  expect(claude.checked).toBe(false);
  fireEvent.click(claude);
  expect(claude.checked).toBe(true);
});
test('install requires confirmation and runs inline, then exit refreshes providers', async () => {
  const view = await providers();
  fireEvent.click(button('Install'));
  const confirm = within(screen.getByRole('alertdialog'));
  expect(confirm.getByText(missing.installCommand!)).toBeTruthy();
  expect(confirm.getByText(missing.docsUrl)).toBeTruthy();
  expect(confirm.getByRole('button', { name: 'Copy URL' })).toBeTruthy();
  expect(openTerminal).not.toHaveBeenCalled();
  fireEvent.click(confirm.getByRole('button', { name: 'Run' }));
  expect(await within(screen.getByRole('region', { name: 'agy' })).findByText('term-test')).toBeTruthy();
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
test('skip setup finishes with defaults', async () => {
  render(wizard());
  await waitFor(() => expect(button('Skip setup').hasAttribute('disabled')).toBe(false));
  fireEvent.click(button('Skip setup'));
  expect(finish).toHaveBeenCalledWith({ enabledProviders: defaults });
});
test('detection error shows retry', async () => {
  vi.mocked(detectSetup).mockRejectedValueOnce(new Error());
  render(wizard());
  fireEvent.click(button('Next'));
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Signed in')).toBeTruthy();
});
test('install confirm copies the docs url and reports a copy failure', async () => {
  const writeText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await providers();
  fireEvent.click(button('Install'));
  const confirm = within(screen.getByRole('alertdialog'));
  fireEvent.click(confirm.getByRole('button', { name: 'Copy URL' }));
  expect(await confirm.findByText('Could not copy the URL.')).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith(missing.docsUrl);
  fireEvent.click(confirm.getByRole('button', { name: 'Copy URL' }));
  await waitFor(() => expect(confirm.queryByText('Could not copy the URL.')).toBeNull());
});
test('terminals are closed when the wizard unmounts', async () => {
  const view = await providers();
  fireEvent.click(button('Sign in'));
  await screen.findByText('term-test');
  view.unmount();
  expect(closeTerminal).toHaveBeenCalledWith('term-test');
});
test('focus returns to the opener when the wizard closes', async () => {
  render(<button>opener</button>);
  button('opener').focus();
  const view = render(wizard());
  expect(document.activeElement).not.toBe(button('opener'));
  view.unmount();
  await waitFor(() => expect(document.activeElement).toBe(button('opener')));
});
test('escape inside an inline terminal reaches the terminal, not the wizard', async () => {
  const onClose = vi.fn();
  render(<SetupWizard settings={DEFAULT_SETTINGS} onFinish={finish} onClose={onClose} />);
  fireEvent.click(button('Next'));
  await screen.findByText('Signed in');
  fireEvent.click(button('Sign in'));
  const term = await screen.findByText('term-test');
  expect(fireEvent.keyDown(term, { key: 'Escape' })).toBe(true);
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledOnce();
});
test('run setup again starts from the saved enabled providers', async () => {
  const settings = { ...DEFAULT_SETTINGS, enabledProviders: { claude: false, codex: true, agy: false } };
  render(<SetupWizard settings={settings} onFinish={finish} onClose={vi.fn()} />);
  fireEvent.click(button('Next'));
  await screen.findByText('Signed in');
  expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Use Claude' }).checked).toBe(false);
  expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Use Codex' }).checked).toBe(true);
  fireEvent.click(button('Next'));
  fireEvent.click(button('Finish'));
  expect(finish).toHaveBeenCalledWith({ enabledProviders: settings.enabledProviders });
});
test('failed detection shows the error on welcome and skip keeps the saved providers', async () => {
  vi.mocked(detectSetup).mockRejectedValueOnce(new Error('setup-unavailable'));
  const settings = { ...DEFAULT_SETTINGS, enabledProviders: { claude: true, codex: false, agy: true } };
  render(<SetupWizard settings={settings} onFinish={finish} />);
  expect(await screen.findByText('Provider check is not available.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  fireEvent.click(button('Skip setup'));
  expect(finish).toHaveBeenCalledWith({ enabledProviders: settings.enabledProviders });
});
test('timeout has its own message', async () => {
  vi.mocked(detectSetup).mockRejectedValueOnce(new Error('timeout'));
  render(wizard());
  expect(await screen.findByText('Provider check timed out.')).toBeTruthy();
});
test('initial check can be cancelled and retried', async () => {
  vi.mocked(detectSetup).mockReturnValueOnce(new Promise(() => {}));
  render(wizard());
  fireEvent.click(button('Next'));
  expect(button('Next').hasAttribute('disabled')).toBe(true);
  fireEvent.click(button('Cancel'));
  expect(await screen.findByText('Provider check cancelled.')).toBeTruthy();
  expect(button('Skip setup').hasAttribute('disabled')).toBe(false);
  fireEvent.click(button('Retry'));
  expect(await screen.findByText('Signed in')).toBeTruthy();
});
test('background re-check keeps rows and does not lock Next or Skip', async () => {
  await providers();
  vi.mocked(detectSetup).mockReturnValueOnce(new Promise(() => {}));
  fireEvent.click(button('Re-check'));
  expect(await screen.findByText('Re-checking providers…')).toBeTruthy();
  expect(screen.getByText('Signed in')).toBeTruthy();
  expect(button('Next').hasAttribute('disabled')).toBe(false);
  expect(button('Skip setup').hasAttribute('disabled')).toBe(false);
});
