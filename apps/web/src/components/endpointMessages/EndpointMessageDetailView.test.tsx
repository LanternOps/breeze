import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { EndpointMessageDelivery, EndpointMessageDetail } from '@/lib/endpointMessages';
import EndpointMessageDetailView from './EndpointMessageDetailView';

function delivery(over: Partial<EndpointMessageDelivery> = {}): EndpointMessageDelivery {
  return {
    id: 'd1', deviceId: 'dev-1', hostname: 'host-1', siteId: null, status: 'displayed', surface: 'assist',
    errorCode: null, deliveredAt: null, displayedAt: null, acknowledgedAt: null, dismissedAt: null,
    retractedAt: null, receipts: [], ...over,
  };
}

const detail: EndpointMessageDetail = {
  id: 'm1', orgId: 'org-1', batchId: 'b1', title: 'Restart tonight', severity: 'warning', requiresAck: false,
  createdBy: 'u1', createdAt: '2026-10-10T10:00:00.000Z', expiresAt: '2026-10-11T10:00:00.000Z',
  retractedAt: null, bodyPurged: false, aiInitiated: false, resendOfId: null, deviceCount: 2,
  statusCounts: { displayed: 2 }, body: 'Please save your work.',
  deliveries: [delivery(), delivery({ id: 'd2', deviceId: 'dev-2', hostname: null })],
};

function renderView() {
  render(<EndpointMessageDetailView detail={detail} canSend={false} busy={false} onRetract={vi.fn()} onResend={vi.fn()} />);
}

describe('EndpointMessageDetailView delivery rows', () => {
  it('names each device with a link to its record', () => {
    renderView();
    const row = screen.getByTestId('endpoint-delivery-row-d1');
    expect(within(row).getByRole('link', { name: 'host-1' })).toHaveAttribute('href', '/devices/dev-1');
  });

  it('names a device without a hostname by its id, still linked', () => {
    renderView();
    const row = screen.getByTestId('endpoint-delivery-row-d2');
    expect(within(row).getByRole('link', { name: 'dev-2' })).toHaveAttribute('href', '/devices/dev-2');
  });
});
