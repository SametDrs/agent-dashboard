import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { UsageChart } from './UsageChart';

const daily = Array.from({ length: 7 }, (_, i) => ({
  day: `2026-11-${20 + i}`, claude: 180_000 + i * 1000, codex: 20_000, agy: 60_000,
}));

afterEach(cleanup);

test('stacks seven groups in Claude, Codex, agy order with a rounded top', () => {
  const { container } = render(<UsageChart daily={daily} now={new Date(2026, 10, 26).getTime()} />);
  const groups = container.querySelectorAll('g[data-day]');
  expect(groups).toHaveLength(7);
  for (const group of groups) {
    const segments = Array.from(group.querySelectorAll('[data-provider]'));
    expect(segments.map(segment => segment.getAttribute('data-provider'))).toEqual(['claude', 'codex', 'agy']);
    expect(segments.map(segment => segment.tagName)).toEqual(['rect', 'rect', 'path']);
    const [bottom, middle] = segments;
    const gap = Number(bottom.getAttribute('y')) - Number(middle.getAttribute('y')) - Number(middle.getAttribute('height'));
    expect(gap).toBeCloseTo(2);
  }
});

test('shows the hovered total and toggles a table with daily totals', () => {
  const { container } = render(<UsageChart daily={daily} now={new Date(2026, 10, 26).getTime()} />);
  fireEvent.mouseMove(container.querySelector('.hit')!);
  expect(within(screen.getByRole('tooltip')).getByText('260k')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'table' }));
  const table = within(screen.getByRole('table'));
  expect(table.getByText('Total')).toBeTruthy();
  expect(table.getByText('260k')).toBeTruthy();
  expect(table.getByText('266k')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'chart' }));
  expect(screen.getByRole('img')).toBeTruthy();
});

test('two charts can show tooltips without duplicate IDs', () => {
  const now = new Date(2026, 10, 26).getTime();
  const { container } = render(<><UsageChart daily={daily} now={now} /><UsageChart daily={daily} now={now} /></>);
  for (const chart of container.querySelectorAll('svg')) fireEvent.mouseMove(chart.querySelector('.hit')!);
  expect(screen.getAllByRole('tooltip')).toHaveLength(2);
  const ids = Array.from(container.querySelectorAll('[id]'), element => element.id);
  expect(new Set(ids).size).toBe(ids.length);
});
