import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';
import WebhookDeliveryHistory, { normalizeDelivery } from './WebhookDeliveryHistory';

// The history draws each delivery also as a card for a phone: webhookDeliveries.shared.test.tsx.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));

// The API (GET /webhooks/:id/deliveries) returns status ∈ pending|delivered|failed|retrying,
// createdAt and responseStatus. The table must render every one of them.
const apiRow = (status: string) => ({
  id: `d-${status}`,
  webhookId: 'w1',
  status,
  event: 'device.offline',
  responseStatus: status === 'delivered' ? 204 : null,
  attempt: 1,
  createdAt: '2026-10-02T12:00:00.000Z',
  deliveredAt: null,
});

describe('normalizeDelivery', () => {
  it('maps the API delivery shape onto the table row shape', () => {
    expect(normalizeDelivery(apiRow('delivered'))).toMatchObject({
      id: 'd-delivered',
      status: 'success',
      timestamp: '2026-10-02T12:00:00.000Z',
      responseCode: 204,
    });
    expect(normalizeDelivery(apiRow('retrying')).status).toBe('pending');
    expect(normalizeDelivery(apiRow('failed')).status).toBe('failed');
    expect(normalizeDelivery(apiRow('pending')).status).toBe('pending');
    expect(normalizeDelivery(apiRow('something-new')).status).toBe('pending');
  });
});

describe('WebhookDeliveryHistory', () => {
  it('renders delivered and retrying deliveries without crashing', () => {
    render(
      <WebhookDeliveryHistory
        deliveries={['delivered', 'retrying', 'failed'].map((s) => normalizeDelivery(apiRow(s)))}
      />
    );
    expect(screen.getByText('Success')).toBeTruthy();
    expect(screen.getByText('Pending')).toBeTruthy();
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(screen.getByText('HTTP 204')).toBeTruthy();
  });
});

// #12853: a failed or retrying delivery said only "Failed" / "Pending —".
// The API now serves the stored short reason, and the row shows it.
describe('WebhookDeliveryHistory failure reason', () => {
  it('carries the reason through normalizeDelivery and ignores a non-string', () => {
    expect(normalizeDelivery({ ...apiRow('failed'), errorMessage: 'the connection was refused' }).errorMessage)
      .toBe('the connection was refused');
    expect(normalizeDelivery({ ...apiRow('failed'), errorMessage: 42 }).errorMessage).toBeNull();
    expect(normalizeDelivery(apiRow('failed')).errorMessage).toBeNull();
  });

  it('shows the reason of a transport failure, which has no HTTP status', () => {
    render(
      <WebhookDeliveryHistory
        deliveries={[normalizeDelivery({ ...apiRow('retrying'), errorMessage: 'the connection was refused' })]}
      />
    );
    expect(screen.getByText('the connection was refused')).toBeTruthy();
    expect(screen.queryByText('—')).toBeNull();
  });

  it('shows an HTTP failure reason once, not after a second "HTTP 503"', () => {
    render(
      <WebhookDeliveryHistory
        deliveries={[normalizeDelivery({
          ...apiRow('failed'),
          responseStatus: 503,
          errorMessage: 'HTTP 503: Upstream is overloaded.',
        })]}
      />
    );
    expect(screen.getByText('HTTP 503: Upstream is overloaded.')).toBeTruthy();
    expect(screen.queryByText('HTTP 503')).toBeNull();
  });

  it('shows the status code beside a reason that does not start with it', () => {
    render(
      <WebhookDeliveryHistory
        deliveries={[normalizeDelivery({
          ...apiRow('failed'),
          responseStatus: 500,
          errorMessage: 'Moved to the retired Redis dead-letter queue',
        })]}
      />
    );
    expect(screen.getByText('HTTP 500')).toBeTruthy();
    expect(screen.getByText('Moved to the retired Redis dead-letter queue')).toBeTruthy();
  });
});

describe('WebhookDeliveryHistory waiting for another try', () => {
  const nextAttemptAt = '2026-10-02T12:30:00.000Z';

  it('shows the number of tries and the time of the next one', () => {
    render(<WebhookDeliveryHistory deliveries={[normalizeDelivery({ ...apiRow('scheduled'), attempt: 2, nextAttemptAt })]} />);
    expect(screen.getByText('Waiting to try again')).toBeTruthy();
    expect(screen.queryByText('Pending')).toBeNull();
    expect(screen.getByText('Tried 2 times')).toBeTruthy();
    expect(screen.getByText(`Next try: ${formatDateTime(nextAttemptAt)}`)).toBeTruthy();
  });

  it('shows no next try for a delivery being sent: that time is only a lease', () => {
    render(<WebhookDeliveryHistory deliveries={[normalizeDelivery({ ...apiRow('retrying'), attempt: 1, nextAttemptAt })]} />);
    expect(screen.getByText('Pending')).toBeTruthy();
    expect(screen.getByText('Tried 1 time')).toBeTruthy();
    expect(screen.queryByText(/Next try/)).toBeNull();
  });

  it('shows no count before the first try and none on a finished delivery', () => {
    render(<WebhookDeliveryHistory deliveries={[
      normalizeDelivery({ ...apiRow('pending'), attempt: 0 }),
      normalizeDelivery({ ...apiRow('delivered'), attempt: 3 }),
    ]} />);
    expect(screen.queryByText(/Tried/)).toBeNull();
  });
});

describe('WebhookDeliveryHistory organization of a partner-wide webhook', () => {
  afterEach(() => {
    useOrgStore.setState({ organizations: [], organizationsLoaded: false });
    useAuthStore.setState({ user: null, tokens: null });
  });
  const delivery = normalizeDelivery({ ...apiRow('delivered'), orgId: 'org-event' });

  it('links the name of the organization for someone who may open it', () => {
    useAuthStore.setState({
      user: { id: 'u1', permissions: [{ resource: 'organizations', action: 'read' }] } as never,
      tokens: { accessToken: `header.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'p-1' }))}.signature`, expiresInSeconds: 3600 },
    });
    useOrgStore.setState({ organizations: [{ id: 'org-event', name: 'Contoso' } as Organization], organizationsLoaded: true });
    render(<WebhookDeliveryHistory showOrganization deliveries={[delivery]} />);
    expect(screen.getByRole('link', { name: 'Contoso' })).toHaveAttribute('href', '/organizations/org-event');
  });

  it('does not say "not in your list" of a list that was not read', () => {
    useOrgStore.setState({ organizations: [], organizationsLoaded: false });
    render(<WebhookDeliveryHistory showOrganization deliveries={[delivery]} />);
    expect(screen.getByText('Organization name not available')).toBeInTheDocument();
    expect(screen.queryByText(/not in your list|org-event/)).toBeNull();
  });

  it('never shows the raw id of an organization that is not in the list', () => {
    useOrgStore.setState({ organizations: [], organizationsLoaded: true });
    render(<WebhookDeliveryHistory showOrganization deliveries={[delivery]} />);
    expect(screen.queryByText('org-event')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('Organization not in your list')).toBeTruthy();
  });
});
