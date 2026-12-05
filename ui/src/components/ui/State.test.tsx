// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { EmptyState, ErrorNote } from './State';

afterEach(cleanup);

test('EmptyState renders title, hint and action as a status', () => {
  const view = render(<EmptyState title="Nothing here" hint="Start a session" action={<button type="button">Go</button>} compact live />);
  const status = screen.getByRole('status');
  expect(view.container.firstElementChild?.className).toBe('state-empty compact');
  expect(status.textContent).toContain('Nothing here');
  expect(status.textContent).toContain('Start a session');
  expect(screen.getByRole('button', { name: 'Go' })).toBeTruthy();
  cleanup();
  render(<EmptyState title="Only title" live />);
  expect(screen.getByRole('status').className).toBe('state-empty');
  expect(screen.getByRole('status').querySelector('.state-hint')).toBeNull();
});

test('a live EmptyState keeps its action outside the live region', () => {
  const { container } = render(<EmptyState title="Empty" hint="Hint" action={<button type="button">Reset</button>} live />);
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('EmptyHint');
  expect(screen.getByRole('button', { name: 'Reset' }).closest('[role="status"]')).toBeNull();
  expect(container.firstElementChild?.className).toBe('state-empty');
});

test('static EmptyState is not a live region', () => {
  const { container } = render(<EmptyState title="Static placeholder" />);
  expect(screen.queryByRole('status')).toBeNull();
  expect(container.querySelector('.state-empty')?.textContent).toBe('Static placeholder');
});

test('ErrorNote requires retryLabel together with onRetry', () => {
  // @ts-expect-error onRetry without retryLabel would render an unnamed button
  render(<ErrorNote onRetry={() => undefined}>Broken</ErrorNote>);
});

test('ErrorNote is an alert and calls onRetry', () => {
  const onRetry = vi.fn();
  render(<ErrorNote onRetry={onRetry} retryLabel="Try again">Load failed</ErrorNote>);
  const alert = screen.getByRole('alert');
  expect(alert.className).toBe('state-error');
  expect(alert.textContent).toContain('Load failed');
  const button = screen.getByRole('button', { name: 'Try again' });
  expect(button.className).toBe('btn sm');
  fireEvent.click(button);
  expect(onRetry).toHaveBeenCalledTimes(1);
});

test('ErrorNote without onRetry has no button', () => {
  render(<ErrorNote>Broken</ErrorNote>);
  expect(screen.getByRole('alert').textContent).toBe('Broken');
  expect(screen.queryByRole('button')).toBeNull();
});
