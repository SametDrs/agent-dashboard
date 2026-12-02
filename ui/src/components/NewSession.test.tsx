import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { ProviderInfo } from '@shared/types';
import { request } from '../coreStore';
import { NewSession } from './NewSession';

vi.mock('../coreStore', () => ({
  request: vi.fn(async () => ({ type: 'ctlReply', requestId: 1, ok: true, sessionId: 'c9' })),
}));

afterEach(() => { cleanup(); vi.clearAllMocks(); delete (window as { core?: unknown }).core; });

const providers: ProviderInfo[] = [
  {
    provider: 'claude', available: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    capabilities: { permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'], liveModel: true, liveEffort: false, livePermissionMode: true, allowSession: true, chooseSessionId: true },
  },
  {
    provider: 'codex', available: true, efforts: ['low', 'medium', 'high', 'xhigh'],
    capabilities: { permissionModes: ['ask', 'bypass'], liveModel: true, liveEffort: true, livePermissionMode: true, allowSession: true, chooseSessionId: false },
  },
  {
    provider: 'agy', available: true, efforts: ['low', 'medium', 'high', 'xhigh'],
    capabilities: { permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'], liveModel: true, liveEffort: true, livePermissionMode: true, allowSession: false, chooseSessionId: false },
  },
];

const props = { connected: true, providers, onClose: () => {}, onSettings: () => {} };

test('keeps the initial folder captured when the dialog opens', async () => {
  const onCreated = vi.fn();
  const { rerender } = render(<NewSession {...props} initialCwd="/work/first" onCreated={onCreated} />);
  const folder = screen.getByLabelText<HTMLInputElement>('Folder');
  expect(folder.value).toBe('/work/first');
  fireEvent.change(folder, { target: { value: '/work/edited' } });
  rerender(<NewSession {...props} initialCwd="/work/second" onCreated={onCreated} />);
  expect(folder.value).toBe('/work/edited');
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ type: 'ctlCreate', cwd: '/work/edited' }));
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith('c9'));
});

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

test('unavailable provider disabled with settings link', () => {
  const onSettings = vi.fn();
  const list = providers.map(p => (p.provider === 'codex' ? { ...p, available: false } : p));
  render(<NewSession {...props} providers={list} onSettings={onSettings} onCreated={() => {}} />);
  const codex = screen.getByRole<HTMLButtonElement>('button', { name: 'Codex' });
  expect(codex.disabled).toBe(true);
  expect(screen.getByText(/Not found — set the path in Settings/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
  expect(onSettings).toHaveBeenCalledTimes(1);
});

test('unsupported modes disabled', () => {
  render(<NewSession {...props} onCreated={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  const select = screen.getByLabelText<HTMLSelectElement>('Permissions');
  const acceptEdits = select.querySelector<HTMLOptionElement>('option[value="acceptEdits"]')!;
  const plan = select.querySelector<HTMLOptionElement>('option[value="plan"]')!;
  const ask = select.querySelector<HTMLOptionElement>('option[value="ask"]')!;
  expect(acceptEdits.disabled).toBe(true);
  expect(acceptEdits.title).toBe('Not available for Codex');
  expect(plan.disabled).toBe(true);
  expect(plan.title).toBe('Not available for Codex');
  expect(ask.disabled).toBe(false);
});

test('sends ctlCreate with provider', async () => {
  const onCreated = vi.fn();
  render(<NewSession {...props} onCreated={onCreated} />);
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  expect(screen.getByLabelText<HTMLInputElement>(/^Model/).getAttribute('list')).toBeNull();
  fireEvent.change(screen.getByLabelText(/^Folder/), { target: { value: 'C:/work/demo' } });
  fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'medium' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  expect(request).toHaveBeenCalledWith({
    type: 'ctlCreate', provider: 'codex', cwd: 'C:/work/demo', model: null, effort: 'medium', permissionMode: 'ask',
  });
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith('c9'));
});
