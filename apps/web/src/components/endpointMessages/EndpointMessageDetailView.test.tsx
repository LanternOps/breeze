import { act, render, screen, within } from '@testing-library/react';
import { LOCALE_STORAGE_KEY } from '@/lib/appearance';
import { i18n } from '@/lib/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EndpointMessageDelivery, EndpointMessageDetail } from '@/lib/endpointMessages';
import EndpointMessageDetailView from './EndpointMessageDetailView';

function delivery(over: Partial<EndpointMessageDelivery> = {}): EndpointMessageDelivery {
  return {
    id: 'd1', deviceId: 'dev-1', hostname: 'host-1', siteId: null, status: 'displayed', surface: 'assist',
    errorCode: null, deliveredAt: null, displayedAt: null, acknowledgedAt: null, dismissedAt: null,
    retractedAt: null, retractState: null, receipts: [], ...over,
  };
}

const detail: EndpointMessageDetail = {
  id: 'm1', orgId: 'org-1', batchId: 'b1', title: 'Restart tonight', severity: 'warning', requiresAck: false,
  createdBy: 'u1', createdAt: '2026-10-10T10:00:00.000Z', expiresAt: '2026-10-11T10:00:00.000Z',
  retractedAt: null, bodyPurged: false, aiInitiated: false, resendOfId: null, deviceCount: 2,
  statusCounts: { displayed: 2 }, retractOpen: 0, body: 'Please save your work.',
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


  it('names a device by its display name, keeping the hostname when there is none (#14589)', () => {
    render(
      <EndpointMessageDetailView
        detail={{ ...detail, deliveries: [delivery({ displayName: 'Front Desk PC' }), delivery({ id: 'd2', deviceId: 'dev-2', displayName: null })] }}
        canSend={false} busy={false} onRetract={vi.fn()} onResend={vi.fn()}
      />,
    );
    expect(within(screen.getByTestId('endpoint-delivery-row-d1')).getByRole('link', { name: 'Front Desk PC' })).toHaveAttribute('href', '/devices/dev-1');
    expect(within(screen.getByTestId('endpoint-delivery-row-d1')).getByText('host-1')).toHaveAttribute('title', 'host-1');
    expect(within(screen.getByTestId('endpoint-delivery-row-d2')).getByRole('link', { name: 'host-1' })).toHaveAttribute('href', '/devices/dev-2');
  });
});

describe('EndpointMessageDetailView reasons', () => {
  it('a refused delivery says nothing about what the reader may do', () => {
    render(
      <EndpointMessageDetailView
        detail={{ ...detail, deliveries: [delivery({ status: 'failed', errorCode: 'no_permission' }), delivery({ id: 'd2', deviceId: 'dev-2', status: 'failed', errorCode: 'agent_unsupported' })] }}
        canSend busy={false} onRetract={vi.fn()} onResend={vi.fn()}
      />,
    );
    const refused = screen.getByTestId('endpoint-delivery-row-d1');
    expect(refused).toHaveTextContent('Sending to this device was not permitted.');
    expect(refused).not.toHaveTextContent(/you do not have permission/i);
    expect(screen.getByTestId('endpoint-delivery-row-d2')).toHaveTextContent('The agent on this device does not support messages yet.');
  });
});

describe('EndpointMessageDetailView dates', () => {
  afterEach(async () => { window.localStorage.removeItem(LOCALE_STORAGE_KEY); await act(() => i18n.changeLanguage('en')); });

  it('are written in the format of the console', async () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    await act(() => i18n.changeLanguage('de-DE'));
    renderView();
    expect(screen.getByTestId('endpoint-message-detail')).toHaveTextContent('10.10.2026');
  });
});

describe('EndpointMessageDetailView failures', () => {
  it.each([
    ['agent_unsupported', 'The agent on this device does not support messages yet.'],
    ['no_helper', 'No user session on the device could show the message.'],
    ['undelivered', 'The device could not show the message.'],
    ['retracted', 'The message was retracted before it reached this device.'],
    ['a_code_of_a_newer_server', 'The device could not show the message.'],
  ])('says %s in words', (errorCode, words) => {
    render(
      <EndpointMessageDetailView
        detail={{ ...detail, deliveries: [delivery({ status: 'failed', errorCode })] }}
        canSend={false} busy={false} onRetract={vi.fn()} onResend={vi.fn()}
      />,
    );
    expect(within(screen.getByTestId('endpoint-delivery-row-d1')).getByText(words)).toBeInTheDocument();
    expect(screen.queryByText(errorCode)).toBeNull();
  });
});
