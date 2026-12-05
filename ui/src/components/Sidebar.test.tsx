import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Session } from '@shared/types';
import { initialDashState } from '../coreStore';
import { Sidebar } from './Sidebar';
import type { SessionEntry } from './SessionGrid';

vi.mock('../coreStore', async importOriginal => ({
  ...await importOriginal<typeof import('../coreStore')>(),
  send: vi.fn(),
}));

let narrow = false;
const original = window.matchMedia;
const listeners = new Set<() => void>();

beforeEach(() => {
  narrow = false;
  listeners.clear();
  window.matchMedia = vi.fn((query: string) => ({
    get matches() { return query === '(max-width: 900px)' ? narrow : false; }, media: query, onchange: null,
    addEventListener: vi.fn((_type: string, listener: () => void) => listeners.add(listener)),
    removeEventListener: vi.fn((_type: string, listener: () => void) => listeners.delete(listener)),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
});

function setNarrow(value: boolean) {
  narrow = value;
  act(() => { for (const listener of [...listeners]) listener(); });
}

afterEach(() => {
  cleanup();
  window.matchMedia = original;
});

const session = { id: 's1', provider: 'claude', model: 'model-a', project: 'demo', workspace: '/work/demo', startedAt: 1, contextPct: 10 } as unknown as Session;
const entry: SessionEntry = { session, agents: [] };
const limits = {
  limits: initialDashState.limits, now: 0, threshold: 80, agyIntervalMin: 5, connected: true,
  claudeActive: false, codexActive: false, enabledProviders: null,
};

function renderSidebar(pendingCount = 0) {
  const onPick = vi.fn();
  const onPending = vi.fn();
  render(<Sidebar active={[entry]} filter={{ source: 'none', folders: [] }} hidden={0} selected={null} connected limits={limits}
    onPick={onPick} onSettings={vi.fn()} showingChat={false} pendingCount={pendingCount} onPending={onPending} />);
  return { onPick, onPending };
}

test('narrow window shows the rail instead of the full sidebar', () => {
  narrow = true;
  renderSidebar();
  expect(screen.getByRole('button', { name: 'Sessions' }).getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('button', { name: /All sessions/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'demo · Claude' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy();
});

test('rail shows the pending approval count', () => {
  narrow = true;
  const { onPending } = renderSidebar(2);
  const badge = screen.getByRole('button', { name: '2 pending approvals' });
  expect(badge.textContent).toContain('2');
  fireEvent.click(badge);
  expect(onPending).toHaveBeenCalledOnce();
});

test('toggle opens the sidebar overlay', () => {
  narrow = true;
  const { onPick } = renderSidebar();
  const toggle = screen.getByRole('button', { name: 'Sessions' });
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  const all = screen.getByRole('button', { name: /All sessions/ });
  expect(all.closest('.side-overlay')).toBeTruthy();
  fireEvent.click(all);
  expect(onPick).toHaveBeenCalledWith(null);
  expect(screen.queryByRole('button', { name: /All sessions/ })).toBeNull();
});

test('Escape closes the sidebar overlay and returns focus', () => {
  narrow = true;
  renderSidebar();
  const toggle = screen.getByRole('button', { name: 'Sessions' });
  fireEvent.click(toggle);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('button', { name: /All sessions/ })).toBeNull();
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(toggle);
  fireEvent.click(toggle);
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('button', { name: /All sessions/ })).toBeNull();
  expect(document.activeElement).toBe(toggle);
});

test('widening the window closes the overlay, so narrowing again does not reopen it', () => {
  narrow = true;
  renderSidebar();
  fireEvent.click(screen.getByRole('button', { name: 'Sessions' }));
  expect(document.getElementById('sidebar-overlay')).toBeTruthy();
  setNarrow(false);
  setNarrow(true);
  expect(document.getElementById('sidebar-overlay')).toBeNull();
  expect(screen.getByRole('button', { name: 'Sessions' }).getAttribute('aria-expanded')).toBe('false');
});

test('overlay is a labelled modal region: Tab stays inside and the rail is inert', () => {
  narrow = true;
  renderSidebar(1);
  const toggle = screen.getByRole('button', { name: 'Sessions' });
  const rail = document.querySelector('.side-rail') as HTMLElement;
  expect(toggle.hasAttribute('aria-controls')).toBe(false);
  fireEvent.click(toggle);
  const dialog = screen.getByRole('dialog', { name: 'Sessions' });
  expect(dialog.getAttribute('aria-modal')).toBe('true');
  expect(toggle.getAttribute('aria-controls')).toBe(dialog.id);
  expect(rail.hasAttribute('inert')).toBe(true);
  const items = Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled),[tabindex="0"]'));
  const [first, last] = [items[0], items[items.length - 1]];
  expect(document.activeElement).toBe(first);
  last.focus();
  fireEvent.keyDown(last, { key: 'Tab' });
  expect(document.activeElement).toBe(first);
  fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(last);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(rail.hasAttribute('inert')).toBe(false);
  expect(toggle.hasAttribute('aria-controls')).toBe(false);
  expect(document.activeElement).toBe(toggle);
});

test('wide window shows the full sidebar without a toggle', () => {
  renderSidebar();
  expect(screen.getByRole('button', { name: /All sessions/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Sessions' })).toBeNull();
});
