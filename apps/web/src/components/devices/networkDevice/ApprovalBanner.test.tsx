import '@/lib/i18n';

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApprovalBanner } from './ApprovalBanner';

const { can } = vi.hoisted(() => ({ can: vi.fn((_resource: string, _action: string) => true) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can }) }));
beforeEach(() => { can.mockReset().mockReturnValue(true); });

describe('ApprovalBanner', () => {
  it('renders nothing when the asset is approved', () => {
    const { container } = render(
      <ApprovalBanner approvalStatus="approved" onApprove={vi.fn()} onDismiss={vi.fn()} busy={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('explains the consequence and offers both actions when pending', async () => {
    const onApprove = vi.fn().mockResolvedValue(undefined);
    const onDismiss = vi.fn().mockResolvedValue(undefined);
    render(
      <ApprovalBanner approvalStatus="pending" onApprove={onApprove} onDismiss={onDismiss} busy={false} />,
    );

    const banner = screen.getByTestId('network-detail-approval-banner');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('Pending approval: not in Devices & Assets yet.');
    // An asset is polled whatever its approval.
    expect(banner).not.toHaveTextContent(/monitored/i);

    await userEvent.click(screen.getByTestId('network-detail-approve'));
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));

    await userEvent.click(screen.getByTestId('network-detail-dismiss'));
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
  });

  it('offers only Approve when dismissed', () => {
    render(
      <ApprovalBanner approvalStatus="dismissed" onApprove={vi.fn()} onDismiss={vi.fn()} busy={false} />,
    );
    expect(screen.getByTestId('network-detail-approval-banner').textContent).toContain('hidden from device lists');
    expect(screen.getByTestId('network-detail-approve')).toBeInTheDocument();
    expect(screen.queryByTestId('network-detail-dismiss')).toBeNull();
  });

  it.each([
    ['pending', 'Pending approval: not in Devices & Assets yet.'],
    ['dismissed', 'Dismissed: hidden from device lists.'],
  ] as const)('tells a person who may not change devices that the asset is %s, without a button', (approvalStatus, text) => {
    can.mockImplementation((resource, action) => !(resource === 'devices' && action === 'write'));
    render(<ApprovalBanner approvalStatus={approvalStatus} onApprove={vi.fn()} onDismiss={vi.fn()} busy={false} />);
    expect(screen.getByTestId('network-detail-approval-banner')).toHaveTextContent(text);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('disables both actions while a decision is in flight', () => {
    render(
      <ApprovalBanner approvalStatus="pending" onApprove={vi.fn()} onDismiss={vi.fn()} busy />,
    );
    expect(screen.getByTestId('network-detail-approve')).toBeDisabled();
    expect(screen.getByTestId('network-detail-dismiss')).toBeDisabled();
  });
});
