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
