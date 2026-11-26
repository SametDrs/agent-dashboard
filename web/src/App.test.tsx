import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { Agent, Session } from '@shared/types';
import { App } from './App';
import { initialDashState, useDash } from './ws';

vi.mock('./ws', async importOriginal => ({
  ...await importOriginal<typeof import('./ws')>(),
  useDash: vi.fn(),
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
  vi.mocked(useDash).mockReturnValue({ ...initialDashState, settings });
  render(<App />);
  for (const modifier of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey']) {
    fireEvent.keyDown(document, { key: 'm', [modifier]: true });
    fireEvent.keyDown(document, { key: ',', [modifier]: true });
    expect(screen.queryByLabelText('Mini mod')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  }

  fireEvent.keyDown(document, { key: ',' });
  fireEvent.click(screen.getByRole('button', { name: /Token kullanımı/ }));
  const usage = screen.getByRole('dialog');
  fireEvent.keyDown(document, { key: ',' });
  fireEvent.keyDown(document, { key: 'm' });
  expect(screen.getByRole('dialog')).toBe(usage);
  expect(screen.queryByLabelText('Mini mod')).toBeNull();

  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.keyDown(document, { key: 'm' });
  expect(screen.getByLabelText('Mini mod')).toBeTruthy();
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
  vi.mocked(useDash).mockReturnValue({
    ...initialDashState, sessions: [sample], agents: [agent('Linked', cwd, sample.id)], settings,
  });
  const { container } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  const grid = within(container.querySelector('#grid')!);

  expect(Boolean(sidebar.queryByText('Sample'))).toBe(visible);
  expect(Boolean(grid.queryByText('Sample'))).toBe(visible);
  expect(sidebar.getByText(visible ? '1 aktif · 1 ajan' : '0 aktif · 0 ajan')).toBeTruthy();
});

test('shows only active folder groups and uses workspace when cwd is missing', () => {
  vi.mocked(useDash).mockReturnValue({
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
  vi.mocked(useDash).mockReturnValue({
    ...initialDashState, settings, sessions: [hidden], agents: [
      agent('Hidden linked agent', inside, hidden.id),
      agent('Hidden unmatched agent', outside, null),
      agent('Visible unmatched agent', inside, null),
    ],
  });
  const { container } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  const main = within(container.querySelector('main')!);

  expect(sidebar.getByText('1 aktif · 1 ajan')).toBeTruthy();
  fireEvent.click(main.getByRole('button', { name: /Eşleşmeyen/ }));
  expect(main.getByText('Visible unmatched agent')).toBeTruthy();
  expect(main.queryByText(/Hidden .* agent/)).toBeNull();
});
