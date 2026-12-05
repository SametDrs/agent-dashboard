import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { PendingApproval, ProviderInfo } from '@shared/types';
import { ApprovalCard } from './ApprovalCard';
import { NewSession } from './NewSession';
import { request } from '../coreStore';

vi.mock('../coreStore', () => ({
  request: vi.fn(async () => ({ type: 'ctlReply', requestId: 1, ok: true, sessionId: 'created' })),
}));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const approval = {
  id: 'approval', sessionId: 'session', canAllowSession: false, createdAt: 1,
};

test('secret input masks the answer and preserves its whitespace', () => {
  render(<ApprovalCard approval={{
    ...approval, kind: 'question', tool: 'requestUserInput', detail: '', summary: '',
    questions: [
      { id: 'secret', question: 'Enter the secret', header: null, allowOther: true, multiSelect: false, options: [], secret: true },
      { id: 'note', question: 'Enter a note', header: null, allowOther: true, multiSelect: false, options: [] },
    ],
  }} />);
  const [secret, note] = screen.getAllByLabelText<HTMLInputElement>('Other');
  expect(secret.type).toBe('password');
  expect(secret.autocomplete).toBe('off');
  expect(secret.getAttribute('spellcheck')).toBe('false');
  expect(note.type).toBe('text');
  fireEvent.change(secret, { target: { value: '  ' } });
  fireEvent.change(note, { target: { value: '  note  ' } });
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send answer' });
  expect(send.disabled).toBe(false);
  fireEvent.click(send);
  expect(request).toHaveBeenCalledWith({
    type: 'ctlApprove', sessionId: 'session', approvalId: 'approval',
    answer: { decision: 'answer', answers: { secret: '  ', note: 'note' } },
  });
});

test('an edit approval shows file headers, colored changes, and the reason', () => {
  const edit: PendingApproval = {
    ...approval, kind: 'tool', tool: 'edit', summary: 'example.ts',
    detail: '--- example.ts\n@@\n-old\n+new\n--- next.ts\n@@\n-before\n+after', reason: 'Update fixtures',
  };
  const { container } = render(<ApprovalCard approval={edit} />);
  expect(screen.getByText('Update fixtures')).toBeTruthy();
  expect([...container.querySelectorAll('.diff .h')].map(line => line.textContent))
    .toEqual(['--- example.ts', '@@', '--- next.ts', '@@']);
  expect(container.querySelector('.diff .d')?.textContent).toBe('-old');
  expect(container.querySelector('.diff .a')?.textContent).toBe('+new');
});

const providers: ProviderInfo[] = (['claude', 'codex', 'agy'] as const).map(provider => ({
  provider, available: true, efforts: [],
  capabilities: {
    permissionModes: ['ask', 'bypass'],
    liveModel: true, liveEffort: false, livePermissionMode: true, allowSession: false, chooseSessionId: false,
  },
}));

test.each(['Codex', 'agy'])('switching to %s clears the old model and requires a new bypass confirmation', async label => {
  const onCreated = vi.fn();
  render(<NewSession connected providers={providers} onClose={() => {}} onSettings={() => {}} onCreated={onCreated} />);
  fireEvent.change(screen.getByLabelText(/^Folder/), { target: { value: 'C:/work/demo' } });
  const model = screen.getByRole<HTMLInputElement>('combobox', { name: 'Model' });
  const permissions = screen.getByLabelText<HTMLSelectElement>('Permissions');
  fireEvent.change(model, { target: { value: 'sonnet' } });
  fireEvent.change(permissions, { target: { value: 'bypass' } });
  fireEvent.click(screen.getByRole('button', { name: 'Turn on full auto' }));
  expect(permissions.value).toBe('bypass');

  fireEvent.click(screen.getByRole('button', { name: label }));
  expect(permissions.value).toBe('ask');
  expect(model.value).toBe('');
  fireEvent.change(permissions, { target: { value: 'bypass' } });
  expect(screen.getByRole('alertdialog').textContent).toContain(label + ' will run');
  fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!);
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ provider: label.toLowerCase(), permissionMode: 'ask', model: null }));
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith('created'));
});
