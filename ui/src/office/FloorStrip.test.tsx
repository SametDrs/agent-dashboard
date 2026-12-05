// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { FloorStrip } from './FloorStrip';

afterEach(cleanup);

test('strip lists open workspaces in order with running count and approval badge', () => {
  const onPick = vi.fn();
  render(<FloorStrip floors={[
    { id: 'studio', name: 'Studio', running: 0, approvals: 0 },
    { id: 'lab', name: 'Science Lab', running: 2, approvals: 1 },
  ]} currentId="studio" onPick={onPick} />);
  const [studio, lab] = within(screen.getByRole('navigation', { name: 'Office floors' })).getAllByRole('button');
  expect(studio.getAttribute('aria-current')).toBe('true');
  expect(studio.getAttribute('aria-label')).toMatch(/^Studio/);
  expect(within(studio).getByText('0 running')).toBeTruthy();
  expect(lab.getAttribute('aria-current')).toBeNull();
  expect(within(lab).getByText('2 running')).toBeTruthy();
  expect(within(lab).getByText('1 approval')).toBeTruthy();
  fireEvent.click(lab);
  expect(onPick).toHaveBeenCalledExactlyOnceWith('lab');
});

test('approval badge has a full text label and a hidden count for the compact strip', () => {
  render(<FloorStrip floors={[{ id: 'lab', name: 'Science Lab', running: 0, approvals: 3 }]} currentId="lab" onPick={vi.fn()} />);
  const button = screen.getByRole('button', { name: 'Science Lab, 0 running, 3 approvals' });
  const badge = button.querySelector('.office-floor-badge')!;
  expect(badge.querySelector('.office-floor-badge-text')?.textContent).toBe('3 approvals');
  const count = badge.querySelector('.office-floor-badge-count')!;
  expect(count.textContent).toBe('3');
  expect(count.getAttribute('aria-hidden')).toBe('true');
});
