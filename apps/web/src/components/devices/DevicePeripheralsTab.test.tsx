import '@/lib/i18n';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
const scopeOf = vi.hoisted(() => ({ current: 'partner' }));
vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: scopeOf.current, orgId: null, partnerId: scopeOf.current === 'partner' ? 'partner-1' : null } }),
}));

import DevicePeripheralsTab from './DevicePeripheralsTab';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const deviceId = '44444444-4444-4444-4444-444444444444';

function json(body: unknown): Response {
  return { ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue(body) } as unknown as Response;
}

// #9621: "Active Policies" is the device's effective peripheral set, not every
// active policy of the organization.
describe('DevicePeripheralsTab — Active Policies (#9621)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/peripherals/activity')) return json({ data: [] });
      if (url === `/peripherals/devices/${deviceId}/effective`) {
        return json({
          data: [
            { id: 'p-1', name: 'Block storage at HQ', source: 'organization', deviceClass: 'storage', action: 'block', targetType: 'site', priority: 100 },
          ],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
  });

  it("lists the device's effective policies from the per-device endpoint", async () => {
    render(<DevicePeripheralsTab deviceId={deviceId} />);
    expect(await screen.findByText('Block storage at HQ')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/peripherals/devices/${deviceId}/effective`));
  });

  it('does not present a failed load as "no policies apply"', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/peripherals/activity')) return json({ data: [] });
      return { ok: false, status: 500, statusText: 'Server Error', json: vi.fn() } as unknown as Response;
    });
    render(<DevicePeripheralsTab deviceId={deviceId} />);
    expect(await screen.findByTestId('device-peripherals-policies-error')).toBeInTheDocument();
    expect(screen.queryByText('No active peripheral policies.')).toBeNull();
  });

  it('never reads the org-wide policy list for this panel', async () => {
    render(<DevicePeripheralsTab deviceId={deviceId} />);
    await screen.findByText('Block storage at HQ');
    expect(fetchMock.mock.calls.map((c) => c[0])).not.toContain('/peripherals/policies');
  });
});

describe('DevicePeripheralsTab — the numbers of the last 24 hours', () => {
  beforeEach(() => vi.clearAllMocks());

  it('counts every event, not only the 50 in the list, and says that the list is cut', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/effective')) return json({ data: [] });
      const type = new URLSearchParams(url.split('?')[1]).get('eventType');
      const total = type === 'blocked' ? 31 : type === 'connected' ? 120 : 480;
      const row = (i: number) => ({ id: `e${i}`, eventType: 'connected', peripheralType: 'storage', occurredAt: new Date().toISOString() });
      return json({ data: Array.from({ length: type ? 1 : 50 }, (_, i) => row(i)), pagination: { total, limit: 50, offset: 0 } });
    });
    render(<DevicePeripheralsTab deviceId={deviceId} />);
    await waitFor(() => expect(screen.getByTestId('peripheral-events-24h')).toHaveTextContent('480'));
    await waitFor(() => expect(screen.getByTestId('peripheral-blocked-24h')).toHaveTextContent('31'));
    await waitFor(() => expect(screen.getByTestId('peripheral-connected-24h')).toHaveTextContent('120'));
    expect(screen.getByText('The newest 50 of 480 events are shown.')).toBeInTheDocument();
  });
});

describe('DevicePeripheralsTab, the name of an active policy', () => {
  const show = (scope: 'partner' | 'organization') => {
    scopeOf.current = scope;
    fetchMock.mockImplementation(async (url: string) => json({ data: url.startsWith('/peripherals/activity') ? [] : [
      { id: 'p-org', name: 'Own policy', source: 'organization', deviceClass: 'storage', action: 'block', targetType: 'site', priority: 1 },
      { id: 'p-all', name: 'Policy for all', source: 'partner', deviceClass: 'storage', action: 'block', targetType: 'site', priority: 2 },
    ] }));
    render(<DevicePeripheralsTab deviceId={deviceId} />);
  };

  it('opens that policy', async () => {
    show('partner');
    expect(await screen.findByRole('link', { name: 'Own policy' })).toHaveAttribute('href', '/peripherals#policies&policy=p-org');
    expect(screen.getByRole('link', { name: 'Policy for all' })).toHaveAttribute('href', '/peripherals#policies&policy=p-all');
  });

  it('is plain text for a person of the organization when the policy is for all organizations', async () => {
    show('organization');
    expect(await screen.findByRole('link', { name: 'Own policy' })).toBeInTheDocument();
    expect(screen.getByText('Policy for all')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Policy for all' })).toBeNull();
  });
});
