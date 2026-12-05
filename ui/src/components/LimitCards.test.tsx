import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { initialDashState, send } from '../coreStore';
import { LimitCards } from './LimitCards';

vi.mock('../coreStore', async importOriginal => ({
  ...await importOriginal<typeof import('../coreStore')>(),
  send: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const props = {
  limits: initialDashState.limits,
  now: 60 * 60_000,
  threshold: 80,
  agyIntervalMin: 15,
  connected: true,
  claudeActive: false,
  codexActive: false,
};

test('compact variant renders one stacked block per enabled provider', () => {
  render(<LimitCards {...props} variant="compact" enabledProviders={{ claude: true, codex: true, agy: false }} />);

  const limits = screen.getByRole('region', { name: 'Usage limits' });
  expect(limits.classList.contains('limits-compact')).toBe(true);
  const cards = Array.from(limits.children);
  expect(cards).toHaveLength(2);
  expect(within(cards[0] as HTMLElement).getByRole('heading', { name: 'Claude' })).toBeTruthy();
  expect(within(cards[1] as HTMLElement).getByRole('heading', { name: 'Codex' })).toBeTruthy();
  expect(within(limits).queryByRole('button', { name: 'Refresh' })).toBeNull();
});

test('compact variant shows no-data, stale and threshold states', () => {
  const limits = {
    ...props.limits,
    claude: {
      fiveHour: { usedPct: 80, resetsAt: props.now + 30 * 60_000 },
      weekly: { usedPct: 25, resetsAt: null },
      updatedAt: props.now - 5 * 60_000,
    },
    agy: { ...props.limits.agy, geminiFiveHour: { usedPct: 10, resetsAt: null } },
  };
  render(<LimitCards {...props} limits={limits} variant="compact" />);

  const block = within(screen.getByRole('region', { name: 'Usage limits' }));
  expect(block.getByText('No data yet').closest('.lim')?.classList.contains('codex')).toBe(true);
  const thresholdRow = block.getByText('80%').closest('.row')!;
  expect(thresholdRow.getAttribute('title')).toContain('Resets in 30m');
  expect(thresholdRow.getAttribute('title')).toContain('source: Claude statusline · last update: 5 min ago');
  expect(thresholdRow.querySelector<HTMLElement>('.bar > div')?.style.background).toBe('var(--color-warning)');
  const weeklyRow = block.getByText('25%').closest('.row')!;
  expect(weeklyRow.getAttribute('title')).toContain('Resets in —');
  expect(weeklyRow.querySelector<HTMLElement>('.bar > div')?.style.background).toBe('var(--color-claude)');
  expect(block.queryByText('30m')).toBeNull();

  fireEvent.click(block.getByRole('button', { name: 'Refresh' }));
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'refreshAgy' });
});

test('provider without data shows an empty state', () => {
  render(<LimitCards {...props} variant="compact" enabledProviders={{ claude: false, codex: true, agy: false }} />);
  const empty = screen.getByText('No data yet').closest('.state-empty');
  expect(empty?.classList.contains('compact')).toBe(true);
  expect(empty?.getAttribute('role')).toBe('status');
});
