import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { Workspace } from '@shared/types';
import { request } from '../coreStore';
import { WorkspaceBar } from './WorkspaceBar';

vi.mock('../coreStore', async importOriginal => ({
  ...await importOriginal<typeof import('../coreStore')>(),
  request: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const workspace: Workspace = { id: 'w1', name: 'Demo', path: '/work/demo', createdAt: 1, lastUsedAt: 1, archived: false };

function renderBar(onHistory = vi.fn()) {
  render(<WorkspaceBar workspaces={[workspace]} sessions={[]} connected workspaceId="w1" sessionId={null} sessionPanelMounted={false}
    onWorkspace={vi.fn()} onSession={vi.fn()} onNew={vi.fn()} onHistory={onHistory} />);
  return onHistory;
}

test('secondary workspace actions live in the workspace menu', async () => {
  vi.mocked(request).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: true, recentFolders: [] });
  const onHistory = renderBar();
  for (const name of ['Recent folders', 'History', 'Rename workspace', 'Archive workspace']) {
    expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByRole('menuitem', { name })).toBeNull();
  }
  const menuButton = screen.getByRole('button', { name: 'Workspace' });
  expect(menuButton.getAttribute('aria-haspopup')).toBe('menu');
  fireEvent.click(menuButton);
  expect(menuButton.getAttribute('aria-expanded')).toBe('true');
  const menu = screen.getByRole('menu', { name: 'Workspace' });
  expect(Array.from(menu.querySelectorAll('[role="menuitem"]'), item => item.textContent))
    .toEqual(['Recent folders', 'History', 'Rename workspace', 'Archive workspace']);
  fireEvent.click(screen.getByRole('menuitem', { name: 'History' }));
  expect(onHistory).toHaveBeenCalledOnce();
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(menuButton);
  fireEvent.click(menuButton);
  await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Recent folders' })); });
  expect(request).toHaveBeenCalledWith({ type: 'ctlWorkspaceRecent' });
  expect(screen.getByRole('group', { name: 'Recent folders' })).toBeTruthy();
});

test('focus stays on the menu button while an async menu action runs', async () => {
  let resolve!: (value: Awaited<ReturnType<typeof request>>) => void;
  vi.mocked(request).mockReturnValue(new Promise(done => { resolve = done; }));
  renderBar();
  const menuButton = screen.getByRole('button', { name: 'Workspace' });
  fireEvent.click(menuButton);
  const recent = screen.getByRole('menuitem', { name: 'Recent folders' });
  const rename = screen.getByRole('menuitem', { name: 'Rename workspace' });
  expect(recent.hasAttribute('aria-expanded')).toBe(false);
  expect(rename.hasAttribute('aria-expanded')).toBe(false);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Archive workspace' }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlWorkspaceArchive', workspaceId: 'w1' });
  expect(document.activeElement).toBe(menuButton);
  expect((menuButton as HTMLButtonElement).disabled).toBe(false);
  expect(menuButton.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(menuButton);
  expect(screen.queryByRole('menu')).toBeNull();
  await act(async () => { resolve({ type: 'ctlReply', requestId: 1, ok: true } as Awaited<ReturnType<typeof request>>); });
  expect(document.activeElement).toBe(menuButton);
  expect(menuButton.hasAttribute('aria-disabled')).toBe(false);
});

test('the menu closes when the bar becomes disabled or focus leaves it', () => {
  const props = { workspaces: [workspace], sessions: [], workspaceId: 'w1', sessionId: null, sessionPanelMounted: false,
    onWorkspace: vi.fn(), onSession: vi.fn(), onNew: vi.fn(), onHistory: vi.fn() };
  const view = render(<WorkspaceBar {...props} connected />);
  const menuButton = screen.getByRole('button', { name: 'Workspace' });
  fireEvent.keyDown(menuButton, { key: 'ArrowDown' });
  expect(screen.getByRole('menu')).toBeTruthy();
  view.rerender(<WorkspaceBar {...props} connected={false} />);
  expect(screen.queryByRole('menu')).toBeNull();
  view.rerender(<WorkspaceBar {...props} connected />);
  fireEvent.keyDown(menuButton, { key: 'ArrowDown' });
  const item = screen.getAllByRole('menuitem')[0];
  fireEvent.blur(item, { relatedTarget: screen.getByRole('button', { name: 'New session' }) });
  expect(screen.queryByRole('menu')).toBeNull();
});

test('workspace menu works from the keyboard', () => {
  renderBar();
  const menuButton = screen.getByRole('button', { name: 'Workspace' });
  fireEvent.keyDown(menuButton, { key: 'ArrowDown' });
  const items = screen.getAllByRole('menuitem');
  expect(document.activeElement).toBe(items[0]);
  fireEvent.keyDown(items[0], { key: 'ArrowDown' });
  expect(document.activeElement).toBe(items[1]);
  fireEvent.keyDown(items[1], { key: 'ArrowUp' });
  fireEvent.keyDown(items[0], { key: 'ArrowUp' });
  expect(document.activeElement).toBe(items[3]);
  fireEvent.keyDown(items[3], { key: 'Home' });
  expect(document.activeElement).toBe(items[0]);
  fireEvent.keyDown(items[0], { key: 'End' });
  expect(document.activeElement).toBe(items[3]);
  fireEvent.keyDown(items[3], { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(menuButton);
  fireEvent.keyDown(menuButton, { key: 'ArrowUp' });
  expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[3]);
  fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.click(menuButton);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rename workspace' }));
  expect(screen.getByRole('form', { name: 'Rename workspace' })).toBeTruthy();
});

test('add workspace and new session stay visible', () => {
  renderBar();
  expect(screen.getByRole('button', { name: 'Add workspace' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'New session' })).toBeTruthy();
});
