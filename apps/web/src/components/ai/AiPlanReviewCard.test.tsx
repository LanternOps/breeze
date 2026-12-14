import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import AiPlanReviewCard from './AiPlanReviewCard';

const steps = [
  { toolName: 'manage_alerts', input: { action: 'acknowledge' }, reasoning: 'clear the noise', status: 'pending' as const },
];
const REQ = '77777777-7777-4777-8777-777777777777';

describe('AiPlanReviewCard', () => {
  it('shows a policy refusal with a link to the plan request on the Approvals page, and keeps both decisions', () => {
    render(
      <AiPlanReviewCard
        steps={steps}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        policyRefusal={{ approvalRequestId: REQ, code: 'step_up_required' }}
      />,
    );

    expect(screen.getByTestId('ai-plan-policy-refused')).toHaveTextContent(/approval policy/i);
    expect(screen.getByTestId('ai-plan-open-approvals')).toHaveAttribute('href', `/approvals#approval-${REQ}`);
    expect(screen.getByRole('button', { name: /approve/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /deny/i })).toBeEnabled();
  });

  it('shows no refusal by default', () => {
    render(<AiPlanReviewCard steps={steps} onApprove={vi.fn()} onReject={vi.fn()} />);

    expect(screen.queryByTestId('ai-plan-policy-refused')).not.toBeInTheDocument();
  });
});
