import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { RoleView } from '@shared/types';
import { DEFAULT_SOUND } from '../sound';
import { request, send } from '../coreStore';
import { LanguageContext } from '../i18n';
import { Settings } from './Settings';
import { RoleLauncher } from './RoleLauncher';

vi.mock('../coreStore', () => ({ send: vi.fn(), request: vi.fn(async () => ({ type: 'ctlReply', requestId: 1, ok: true })) }));

const snapshot = { ...DEFAULT_SETTINGS, projectsRoot: 'C:/original' };
const props = { connected: true, sound: DEFAULT_SOUND, onSoundChange: vi.fn(), onClose: vi.fn(), onUsage: vi.fn() };

function editRoot(value: string) {
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Projects folder' });
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
  return input;
}

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });

test('Settings shows disabled and unsupported roles without offering them for spawn', async () => {
  const input = { name: 'editor', provider: 'claude', model: 'sonnet', effort: 'high', instructions: 'Update docs',
    allowedTools: ['Read'], permissionMode: 'ask', workingFolder: 'shared', appearanceId: 'pixel' } as const;
  const disabled: RoleView = { ...input, allowedTools: ['Read'], id: 'r1', inactiveReason: 'provider-disabled' };
  const unsupported: RoleView = { ...disabled, id: 'r2', name: 'reviewer', inactiveReason: 'unsupported-role-policy' };
  const roles = [disabled, unsupported];
  const view = render(<Settings {...props} settings={snapshot} roles={roles} />);
  expect(screen.getByText('Provider is disabled.')).toBeTruthy();
  expect(screen.getByText('The provider cannot apply this role’s restrictions.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Edit editor' }));
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Model' }).value).toBe('sonnet');
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Appearance' }).value).toBe('pixel');
  fireEvent.change(screen.getByRole('textbox', { name: 'Instructions' }), { target: { value: 'Refresh docs' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save role' })); });
  expect(request).toHaveBeenCalledWith({ type: 'ctlRoleSave', id: 'r1', role: { ...input, instructions: 'Refresh docs' } });
  view.rerender(<LanguageContext.Provider value="tr"><Settings {...props} settings={snapshot} roles={roles} /></LanguageContext.Provider>);
  expect(screen.getByText('Sağlayıcı devre dışı.')).toBeTruthy();
  expect(screen.getByText('Sağlayıcı bu rolün kısıtlamalarını uygulayamıyor.')).toBeTruthy();
  view.unmount();
  render(<RoleLauncher sessionId="c1" roles={roles} onClose={() => {}} />);
  expect(within(screen.getByRole('dialog')).getByText('No active roles are available.')).toBeTruthy();
  expect(screen.queryByRole('option', { name: /editor|reviewer/ })).toBeNull();
});

test('sends the trimmed projects root and keeps its matching echo', () => {
  vi.useFakeTimers();
  const { rerender } = render(<Settings {...props} settings={snapshot} />);
  const input = editRoot('  C:/next  ');
  const echoed = { ...snapshot, projectsRoot: 'C:/next' };
  expect(send).toHaveBeenCalledWith({ type: 'settings', settings: echoed });
  rerender(<Settings {...props} settings={echoed} />);
  act(() => vi.advanceTimersByTime(3000));
  expect(input.value).toBe(echoed.projectsRoot);
});

test('restores the latest snapshot when an optimistic update receives no matching echo', () => {
  vi.useFakeTimers();
  const { rerender } = render(<Settings {...props} settings={snapshot} />);
  const input = editRoot('C:/pending');
  const latest = { ...snapshot, projectsRoot: 'C:/server' };
  rerender(<Settings {...props} settings={latest} />);
  act(() => vi.advanceTimersByTime(2999));
  expect(input.value).toBe('C:/pending');
  act(() => vi.advanceTimersByTime(1));
  expect(input.value).toBe(latest.projectsRoot);
});

test('the language select sends settings.language', () => {
  render(<Settings {...props} settings={snapshot} />);
  fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'tr' } });
  expect(send).toHaveBeenCalledWith({ type: 'settings', settings: { ...snapshot, language: 'tr' } });
});

test('bridge toggle is off by default', () => {
  render(<Settings {...props} settings={snapshot} />);
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Claude statusline bridge' }).checked).toBe(false);
});

test('turning the bridge on asks for confirmation and sends settings only after confirm', () => {
  render(<Settings {...props} settings={snapshot} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Claude statusline bridge' }));
  const dialog = screen.getByRole('alertdialog');
  expect(dialog.textContent).toContain('~/.claude/statusline.ps1');
  expect(dialog.textContent).toContain('statusline.ps1.bak');
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Enable bridge' }));
  expect(send).toHaveBeenCalledWith({ type: 'settings', settings: { ...snapshot, statuslineBridge: true } });
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

test('cancel leaves the bridge off and sends nothing', () => {
  render(<Settings {...props} settings={snapshot} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Claude statusline bridge' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(send).not.toHaveBeenCalled();
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Claude statusline bridge' }).checked).toBe(false);
});

test('turning the bridge off sends statuslineBridge:false without confirmation', () => {
  render(<Settings {...props} settings={{ ...snapshot, statuslineBridge: true }} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Claude statusline bridge' }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(send).toHaveBeenCalledWith({ type: 'settings', settings: { ...snapshot, statuslineBridge: false } });
});

test('an emptied projects root is committed to clear the filter', () => {
  render(<Settings {...props} settings={snapshot} />);
  editRoot('   ');
  expect(send).toHaveBeenCalledWith({ type: 'settings', settings: { ...snapshot, projectsRoot: '' } });
});

test('Escape with the bridge confirmation open closes only the confirmation', () => {
  const onEscape = vi.fn();
  document.addEventListener('keydown', onEscape);
  render(<Settings {...props} settings={snapshot} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Claude statusline bridge' }));
  fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
  document.removeEventListener('keydown', onEscape);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(onEscape).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
});

test('the bridge confirmation mentions where the bridge writes', () => {
  render(<Settings {...props} settings={snapshot} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Claude statusline bridge' }));
  expect(screen.getByRole('alertdialog').textContent).toContain('~/.claude/agent-dashboard/statusline/');
});

test('codexPath and agyPath inputs commit trimmed values', () => {
  render(<Settings {...props} settings={snapshot} />);
  const codexInput = screen.getByRole<HTMLInputElement>('textbox', { name: 'Codex CLI path' });
  fireEvent.change(codexInput, { target: { value: '  C:/bin/codex.exe  ' } });
  fireEvent.blur(codexInput);
  expect(send).toHaveBeenCalledWith({ type: 'settings', settings: { ...snapshot, codexPath: 'C:/bin/codex.exe' } });
  const agyInput = screen.getByRole<HTMLInputElement>('textbox', { name: 'agy CLI path' });
  fireEvent.change(agyInput, { target: { value: '  C:/bin/agy.exe  ' } });
  fireEvent.blur(agyInput);
  expect(send).toHaveBeenCalledWith({
    type: 'settings',
    settings: { ...snapshot, codexPath: 'C:/bin/codex.exe', agyPath: 'C:/bin/agy.exe' },
  });
});
