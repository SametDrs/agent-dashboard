import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

afterEach(() => { cleanup(); vi.clearAllMocks(); });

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
  { question: 'Color?', header: 'Renk', multiSelect: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] },
  { question: 'Size?', header: 'Size', multiSelect: false, options: [{ label: 'S', description: '' }] },
];

test('question card sends answers keyed by question text', () => {
  render(<ApprovalCard approval={approval({ kind: 'question', tool: 'AskUserQuestion', detail: JSON.stringify(questions) })} />);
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

test('an unreadable question list still offers Deny only', () => {
  render(<ApprovalCard approval={approval({ kind: 'question', detail: 'not json' })} />);
  expect(screen.queryByRole('button', { name: 'Send answer' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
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
