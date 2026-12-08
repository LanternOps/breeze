import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import TicketDeviceLinkTrust from './TicketDeviceLinkTrust';

type Perm = { resource: string; action: string };
const authState = vi.hoisted(() => ({ permissions: [] as Perm[] }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: { user: { permissions: Perm[] } }) => unknown) =>
    selector({ user: { permissions: authState.permissions } }),
}));

const WRITE = { resource: 'tickets', action: 'write' };
const base = {
  deviceId: 'dev-1',
  deviceLinkSource: null,
  deviceLinkConfirmedBy: null,
  deviceLinkConfirmedAt: null,
  deviceLinkConfirmedByName: null,
};

function renderIt(over: Record<string, unknown> = {}, props: { readOnly?: boolean; onConfirm?: (id: string) => void } = {}) {
  const onConfirm = props.onConfirm ?? vi.fn();
  render(<TicketDeviceLinkTrust ticket={{ ...base, ...over } as never} readOnly={props.readOnly ?? false} onConfirm={onConfirm} />);
  return onConfirm;
}

describe('TicketDeviceLinkTrust', () => {
  beforeEach(() => { authState.permissions = [WRITE]; });

  it('renders nothing without a device', () => {
    renderIt({ deviceId: null });
    expect(screen.queryByTestId('ticket-device-link-trust')).toBeNull();
  });

  it('an AI-chosen device is unconfirmed and the button posts the device id', () => {
    const onConfirm = renderIt({ deviceLinkSource: 'ai' });
    expect(screen.getByTestId('ticket-device-link-trust').textContent).toContain('Chosen by AI. Not confirmed.');
    fireEvent.click(screen.getByTestId('ticket-device-link-confirm'));
    expect(onConfirm).toHaveBeenCalledWith('dev-1');
  });

  it('an API-set device names the integration', () => {
    renderIt({ deviceLinkSource: 'api' });
    expect(screen.getByTestId('ticket-device-link-trust').textContent).toContain('Set by an integration');
  });

  it('a confirmed link names the technician and offers no button', () => {
    renderIt({
      deviceLinkSource: 'ai',
      deviceLinkConfirmedBy: 'user-1',
      deviceLinkConfirmedByName: 'Tess Tech',
      deviceLinkConfirmedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    });
    expect(screen.getByTestId('ticket-device-link-trust').textContent).toContain('Confirmed by Tess Tech');
    expect(screen.queryByTestId('ticket-device-link-confirm')).toBeNull();
  });

  it('a technician-set link reads as confirmed', () => {
    renderIt({ deviceLinkSource: 'technician', deviceLinkConfirmedByName: 'Tess Tech' });
    expect(screen.getByTestId('ticket-device-link-trust').textContent).toContain('Confirmed by Tess Tech');
    expect(screen.queryByTestId('ticket-device-link-confirm')).toBeNull();
  });

  it('an alert link says so and offers no button', () => {
    renderIt({ deviceLinkSource: 'alert' });
    expect(screen.getByTestId('ticket-device-link-trust').textContent).toContain('From the alert');
    expect(screen.queryByTestId('ticket-device-link-confirm')).toBeNull();
  });

  it('attributes a confirmed Assist link to Breeze Assist on this computer', () => {
    renderIt({ deviceLinkSource: 'assist' });
    expect(screen.getByText('Linked by Breeze Assist on this computer.')).toBeTruthy();
    expect(screen.queryByTestId('ticket-device-link-confirm')).toBeNull();
  });

  it('a legacy row with no source is unconfirmed', () => {
    renderIt({ deviceLinkSource: null });
    expect(screen.getByTestId('ticket-device-link-trust').textContent).toContain('Not confirmed.');
    expect(screen.getByTestId('ticket-device-link-confirm')).toBeTruthy();
  });

  it('read-only shows no button', () => {
    renderIt({ deviceLinkSource: 'ai' }, { readOnly: true });
    expect(screen.queryByTestId('ticket-device-link-confirm')).toBeNull();
  });

  it('without tickets:write shows no button', () => {
    authState.permissions = [];
    renderIt({ deviceLinkSource: 'ai' });
    expect(screen.queryByTestId('ticket-device-link-confirm')).toBeNull();
  });
});
