import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import WebhookDeliveryHistory, { normalizeDelivery } from './WebhookDeliveryHistory';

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
