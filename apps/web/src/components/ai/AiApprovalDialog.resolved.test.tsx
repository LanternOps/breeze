/**
 * #9431: a card whose wait ended somewhere else (another window, Approvals,
 * mobile, a timeout) shows how it ended and offers nothing to click.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AiApprovalDialog from './AiApprovalDialog';
import { expectSamePageClick } from '@/__tests__/expectSamePageClick';

const baseProps = {
  toolName: 'file_operations',
  description: 'Delete a file on host-1',
  input: { action: 'delete' },
  onApprove: vi.fn(),
  onReject: vi.fn(),
};

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

describe('AiApprovalDialog resolved elsewhere (#9431)', () => {
  it.each([
    ['approved', /was approved/i],
    ['not_approved', /was not approved/i],
    // #12079: a timed-out request says it expired, not that it was denied.
    ['expired', /expired before it could be decided/i],
    ['ended', /no longer waiting/i],
  ] as const)('a %s card says so and disables Approve / Deny', (resolution, text) => {
    render(<AiApprovalDialog {...baseProps} resolution={resolution} />);

    expect(screen.getByTestId('ai-approval-resolved')).toHaveTextContent(text);
    const approve = screen.getByRole('button', { name: /approve/i });
    const deny = screen.getByRole('button', { name: /deny/i });
    expect(approve).toBeDisabled();
    expect(deny).toBeDisabled();
    fireEvent.click(approve);
    fireEvent.click(deny);
    expect(baseProps.onApprove).not.toHaveBeenCalled();
    expect(baseProps.onReject).not.toHaveBeenCalled();
    expect(screen.queryByRole('timer')).not.toBeInTheDocument();
  });

  it.each(['not_approved', 'expired', 'ended', 'an_outcome_this_build_does_not_know'])(
    'shows a %s card as not approved: no approved text, no check mark (#12079)',
    (resolution) => {
      render(<AiApprovalDialog {...baseProps} resolution={resolution as never} />);

      const resolved = screen.getByTestId('ai-approval-resolved');
      expect(resolved).not.toHaveTextContent(/was approved/i);
      expect(resolved.querySelector('.text-success-ink')).toBeNull();
      expect(screen.getByRole('button', { name: /approve/i })).toBeDisabled();
    },
  );

  it('an approve the approval policy refused says so and links the pending request to Approvals', async () => {
    render(
      <AiApprovalDialog
        {...baseProps}
        policyRefusal={{ approvalRequestId: '77777777-7777-4777-8777-777777777777', code: 'step_up_required' }}
      />,
    );

    expect(screen.getByTestId('ai-approval-policy-refused')).toHaveTextContent(/approval policy/i);
    expect(screen.getByTestId('ai-approval-open-approvals')).toHaveAttribute('href', '/approvals#approval-77777777-7777-4777-8777-777777777777');
    await expectSamePageClick(screen.getByTestId('ai-approval-open-approvals'));
    // Still pending: both decisions stay available.
    expect(screen.getByRole('button', { name: /approve/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /deny/i })).toBeEnabled();
  });

  it('a refusal is not shown once the card is resolved', () => {
    render(
      <AiApprovalDialog
        {...baseProps}
        resolution="approved"
        policyRefusal={{ approvalRequestId: '77777777-7777-4777-8777-777777777777', code: 'step_up_required' }}
      />,
    );

    expect(screen.queryByTestId('ai-approval-policy-refused')).not.toBeInTheDocument();
  });

  it('shows the check mark only on an approved card', () => {
    render(<AiApprovalDialog {...baseProps} resolution="approved" />);

    expect(screen.getByTestId('ai-approval-resolved').querySelector('.text-success-ink')).not.toBeNull();
  });

  it('never auto-denies a card that was already decided', () => {
    vi.useFakeTimers();
    render(<AiApprovalDialog {...baseProps} approvalWindowMs={2_000} resolution="approved" />);

    act(() => { vi.advanceTimersByTime(5_000); });

    expect(baseProps.onReject).not.toHaveBeenCalled();
  });

  it('hides the self-approve buttons of an intent card that was decided elsewhere', () => {
    render(<AiApprovalDialog {...baseProps} intentBacked selfApprovalRequestId="appr-1" approvalScope="supervised" resolution="not_approved" />);

    expect(screen.queryByTestId('ai-approval-approve')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-approval-deny')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-approval-resolved')).toBeInTheDocument();
  });

  it('an undecided card keeps working', () => {
    render(<AiApprovalDialog {...baseProps} />);

    expect(screen.queryByTestId('ai-approval-resolved')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    expect(baseProps.onApprove).toHaveBeenCalledTimes(1);
  });
});
