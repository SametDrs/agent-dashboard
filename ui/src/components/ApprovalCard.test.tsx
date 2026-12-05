import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { PendingApproval } from '@shared/types';
import { request } from '../coreStore';
import { ApprovalCard } from './ApprovalCard';

vi.mock('../coreStore', () => ({
  request: vi.fn(async () => ({ type: 'ctlReply', requestId: 1, ok: true })),
}));

function approval(patch: Partial<PendingApproval> = {}): PendingApproval {
  return {
    id: 'a1', sessionId: 'c1', tool: 'Bash', kind: 'tool', summary: 'rm -rf build', detail: '{"command":"rm -rf build"}',
    canAllowSession: true, createdAt: 1, ...patch,
  };
}

function spawnApproval(bypass = false): PendingApproval {
  return approval({ kind: 'spawn', spawn: { agentId: 'child', role: 'reviewer', provider: 'codex', bypass,
    model: 'gpt-5', effort: 'high', taskPreview: 'Review the guide', reason: ['threshold', 'capacity'] } });
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });

test('spawn approval shows role details and permits only a one-shot decision', async () => {
  render(<ApprovalCard approval={spawnApproval()} />);
  for (const value of ['reviewer', 'Codex', 'gpt-5', 'high', 'Review the guide']) expect(screen.getByText(value)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Allow for this session' })).toBeNull();
  const button = screen.getByRole('button', { name: 'Approve' });
  fireEvent.click(button);
  await waitFor(() => expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlApprove', sessionId: 'c1', approvalId: 'a1', answer: { decision: 'allow' } }));
  fireEvent.click(button);
  expect(request).toHaveBeenCalledTimes(1);
});

test('bypass approval warns and requires explicit confirmation even with an oversized denial reason', async () => {
  render(<ApprovalCard approval={spawnApproval(true)} />);
  expect(screen.getByText(/Codex will run every tool without asking/)).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: 'Reason (optional)' }), { target: { value: 'x'.repeat(4001) } });
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deny' }).disabled).toBe(true);
  const approve = screen.getByRole('button', { name: 'Approve' });
  fireEvent.click(approve);
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(approve);
  fireEvent.click(screen.getByRole('button', { name: 'Turn on full auto' }));
  await waitFor(() => expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlApprove', sessionId: 'c1', approvalId: 'a1', answer: { decision: 'allow' } }));
});

test('a failed spawn decision re-enables the card for retry', async () => {
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' });
  render(<ApprovalCard approval={spawnApproval()} />);
  const approve = screen.getByRole<HTMLButtonElement>('button', { name: 'Approve' });
  fireEvent.click(approve);
  expect(approve.disabled).toBe(true);
  expect((await screen.findByRole('alert')).textContent).toMatch(/busy/i);
  expect(approve.disabled).toBe(false);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deny' }).disabled).toBe(false);
  fireEvent.click(approve);
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
});

test('tool card sends allow/allowSession/deny with reason', () => {
  render(<ApprovalCard approval={approval()} />);
  expect(screen.getByText('rm -rf build')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlApprove', sessionId: 'c1', approvalId: 'a1', answer: { decision: 'allow' } });
  cleanup();
  render(<ApprovalCard approval={approval()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Allow for this session' }));
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlApprove', sessionId: 'c1', approvalId: 'a1', answer: { decision: 'allowSession' } });
  cleanup();
  render(<ApprovalCard approval={approval()} />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Reason (optional)' }), { target: { value: 'too risky' } });
  fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlApprove', sessionId: 'c1', approvalId: 'a1', answer: { decision: 'deny', message: 'too risky' } });
  cleanup();
  render(<ApprovalCard approval={approval()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlApprove', sessionId: 'c1', approvalId: 'a1', answer: { decision: 'deny' } });
});

test('allowSession hidden when not offered', () => {
  render(<ApprovalCard approval={approval({ canAllowSession: false })} />);
  expect(screen.queryByRole('button', { name: 'Allow for this session' })).toBeNull();
});

test('diff detail is colored and shown as text', () => {
  const detail = '@@ -1 +1 @@\n-old <b>x</b>\n+new';
  const { container } = render(<ApprovalCard approval={approval({ tool: 'Edit', detail })} />);
  expect(container.querySelector('.diff .d')?.textContent).toBe('-old <b>x</b>');
  expect(container.querySelector('.diff .a')?.textContent).toBe('+new');
  expect(container.querySelector('b')).toBeNull();
});

test('plan card', () => {
  const plan = approval({ kind: 'plan', tool: 'ExitPlanMode', summary: 'plan', detail: '1. do <i>this</i>', canAllowSession: false });
  const { container } = render(<ApprovalCard approval={plan} />);
  expect(screen.getByText('1. do <i>this</i>')).toBeTruthy();
  expect(container.querySelector('i')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Keep planning' }));
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlApprove', sessionId: 'c1', approvalId: 'a1', answer: { decision: 'deny' } });
  cleanup();
  render(<ApprovalCard approval={plan} />);
  fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }));
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlApprove', sessionId: 'c1', approvalId: 'a1', answer: { decision: 'allow' } });
});

const questions = [
  { id: 'Color?', question: 'Color?', header: 'Renk', multiSelect: false, allowOther: true, options: [{ label: 'Red', description: null }, { label: 'Blue', description: null }] },
  { id: 'Size?', question: 'Size?', header: 'Size', multiSelect: false, allowOther: true, options: [{ label: 'S', description: null }] },
];

test('question card sends answers keyed by question text', () => {
  render(<ApprovalCard approval={approval({ kind: 'question', tool: 'AskUserQuestion', questions })} />);
  const send = screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement;
  expect(send.disabled).toBe(true);
  fireEvent.click(screen.getByRole('radio', { name: 'Blue' }));
  fireEvent.change(screen.getAllByRole('textbox', { name: 'Other' })[1], { target: { value: 'XL' } });
  expect(send.disabled).toBe(false);
  fireEvent.click(send);
  expect(request).toHaveBeenLastCalledWith({
    type: 'ctlApprove', sessionId: 'c1', approvalId: 'a1',
    answer: { decision: 'answer', answers: { 'Color?': 'Blue', 'Size?': 'XL' } },
  });
});

test('question answers keyed by id', () => {
  const qs = [
    { id: 'q_color', question: 'Pick a color', header: 'Color', multiSelect: false, allowOther: false, options: [{ label: 'Green', description: 'leaf' }] },
    { id: 'q_note', question: 'Add note', header: null, multiSelect: false, allowOther: true, options: [{ label: 'None', description: null }] },
  ];
  render(<ApprovalCard approval={approval({ kind: 'question', tool: 'requestUserInput', detail: 'ignored', questions: qs })} />);
  expect(screen.getAllByRole('textbox', { name: 'Other' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('radio', { name: 'Green' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Other' }), { target: { value: 'fast' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
  expect(request).toHaveBeenLastCalledWith({
    type: 'ctlApprove', sessionId: 'c1', approvalId: 'a1',
    answer: { decision: 'answer', answers: { q_color: 'Green', q_note: 'fast' } },
  });
});

test('an unreadable question list still offers Deny only', () => {
  render(<ApprovalCard approval={approval({ kind: 'question', detail: JSON.stringify(questions) })} />);
  expect(screen.queryByRole('button', { name: 'Send answer' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
});

test('shell card shows command and reason', () => {
  const detail = JSON.stringify({ command: 'npm test', cwd: 'C:/work/demo', reason: 'Run unit tests' });
  render(<ApprovalCard approval={approval({ tool: 'shell', summary: 'npm test', detail })} />);
  expect(screen.getByText('npm test')).toBeTruthy();
  expect(screen.getByText('C:/work/demo')).toBeTruthy();
  expect(screen.getByText('Run unit tests')).toBeTruthy();
});

test('edit card shows diff with DiffView classes', () => {
  const detail = '--- a/x.ts\n+++ b/x.ts\n-old\n+new';
  const { container } = render(<ApprovalCard approval={approval({ tool: 'edit', summary: 'x.ts', detail })} />);
  expect(container.querySelector('.diff .h')?.textContent).toBe('--- a/x.ts');
  expect(container.querySelector('.diff .d')?.textContent).toBe('-old');
  expect(container.querySelector('.diff .a')?.textContent).toBe('+new');
});

test('buttons disable after click and come back after a failed reply', async () => {
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' });
  render(<ApprovalCard approval={approval()} />);
  const allow = screen.getByRole('button', { name: 'Allow' }) as HTMLButtonElement;
  fireEvent.click(allow);
  fireEvent.click(allow);
  expect(request).toHaveBeenCalledTimes(1);
  expect(allow.disabled).toBe(true);
  await screen.findByRole('alert');
  await waitFor(() => expect(allow.disabled).toBe(false));
  fireEvent.click(allow);
  await waitFor(() => expect(allow.disabled).toBe(true));
  expect(request).toHaveBeenCalledTimes(2);
});

test('picking a checkbox option clears the typed Other answer and radio names are per card', () => {
  const multi = [{ id: 'Pick?', question: 'Pick?', header: null, multiSelect: true, allowOther: true, options: [{ label: 'A', description: null }, { label: 'B', description: null }] }];
  render(<ApprovalCard approval={approval({ kind: 'question', questions: multi })} />);
  const other = screen.getByLabelText<HTMLInputElement>('Other');
  fireEvent.change(other, { target: { value: 'custom' } });
  fireEvent.click(screen.getByLabelText('A'));
  expect(other.value).toBe('');
  fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlApprove', sessionId: 'c1', approvalId: 'a1', answer: { decision: 'answer', answers: { 'Pick?': 'A' } } });
  cleanup();
  render(<>
    <ApprovalCard approval={approval({ kind: 'question', questions })} />
    <ApprovalCard approval={approval({ sessionId: 'c2', kind: 'question', questions })} />
  </>);
  const cards = screen.getAllByRole('group', { name: 'Question' });
  const [first, second] = cards.map(card => within(card));
  const radio = (card: typeof first, label: string) => card.getByLabelText<HTMLInputElement>(label);
  expect(radio(first, 'Red').name).toBe(radio(first, 'Blue').name);
  expect(radio(first, 'Red').name).not.toBe(radio(second, 'Red').name);
});

test('a reason over the core limit disables deny and shows a message', () => {
  render(<ApprovalCard approval={approval()} />);
  fireEvent.change(screen.getByLabelText('Reason (optional)'), { target: { value: 'x'.repeat(4001) } });
  expect(screen.getByRole('alert').textContent).toContain('4000');
  expect(screen.getByRole('button', { name: 'Deny' }).hasAttribute('disabled')).toBe(true);
});

test('allow is the primary action and deny the danger action', () => {
  render(<ApprovalCard approval={approval()} />);
  expect(screen.getByRole('button', { name: 'Allow' }).className).toBe('btn primary');
  expect(screen.getByRole('button', { name: 'Allow for this session' }).className).toBe('btn');
  expect(screen.getByRole('button', { name: 'Deny' }).classList.contains('btn-danger')).toBe(true);
});
