import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { RoleView } from '@shared/types';
import { DEFAULT_SOUND } from '../sound';
import { request, send } from '../coreStore';
import { LanguageContext } from '../i18n';
import { Settings } from './Settings';
import { RoleLauncher } from './RoleLauncher';
import { WorkspaceWorktreeContext } from './RoleSettings';

vi.mock('../coreStore', () => ({ send: vi.fn(), request: vi.fn(async () => ({ type: 'ctlReply', requestId: 1, ok: true })) }));

const snapshot = { ...DEFAULT_SETTINGS, sidebarFolders: ['C:/original'] };
const props = { connected: true, sound: DEFAULT_SOUND, onSoundChange: vi.fn(), onClose: vi.fn(), onUsage: vi.fn() };
const activeRole: RoleView = { id: 'r1', name: 'editor', provider: 'claude', model: null, effort: null,
  instructions: '', allowedTools: null, permissionMode: 'ask', workingFolder: 'shared', appearanceId: null, inactiveReason: null };

test('run setup again opens setup without resetting onboardingDone', () => {
  const onSetup = vi.fn();
  render(<Settings {...props} settings={{ ...snapshot, onboardingDone: true }} onSetup={onSetup} />);
  fireEvent.click(screen.getByRole('button', { name: 'Run setup again' }));
  expect(onSetup).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

function typeFolder(value: string) {
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Folder path' });
  fireEvent.change(input, { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
}

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

test('settings adds, types and removes sidebar folders', async () => {
  const pickFolder = vi.fn().mockResolvedValue('D:/picked');
  vi.stubGlobal('core', { pickFolder });
  const empty = { ...DEFAULT_SETTINGS, sidebarFolders: [] };
  const view = render(<Settings {...props} settings={empty} />);
  expect(screen.getByText('Sidebar folders')).toBeTruthy();
  expect(screen.getByText(/uses open workspace folders/)).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add folder' })));
  expect(pickFolder).toHaveBeenCalledOnce();
  expect(send).toHaveBeenLastCalledWith({ type: 'settings', settings: { ...empty, sidebarFolders: ['D:/picked'] } });

  typeFolder('relative/path');
  expect(screen.getByRole('alert').textContent).toMatch(/absolute folder path/);
  expect(send).toHaveBeenCalledTimes(1);
  typeFolder('  C:/typed  ');
  expect(screen.queryByRole('alert')).toBeNull();
  const saved = { ...empty, sidebarFolders: ['D:/picked', 'C:/typed'], language: 'tr' as const };
  expect(send).toHaveBeenLastCalledWith({ type: 'settings', settings: { ...saved, language: 'en' } });

  view.rerender(<Settings {...props} settings={{ ...saved, language: 'en' }} />);
  view.rerender(<LanguageContext.Provider value="tr"><Settings {...props} settings={saved} /></LanguageContext.Provider>);
  expect(screen.getByText('Kenar çubuğu klasörleri')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Klasör ekle' })).toBeTruthy();
  expect(screen.getByRole('textbox', { name: 'Klasör yolu' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Kaldır: D:/picked' }));
  expect(screen.queryByText('D:/picked')).toBeNull();
  expect(screen.getByText('C:/typed')).toBeTruthy();
  expect(send).toHaveBeenLastCalledWith({ type: 'settings', settings: { ...saved, sidebarFolders: ['C:/typed'] } });
});

test.each([
  ['/repo/a\\b', '/repo/a/b'],
  ['\\\\server\\\\share\\repo'],
  ['///tmp/project'],
])('accepts distinct typed sidebar folders starting with %j', (...folders) => {
  const empty = { ...DEFAULT_SETTINGS, sidebarFolders: [] };
  render(<Settings {...props} settings={empty} />);
  for (const folder of folders) typeFolder(folder);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(send).toHaveBeenLastCalledWith({ type: 'settings', settings: { ...empty, sidebarFolders: folders } });
});

test.each([['en', 'Add folder'], ['tr', 'Klasör ekle']] as const)(
  'keeps the %s folder picker label on one line', (language, label) => {
    render(<LanguageContext.Provider value={language}><Settings {...props} settings={snapshot} /></LanguageContext.Provider>);
    expect(getComputedStyle(screen.getByRole('button', { name: label })).whiteSpace).toBe('nowrap');
  },
);

test('worktree hint needs a checkout context', () => {
  const roles: RoleView[] = [activeRole, { ...activeRole, id: 'r2', name: 'coder', workingFolder: 'worktree' }];
  const hint = 'Separate worktrees require a Git checkout with a commit.';
  const view = render(<Settings {...props} settings={snapshot} roles={roles} />);
  expect(screen.queryByText(hint)).toBeNull();

  view.rerender(<WorkspaceWorktreeContext.Provider value={false}>
    <Settings {...props} settings={snapshot} roles={roles} />
  </WorkspaceWorktreeContext.Provider>);
  const coder = screen.getByRole('button', { name: 'Edit coder' }).closest('li')!;
  expect(within(coder).getByText(hint)).toBeTruthy();
  expect(screen.getAllByText(hint)).toHaveLength(1);

  view.rerender(<WorkspaceWorktreeContext.Provider value={true}>
    <Settings {...props} settings={snapshot} roles={roles} />
  </WorkspaceWorktreeContext.Provider>);
  expect(screen.queryByText(hint)).toBeNull();
});

test.each([
  ['missing', 'This role no longer exists.'],
  ['inactive', 'Provider is disabled.'],
])('role launcher keeps a %s role local and requires a nonblank task', (name, message) => {
  render(<RoleLauncher sessionId="c1" roles={[activeRole, { ...activeRole, id: 'r2', name: 'inactive', inactiveReason: 'provider-disabled' }]}
    name={name} initialTask="Update docs" onClose={() => {}} />);
  expect(screen.getByRole('alert').textContent).toBe(message);
  expect(screen.queryByRole('option', { name: /inactive/ })).toBeNull();
  fireEvent.change(screen.getByRole('combobox', { name: 'Role' }), { target: { value: activeRole.id } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Task' }), { target: { value: '   ' } });
  const start = screen.getByRole<HTMLButtonElement>('button', { name: 'Start agent' });
  expect(start.disabled).toBe(true);
  fireEvent.submit(start.closest('form')!);
  expect(request).not.toHaveBeenCalled();
});

test('creating a role trims optional fields and requires confirmation to select full auto', async () => {
  const { container } = render(<Settings {...props} settings={snapshot} />);
  fireEvent.click(screen.getByRole('button', { name: 'New role' }));
  fireEvent.change(screen.getByLabelText('Role name'), { target: { value: ' editor ' } });
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: '   ' } });
  fireEvent.change(screen.getByLabelText('Appearance'), { target: { value: '   ' } });
  const permissions = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Permissions' });
  permissions.focus();
  fireEvent.change(permissions, { target: { value: 'bypass' } });
  expect(container.hasAttribute('inert')).toBe(true);
  const confirmation = within(screen.getByRole('alertdialog'));
  const cancel = confirmation.getByRole('button', { name: 'Cancel' });
  const confirm = confirmation.getByRole('button', { name: 'Turn on full auto' });
  expect(document.activeElement).toBe(cancel);
  fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(confirm);
  fireEvent.keyDown(confirm, { key: 'Tab' });
  expect(document.activeElement).toBe(cancel);
  fireEvent.keyDown(cancel, { key: 'Escape' });
  expect(permissions.value).toBe('ask');
  expect(document.activeElement).toBe(permissions);
  expect(container.hasAttribute('inert')).toBe(false);
  fireEvent.change(permissions, { target: { value: 'bypass' } });
  fireEvent.click(screen.getByRole('button', { name: 'Turn on full auto' }));
  expect(request).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save role' })); });
  const { id, inactiveReason, ...role } = activeRole;
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlRoleSave', id: null, role: { ...role, permissionMode: 'bypass' } });
});

test.each([
  ['Role name', 'a'.repeat(65)], ['Model', '\0'], ['Model', '-flag'], ['Model', 'x'.repeat(257)],
  ['Effort', '\0'], ['Effort', 'x'.repeat(33)], ['Appearance', '\0'], ['Appearance', 'x'.repeat(65)],
  ['Instructions', '\0'], ['Instructions', 'x'.repeat(8001)], ['Allowed tools (one per line)', 'Read\0'],
  ['Allowed tools (one per line)', 'x'.repeat(81)], ['Allowed tools (one per line)', 'Read\n'.repeat(33)],
])('role editor rejects invalid %s before sending', (label, value) => {
  render(<Settings {...props} settings={snapshot} roles={[activeRole]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit editor' }));
  if (label.startsWith('Allowed tools')) fireEvent.click(screen.getByRole('checkbox', { name: 'Restrict tools' }));
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Save role' }));
  expect(screen.getByRole('alert').textContent).toBe('The request was rejected as invalid.');
  expect(request).not.toHaveBeenCalled();
});

test('deleting a role uses a separate confirmation and locks the editor', async () => {
  render(<Settings {...props} settings={snapshot} roles={[activeRole]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit editor' }));
  const remove = screen.getByRole('button', { name: 'Delete role' });
  fireEvent.click(remove);
  fireEvent.click(remove);
  expect(request).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('editor');
  expect(screen.getByLabelText('Role name').closest('fieldset')?.disabled).toBe(true);
  const cancel = screen.getByRole('button', { name: 'Cancel' });
  expect(document.activeElement).toBe(cancel);
  fireEvent.click(cancel);
  expect(screen.getByLabelText('Role name').closest('fieldset')?.disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Delete role' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm deletion' })); });
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlRoleDelete', id: activeRole.id });
});

test('persists rapid provider toggles and the child agent settings', () => {
  const view = render(<Settings {...props} settings={snapshot} />);
  const claude = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Enable Claude' });
  const codex = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Enable Codex' });
  act(() => { claude.click(); codex.click(); });
  const native = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Allow provider-native subagents' });
  fireEvent.click(native);
  const mode = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Spawn approval policy' });
  fireEvent.change(mode, { target: { value: 'always' } });
  const limit = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Concurrent agent limit' });
  fireEvent.change(limit, { target: { value: '12' } });
  fireEvent.blur(limit);
  const saved = { ...snapshot, enabledProviders: { ...snapshot.enabledProviders, claude: false, codex: false },
    nativeSubagents: !snapshot.nativeSubagents, spawnApprovalMode: 'always' as const, concurrentAgentLimit: 12 };
  expect(send).toHaveBeenLastCalledWith({ type: 'settings', settings: saved });
  view.rerender(<Settings {...props} settings={saved} />);
  expect([claude.checked, codex.checked, native.checked, mode.value, limit.valueAsNumber]).toEqual([false, false, saved.nativeSubagents, 'always', 12]);
});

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

test('keeps a matching sidebar folder echo after newer settings arrive', () => {
  vi.useFakeTimers();
  const { rerender } = render(<Settings {...props} settings={snapshot} />);
  typeFolder('  C:/next  ');
  const echoed = { ...snapshot, sidebarFolders: ['C:/original', 'C:/next'] };
  expect(send).toHaveBeenCalledWith({ type: 'settings', settings: echoed });
  rerender(<Settings {...props} settings={echoed} />);
  rerender(<Settings {...props} settings={{ ...echoed, stuckMinutes: 10 }} />);
  expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Stuck time' }).valueAsNumber).toBe(10);
  act(() => vi.advanceTimersByTime(3000));
  expect(screen.getByText('C:/next')).toBeTruthy();
});

test('restores the latest snapshot when an optimistic update receives no matching echo', () => {
  vi.useFakeTimers();
  const { rerender } = render(<Settings {...props} settings={snapshot} />);
  typeFolder('C:/pending');
  const latest = { ...snapshot, sidebarFolders: ['C:/server'] };
  rerender(<Settings {...props} settings={latest} />);
  act(() => vi.advanceTimersByTime(2999));
  expect(screen.getByText('C:/pending')).toBeTruthy();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByText('C:/pending')).toBeNull();
  expect(screen.getByText('C:/server')).toBeTruthy();
});

test('the language select sends settings.language', () => {
  render(<Settings {...props} settings={snapshot} />);
  fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'tr' } });
  expect(send).toHaveBeenCalledWith({ type: 'settings', settings: { ...snapshot, language: 'tr' } });
});

test('theme select saves the chosen theme', () => {
  render(<Settings {...props} settings={snapshot} />);
  fireEvent.change(screen.getByRole('combobox', { name: 'Theme' }), { target: { value: 'light' } });
  expect(send).toHaveBeenLastCalledWith({ type: 'settings', settings: { ...snapshot, theme: 'light' } });
  fireEvent.change(screen.getByRole('combobox', { name: 'Theme' }), { target: { value: 'system' } });
  expect(send).toHaveBeenLastCalledWith({ type: 'settings', settings: { ...snapshot, theme: 'system' } });
});

test('theme select shows the current value', () => {
  const view = render(<Settings {...props} settings={{ ...snapshot, theme: 'dark' }} />);
  const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Theme' });
  expect(select.value).toBe('dark');
  // Named by its <label htmlFor>, not by a duplicate aria-label.
  expect(select.hasAttribute('aria-label')).toBe(false);
  expect([...select.options].map(option => option.textContent)).toEqual(['System', 'Dark', 'Light']);
  view.rerender(<Settings {...props} settings={{ ...snapshot, theme: 'light' }} />);
  expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Theme' }).value).toBe('light');
  // The Appearance section sits above Language.
  const headings = screen.getAllByRole('heading', { level: 5 }).map(h => h.textContent);
  expect(headings.indexOf('Appearance')).toBeLessThan(headings.indexOf('Language'));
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

test('removing the last sidebar folder commits an empty list', () => {
  render(<Settings {...props} settings={snapshot} />);
  fireEvent.click(screen.getByRole('button', { name: 'Remove: C:/original' }));
  expect(send).toHaveBeenCalledWith({ type: 'settings', settings: { ...snapshot, sidebarFolders: [] } });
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

test('notification switches save settings', () => {
  render(<Settings {...props} settings={snapshot} />);
  expect(screen.getAllByText('Shown while the window is in the background.').length).toBeGreaterThan(0);
  const approvals = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Approvals' });
  expect(approvals.checked).toBe(true);
  fireEvent.click(approvals);
  expect(send).toHaveBeenLastCalledWith({ type: 'settings', settings: { ...snapshot, notifications: { ...snapshot.notifications, approval: false } } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Stuck agents' }));
  expect(send).toHaveBeenLastCalledWith({ type: 'settings', settings: { ...snapshot, notifications: { ...snapshot.notifications, approval: false, stuck: false } } });
  for (const name of ['Subagent finished', 'Subagent failed']) expect(screen.getByRole('checkbox', { name })).toBeTruthy();
});

test('bridge switch does not flicker off while installing', () => {
  const view = render(<Settings {...props} settings={snapshot} />);
  const bridge = () => screen.getByRole<HTMLInputElement>('checkbox', { name: 'Claude statusline bridge' });
  fireEvent.click(bridge());
  fireEvent.click(screen.getByRole('button', { name: 'Enable bridge' }));
  // Core answers at once with the bridge still off; it turns on only after the install.
  view.rerender(<Settings {...props} settings={{ ...snapshot }} />);
  expect(bridge().checked).toBe(true);
  expect(bridge().getAttribute('aria-busy')).toBe('true');
  expect(screen.getByText('Installing…')).toBeTruthy();
  view.rerender(<Settings {...props} settings={{ ...snapshot, statuslineBridge: true }} />);
  expect(bridge().checked).toBe(true);
  expect(bridge().hasAttribute('aria-busy')).toBe(false);
  expect(screen.queryByText('Installing…')).toBeNull();
});

test('bridge error clears the pending state', () => {
  const view = render(<Settings {...props} settings={snapshot} />);
  const bridge = () => screen.getByRole<HTMLInputElement>('checkbox', { name: 'Claude statusline bridge' });
  fireEvent.click(bridge());
  fireEvent.click(screen.getByRole('button', { name: 'Enable bridge' }));
  view.rerender(<Settings {...props} settings={{ ...snapshot }} />);
  expect(bridge().checked).toBe(true);
  // A failed install is re-broadcast with the bridge off.
  view.rerender(<Settings {...props} settings={{ ...snapshot }} />);
  expect(bridge().checked).toBe(false);
  expect(bridge().hasAttribute('aria-busy')).toBe(false);
  expect(screen.queryByText('Installing…')).toBeNull();
});
