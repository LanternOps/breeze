/**
 * Unknown AV / firewall state renders as Unknown, not Inactive/Disabled (#8252).
 *
 * Since #8043 the API returns `realTimeProtection` / `firewallEnabled` as null
 * when the agent's collector failed. These views used to coerce null to
 * "off" and paint the device red.
 *
 * The Firewall and Antivirus pages list devices on the shared device list,
 * where a reading the device did not give stays blank (FirewallPage.test.tsx,
 * AntivirusPage.test.tsx).
 */
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceSecurityStatus from './DeviceSecurityStatus';
import SecurityDashboard from './SecurityDashboard';
import { fetchWithAuth } from '@/stores/auth';

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown): Response =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue(payload),
    text: vi.fn().mockResolvedValue(JSON.stringify(payload)),
  }) as unknown as Response;

function routeFetch(routes: Record<string, unknown>) {
  fetchWithAuthMock.mockImplementation(async (url: string) => {
    const path = String(url).split('?')[0]!;
    const hit = Object.entries(routes).find(([prefix]) => path === prefix);
    return json(hit ? hit[1] : { data: [] });
  });
}

describe('unknown AV / firewall state (#8252)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('DeviceSecurityStatus shows Unknown for null real-time protection and firewall', async () => {
    routeFetch({
      '/security/status/dev-1': {
        data: {
          deviceId: 'dev-1',
          deviceName: 'UNKNOWN-DEV',
          provider: null,
          providerVersion: null,
          definitionsVersion: null,
          definitionsUpdatedAt: null,
          lastScanAt: null,
          lastScanType: null,
          realTimeProtection: null,
          firewallEnabled: null,
          encryptionStatus: 'encrypted',
          status: 'at_risk',
          threatsDetected: 0,
        },
      },
    });

    // Compact view: the firewall tile.
    const { unmount } = render(<DeviceSecurityStatus deviceId="dev-1" />);
    await screen.findByText('UNKNOWN-DEV');
    expect(screen.getAllByText('Unknown')).toHaveLength(1);
    expect(screen.queryByText('Disabled')).toBeNull();
    unmount();

    // Full view: the real-time protection and firewall protection rows.
    render(<DeviceSecurityStatus deviceId="dev-1" showAvActions />);
    await screen.findByText(/UNKNOWN-DEV/);
    expect(screen.getAllByText('Unknown')).toHaveLength(2);
    expect(screen.queryByText('Disabled')).toBeNull();
  });

  it.each([
    [{ encryptionStatus: 'unknown', reported: true }, 'Unknown'],
    [{ encryptionStatus: 'unknown', reported: false }, 'Not reported'],
  ])('DeviceSecurityStatus says %o is %s, neither on nor off', async (encryption, label) => {
    routeFetch({
      '/security/status/dev-1': {
        data: {
          deviceId: 'dev-1', deviceName: 'UNKNOWN-DEV', provider: null, providerVersion: null, definitionsVersion: null,
          definitionsUpdatedAt: null, lastScanAt: null, lastScanType: null, realTimeProtection: true, firewallEnabled: true,
          status: 'at_risk', threatsDetected: 0, ...encryption,
        },
      },
    });
    const { unmount } = render(<DeviceSecurityStatus deviceId="dev-1" />);
    await screen.findByText('UNKNOWN-DEV');
    expect(screen.getByTestId('device-security-encryption')).toHaveTextContent(label);
    unmount();

    render(<DeviceSecurityStatus deviceId="dev-1" showAvActions />);
    const row = await screen.findByTestId('device-security-item-encryption');
    expect(row).toHaveTextContent(label);
    expect(row.querySelector('.text-emerald-600')).toBeNull();
    expect(row.querySelector('.text-red-500')).toBeNull();
  });

  it('SecurityDashboard lists unknown devices in their own row and among the devices that reported', async () => {
    // By the field and the value of each count: no answer of a device is "isNull", which has an empty value.
    const counts: Record<string, number> = { 'antivirusStatus:protected': 2, 'antivirusStatus:unprotected': 1, 'antivirusStatus:unknown': 1, 'firewallEnabled:true': 1, 'firewallEnabled:false': 1, 'firewallEnabled:': 2 };
    type Asked = { counts: Array<{ key: string; filter: { conditions: Array<{ field: string; value: unknown }> } }> };
    const answer = (body: Asked) => Object.fromEntries(body.counts.map(({ key, filter: { conditions: [condition] } }) => [key, counts[`${condition!.field.split('.')[1]}:${String(condition!.value)}`] ?? 0]));
    routeFetch({ '/security/dashboard': { data: { totalDevices: 4, securityScore: 80 } } });
    const route = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation(async (url, init) => (String(url) === '/devices/query/counts'
      ? json({ counts: answer(JSON.parse(String(init?.body))) })
      : route(url, init)));

    render(<SecurityDashboard />);
    await screen.findByText(/4 devices tracked/i);
    expect(screen.getByRole('link', { name: 'Unknown 1 (25%)' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Unknown 2 (50%)' })).toBeInTheDocument();
  });
});
