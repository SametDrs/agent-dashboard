import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { request } from '../coreStore';
import { Composer } from './Composer';
import { controlledSession } from './testSession';

vi.mock('../coreStore', () => ({
  send: vi.fn(),
  request: vi.fn(async () => ({ type: 'ctlReply', requestId: 1, ok: true })),
}));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

test('Enter sends ctlSend, Shift+Enter does not', async () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(box, { target: { value: 'hello' } });
  fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
  expect(request).not.toHaveBeenCalled();
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(request).toHaveBeenCalledWith({ type: 'ctlSend', sessionId: 'c1', text: 'hello' });
  await waitFor(() => expect(box.value).toBe(''));
});

test('an empty message is not sent', () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  expect(request).not.toHaveBeenCalled();
});

test('bypass needs confirmation', () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  fireEvent.change(screen.getByLabelText('Permissions'), { target: { value: 'bypass' } });
  expect(request).not.toHaveBeenCalled();
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(request).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Permissions'), { target: { value: 'bypass' } });
  fireEvent.click(screen.getByRole('button', { name: 'Turn on full auto' }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlSet', sessionId: 'c1', permissionMode: 'bypass' });
});

test('model and effort changes send ctlSet', () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'opus' } });
  expect(request).toHaveBeenCalledWith({ type: 'ctlSet', sessionId: 'c1', model: 'opus' });
  fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'low' } });
  expect(request).toHaveBeenCalledWith({ type: 'ctlSet', sessionId: 'c1', effort: 'low' });
});

test('Stop visible only while running or waiting', () => {
  const { rerender } = render(<Composer session={controlledSession({ status: 'idle' })} onSettings={() => {}} />);
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  rerender(<Composer session={controlledSession({ status: 'running' })} onSettings={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlInterrupt', sessionId: 'c1' });
  rerender(<Composer session={controlledSession({ status: 'waiting' })} onSettings={() => {}} />);
  expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();
});

test('Restart on error, End session in the menu, errors are shown', async () => {
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' });
  const { rerender } = render(<Composer session={controlledSession({ status: 'error' })} onSettings={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlRestart', sessionId: 'c1' });
  await screen.findByRole('alert');
  rerender(<Composer session={controlledSession()} onSettings={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'End session' }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlEnd', sessionId: 'c1' });
});

test('after a timeout the text is not restored (it may have been sent)', async () => {
  vi.mocked(request).mockRejectedValueOnce(new Error('timeout'));
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(box, { target: { value: 'hello' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  expect(box.value).toBe('');
});

test('a refused send restores the text', async () => {
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' });
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(box, { target: { value: 'hello' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  await waitFor(() => expect(box.value).toBe('hello'));
});

test('a message over the core limit cannot be sent', () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(box, { target: { value: 'x'.repeat(200_001) } });
  expect(screen.getByRole('alert').textContent).toContain('200000');
  expect(screen.getByRole('button', { name: 'Send' }).hasAttribute('disabled')).toBe(true);
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(request).not.toHaveBeenCalled();
});

test('effort hidden when provider has none', () => {
  render(<Composer session={controlledSession({ provider: 'agy', efforts: [], effort: null })} onSettings={() => {}} />);
  expect(screen.queryByLabelText('Effort')).toBeNull();
  expect(screen.getByText('Effort not available for agy')).toBeTruthy();
});

test('codex disables acceptEdits', () => {
  const codex = controlledSession({
    provider: 'codex',
    capabilities: { permissionModes: ['ask', 'bypass'], liveModel: true, liveEffort: true, livePermissionMode: true, allowSession: true, chooseSessionId: false },
  });
  render(<Composer session={codex} onSettings={() => {}} />);
  const select = screen.getByLabelText<HTMLSelectElement>('Permissions');
  const acceptEdits = select.querySelector<HTMLOptionElement>('option[value="acceptEdits"]')!;
  const plan = select.querySelector<HTMLOptionElement>('option[value="plan"]')!;
  const bypass = select.querySelector<HTMLOptionElement>('option[value="bypass"]')!;
  expect(acceptEdits.disabled).toBe(true);
  expect(acceptEdits.title).toBe('Not available for Codex');
  expect(plan.disabled).toBe(true);
  expect(bypass.disabled).toBe(false);
});
