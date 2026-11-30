import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { request } from '../coreStore';
import { NewSession } from './NewSession';

vi.mock('../coreStore', () => ({
  request: vi.fn(async () => ({ type: 'ctlReply', requestId: 1, ok: true, sessionId: 'c9' })),
}));

afterEach(() => { cleanup(); vi.clearAllMocks(); delete (window as { core?: unknown }).core; });

const props = { connected: true, onClose: () => {}, onSettings: () => {} };

test('a model with a leading dash is rejected client-side', () => {
  render(<NewSession {...props} onCreated={() => {}} />);
  fireEvent.change(screen.getByLabelText(/^Folder/), { target: { value: 'C:/work/demo' } });
  fireEvent.change(screen.getByLabelText(/^Model/), { target: { value: '--evil' } });
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Start session' }).hasAttribute('disabled')).toBe(true);
  expect(request).not.toHaveBeenCalled();
});

test('does not call onCreated after the dialog unmounted', async () => {
  let resolve: (v: unknown) => void = () => {};
  vi.mocked(request).mockImplementationOnce(() => new Promise(r => { resolve = r; }) as never);
  const onCreated = vi.fn();
  const { unmount } = render(<NewSession {...props} onCreated={onCreated} />);
  fireEvent.change(screen.getByLabelText(/^Folder/), { target: { value: 'C:/work/demo' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  unmount();
  await act(async () => { resolve({ type: 'ctlReply', requestId: 1, ok: true, sessionId: 'c9' }); });
  expect(onCreated).not.toHaveBeenCalled();
});

test('Browse is disabled while a folder dialog is open', async () => {
  let resolve: (v: string | null) => void = () => {};
  (window as { core?: unknown }).core = { pickFolder: () => new Promise<string | null>(r => { resolve = r; }) };
  render(<NewSession {...props} onCreated={() => {}} />);
  const browse = screen.getByRole('button', { name: 'Browse…' });
  fireEvent.click(browse);
  await waitFor(() => expect(browse.hasAttribute('disabled')).toBe(true));
  await act(async () => { resolve('C:/picked'); });
  expect(browse.hasAttribute('disabled')).toBe(false);
  expect(screen.getByLabelText<HTMLInputElement>(/^Folder/).value).toBe('C:/picked');
});
