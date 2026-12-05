// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DockContext, type DockView } from '../../layout/DockContext';
import { TerminalPanel } from './TerminalPanel';
import type { TerminalView } from '@shared/types';
vi.mock('../term/TermView', () => ({ TermView: () => <div /> }));
const shell = (id: string): TerminalView => ({ id, title: id, cwd: '/w', workspaceId: 'w', kind: 'shell', provider: null,
  createdAt: 1, cols: 80, rows: 24, exited: false, exitCode: null });
const open = vi.fn(), close = vi.fn();
let terminal: DockView['terminal'];
const view = () => <DockContext.Provider value={{ terminal } as DockView}><TerminalPanel /></DockContext.Provider>;
const newButton = () => screen.getByRole('button', { name: 'New terminal' });
beforeEach(() => { vi.resetAllMocks(); terminal = { activeWorkspaceId: 'w', list: [], open, close }; });
afterEach(cleanup);
test('empty panel shows the empty state and New terminal', () => {
  render(view()); expect(screen.getByText('No terminals')).toBeDefined(); expect(newButton()).toBeDefined();
});
test('New terminal opens a shell in the active workspace', () => {
  open.mockResolvedValue({ ok: true, terminalId: 'one' }); render(view()); fireEvent.click(newButton());
  expect(open).toHaveBeenCalledWith({ kind: 'shell', workspaceId: 'w' }, { cols: 80, rows: 24 });
});
test('no workspace disables New terminal with a reason', () => {
  terminal.activeWorkspaceId = null; render(view()); expect((newButton() as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/select a workspace/i)).toBeDefined();
});
test('open failure shows the localized error', async () => {
  open.mockResolvedValue({ ok: false, error: 'terminal-unavailable' }); render(view()); fireEvent.click(newButton());
  expect((await screen.findByRole('alert')).textContent).toMatch(/terminal component.*load/i);
});
test('exited terminal shows its exit code', () => {
  terminal.list = [{ ...shell('one'), exited: true, exitCode: 9 }]; render(view());
  expect(screen.getByRole('tab').textContent).toMatch(/exited.*9/i);
});
test('close removes the tab', () => {
  terminal.list = [shell('one')]; const ui = render(view()); fireEvent.click(screen.getByRole('button', { name: /close.*one/i }));
  expect(close).toHaveBeenCalledWith('one'); terminal.list = []; ui.rerender(view()); expect(screen.queryByRole('tab')).toBeNull();
});
test('arrow keys move between tabs', () => {
  terminal.list = [shell('one'), shell('two')]; render(view());
  fireEvent.keyDown(screen.getByRole('tab', { name: 'one' }), { key: 'ArrowRight' });
  expect(screen.getByRole('tab', { name: 'two', selected: true })).toBe(document.activeElement);
});
