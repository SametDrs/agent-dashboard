import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import type { Agent } from '@shared/types';
import { AgentCard } from './AgentCard';

const agent: Agent = {
  id: 'claude:test', provider: 'claude', model: 'sonnet', task: 'Test', now: 'Edit', status: 'err',
  longToolCall: false, tokens: null, steps: 2, startedAt: 1000, lastEventAt: 3000, endedAt: 3000,
  sessionId: 'claude:main', link: 'exact', cwd: null, diff: { files: 2, added: 12, removed: 3 },
};

afterEach(cleanup);

test('shows missing tokens, the error tint, and the transcript diff totals', () => {
  const { container } = render(<AgentCard agent={agent} project="örnek" now={3000} />);
  expect(screen.getAllByText('—')).toHaveLength(3);
  expect(container.querySelector('.card.err')).toBeTruthy();
  expect(container.querySelector('.dchip')?.textContent).toBe('± 2 dosya +12 -3');
});

test('keeps the full text of truncated fields available on hover', () => {
  const task = 'LongTask'.repeat(50);
  const model = 'LongModel'.repeat(50);
  const now = 'LongToolCall'.repeat(50);
  const project = 'LongProject'.repeat(50);
  const cwd = `C:/work/projects/${project}`;
  render(<AgentCard agent={{ ...agent, task, model, now, cwd, longToolCall: true, link: 'heuristic',
    tokens: { input: 123456, output: 0, cache: 0 } }} project={project} now={3000} />);

  expect(screen.getByTitle(task).textContent).toBe(task);
  expect(screen.getByTitle(`claude · ${model}`).textContent).toContain(model);
  expect(screen.getByTitle(`${now} · uzun araç çağrısı`)).toBeTruthy();
  expect(screen.getByText(`${project} · 2 adım`).getAttribute('title')).toBe(`${project} · 2 adım\n${cwd}`);
  expect(screen.getByTitle('≈ eşleşme')).toBeTruthy();
  expect(screen.getByTitle('123456').textContent).toBe('123.5k');
  expect(screen.getByTitle('± 2 dosya +12 -3')).toBeTruthy();
});
