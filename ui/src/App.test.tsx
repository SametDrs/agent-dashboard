import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { Agent, Session } from '@shared/types';
import { App } from './App';
import { initialDashState, useCore } from './coreStore';

vi.mock('./coreStore', async importOriginal => ({
  ...await importOriginal<typeof import('./coreStore')>(),
  useCore: vi.fn(),
}));

const settings = { ...DEFAULT_SETTINGS, projectsRoot: 'C:/work/projects/' };

function session(project: string, cwd: string, overrides: Partial<Session> = {}): Session {
  return {
    id: `codex:${project}`, provider: 'codex', model: null, project, workspace: 'Workspace', cwd,
    startedAt: 1000, active: true, endedAt: null, contextPct: null, tokens: null, agentIds: [],
    ...overrides,
  };
}

function agent(task: string, cwd: string, sessionId: string | null): Agent {
  return {
    id: `codex:agent-${task}`, provider: 'codex', model: null, task, now: '', status: 'run',
    longToolCall: false, tokens: null, steps: 0, startedAt: 1000, lastEventAt: 1000, endedAt: null,
    sessionId, link: sessionId ? 'exact' : 'none', cwd, diff: { files: 0, added: 0, removed: 0 },
  };
}

afterEach(cleanup);

test('dashboard shortcuts ignore modifiers and open modal dialogs', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings });
  render(<App />);
  for (const modifier of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey']) {
    fireEvent.keyDown(document, { key: ',', [modifier]: true });
    expect(screen.queryByRole('dialog')).toBeNull();
  }

  fireEvent.keyDown(document, { key: ',' });
  fireEvent.click(screen.getByRole('button', { name: /Token usage/ }));
  const usage = screen.getByRole('dialog');
  fireEvent.keyDown(document, { key: ',' });
  expect(screen.getByRole('dialog')).toBe(usage);

  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('an empty projects folder means no filter', () => {
  const sample = session('Sample', 'D:/anywhere/else');
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, sessions: [sample], agents: [], settings: { ...DEFAULT_SETTINGS, projectsRoot: '' },
  });
  const { container } = render(<App />);
  expect(within(container.querySelector('#grid')!).getByText('Sample')).toBeTruthy();
});

test.each([
  ['C:/work/projects/tool', true],
  ['C:/work/projects', true],
  ['c:\\WORK\\PROJECTS\\Tool\\', true],
  ['C:/work/other/tool', false],
  ['C:/work/projects2/tool', false],
  ['C:/work/projects/../other', false],
  ['', false],
] as const)('shows project path %j in the sidebar, grid and counts when eligible', (cwd, visible) => {
  const sample = session('Sample', cwd);
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, sessions: [sample], agents: [agent('Linked', cwd, sample.id)], settings,
  });
  const { container } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  const grid = within(container.querySelector('#grid')!);

  expect(Boolean(sidebar.queryByText('Sample'))).toBe(visible);
  expect(Boolean(grid.queryByText('Sample'))).toBe(visible);
  expect(sidebar.getByText(visible ? '1 active · 1 agents' : '0 active · 0 agents')).toBeTruthy();
});

test('shows only active folder groups and uses workspace when cwd is missing', () => {
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, sessions: [
      session('Visible session', '', { workspace: 'C:/work/projects' }),
      session('Closed session', 'C:/work/projects/closed', { active: false, endedAt: Date.now() }),
    ],
  });
  const { container } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  const folder = sidebar.getByRole('button', { name: /📁 C:\/work\/projects/ });

  expect(sidebar.queryByRole('heading')).toBeNull();
  expect(sidebar.queryByText(/Bugün kapanan|Aktif oturumlar|Closed session/)).toBeNull();
  expect(sidebar.getByText('Visible session')).toBeTruthy();
  fireEvent.click(folder);
  expect(folder.getAttribute('aria-expanded')).toBe('false');
});

test('hides agents from filtered sessions and filters unmatched agents by their own cwd', () => {
  const inside = 'C:/work/projects/tool';
  const outside = 'C:/work/projects2/tool';
  const hidden = session('Hidden', outside);
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, sessions: [hidden], agents: [
      agent('Hidden linked agent', inside, hidden.id),
      agent('Hidden unmatched agent', outside, null),
      agent('Visible unmatched agent', inside, null),
    ],
  });
  const { container } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  const main = within(container.querySelector('main')!);

  expect(sidebar.getByText('1 active · 1 agents')).toBeTruthy();
  fireEvent.click(main.getByRole('button', { name: /Unmatched/ }));
  expect(main.getByText('Visible unmatched agent')).toBeTruthy();
  expect(main.queryByText(/Hidden .* agent/)).toBeNull();
});

test('app renders English when settings.language is missing or en', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings: { ...settings, language: 'en' } });
  const { unmount } = render(<App />);
  expect(screen.getByText('All sessions')).toBeTruthy();
  expect(document.documentElement.lang).toBe('en');
  unmount();
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings: null });
  render(<App />);
  expect(screen.getByText('All sessions')).toBeTruthy();
});

test('app renders Turkish when settings.language is tr', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings: { ...settings, language: 'tr' } });
  render(<App />);
  expect(screen.getByText('Tüm oturumlar')).toBeTruthy();
  expect(screen.queryByText('All sessions')).toBeNull();
  expect(document.documentElement.lang).toBe('tr');
});

function controlledWith(id: string, title: string, pending: { id: string; createdAt: number }[]) {
  return {
    id, provider: 'claude', nativeId: `n-${id}`, cwd: '/w', title, model: null, resolvedModel: null, effort: null,
    permissionMode: 'ask', status: 'waiting', live: true, models: [], efforts: [], costUsd: null, createdAt: 1, endedAt: null,
    capabilities: { permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'], liveModel: true, liveEffort: false, livePermissionMode: true, allowSession: true, chooseSessionId: true },
    tokens: null, contextWindow: null,
    pending: pending.map(p => ({ ...p, sessionId: id, tool: 'Bash', kind: 'tool', summary: `run ${p.id}`, detail: '', canAllowSession: false })),
  } as const;
}

test('pending badge counts approvals across sessions, shows over Settings and opens the oldest', () => {
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, connected: true, controlled: [
      controlledWith('c1', 'Newer', [{ id: 'p2', createdAt: 50 }, { id: 'p3', createdAt: 60 }]),
      controlledWith('c2', 'Older', [{ id: 'p1', createdAt: 10 }]),
    ] as never,
  });
  render(<App />);
  fireEvent.keyDown(document, { key: ',' });
  expect(screen.getByRole('dialog')).toBeTruthy();
  const badge = screen.getByRole('button', { name: '3 pending approvals' });
  fireEvent.click(badge);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('region', { name: 'Older' })).toBeTruthy();
  expect(screen.getByText('run p1')).toBeTruthy();
});

test('no badge without pending approvals', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings, connected: true, controlled: [controlledWith('c1', 'T', [])] as never });
  render(<App />);
  expect(screen.queryByRole('button', { name: /pending approval/ })).toBeNull();
  expect(document.title).not.toMatch(/^\(/);
});

test('document.title shows the count', () => {
  document.title = 'Agent Dashboard';
  const base = document.title;
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, connected: true,
    controlled: [controlledWith('c1', 'T', [{ id: 'p1', createdAt: 1 }, { id: 'p2', createdAt: 2 }])] as never,
  });
  const { unmount } = render(<App />);
  expect(document.title).toBe(`(2) ${base}`);
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings, connected: true, controlled: [controlledWith('c1', 'T', [])] as never });
  unmount();
  expect(document.title).toBe(base);
});
