// What the history of a webhook takes from the shared list: cards on a phone and the choice of columns, but no order.
import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import WebhookDeliveryHistory, { normalizeDelivery } from './WebhookDeliveryHistory';

const delivery = (over: Record<string, unknown> = {}) => normalizeDelivery({
  id: 'd-1', status: 'failed', event: 'device.offline', responseStatus: 500, errorMessage: 'the reason', attempt: 1, createdAt: '2026-10-02T12:00:00.000Z', ...over,
});
afterEach(() => {
  localStorage.clear();
  useAuthStore.setState({ user: null } as never);
  useOrgStore.setState({ organizations: [], organizationsLoaded: false });
});

describe('the deliveries of a webhook as a shared list', () => {
  it('on a phone each delivery is a card with its Retry', () => {
    const onRetry = vi.fn();
    render(<WebhookDeliveryHistory deliveries={[delivery()]} onRetry={onRetry} />);
    const cards = within(screen.getByTestId('webhook-deliveries-cards'));
    expect(cards.getByText('the reason')).toBeInTheDocument();
    fireEvent.click(cards.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('the columns can be chosen, the event stays', () => {
    render(<WebhookDeliveryHistory deliveries={[delivery()]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
    fireEvent.click(within(screen.getByTestId('webhook-deliveries-columns-option-response')).getByRole('checkbox'));
    expect(screen.queryByRole('columnheader', { name: 'Response' })).toBeNull();
    expect(within(screen.getByTestId('webhook-deliveries-columns-option-event')).getByRole('checkbox')).toBeDisabled();
  });

  it('a column moves past the one before it on screen, not past a hidden one', () => {
    render(<WebhookDeliveryHistory deliveries={[delivery()]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
    fireEvent.click(screen.getByTestId('webhook-deliveries-columns-move-up-status'));
    expect(screen.getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['Timestamp', 'Status', 'Event', 'Response']);
  });

  it('offers no order: the server has one, the newest first', () => {
    render(<WebhookDeliveryHistory deliveries={[delivery()]} />);
    const table = screen.getByTestId('webhook-deliveries-table');
    expect(within(table).queryAllByRole('button')).toHaveLength(0);
  });

  it('the organization is plain text for someone who may not open organizations', () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'webhooks', action: 'read' }] } as never, preferencesUnread: false });
    useOrgStore.setState({ organizations: [{ id: 'org-event', name: 'Contoso' }] as never, organizationsLoaded: true });
    render(<WebhookDeliveryHistory showOrganization deliveries={[delivery({ orgId: 'org-event' })]} />);
    expect(screen.getAllByText('Contoso').length).toBeGreaterThan(0);
    expect(screen.queryByRole('link')).toBeNull();
  });
});
