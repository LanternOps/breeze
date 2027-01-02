// #12588: a VPN client seen only by its service/process has an unknown tunnel
// state; the card must not call that "Disconnected".
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { VpnPresence } from '@breeze/shared';

import DeviceInfoTab from './DeviceInfoTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
// A person who may change the device; what a reader sees is in the *.readers.test.tsx files.
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./time/DeviceTimeSection', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const deviceId = '11111111-1111-1111-1111-111111111111';

function json(payload: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) } as unknown as Response;
}

function load(activeVpns: VpnPresence[]) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === `/devices/${deviceId}`) {
      return json({ hostname: 'TST-01', displayName: null, osType: 'windows', status: 'online', tags: [], activeVpns });
    }
    if (url === '/custom-fields') return json({ data: [] });
    return json({}, false);
  });
}

const base: VpnPresence = {
  provider: 'zscaler',
  active: false,
  interfaceName: '',
  detectionSource: 'service',
  reportedAt: '2026-11-23T13:45:00.000Z',
};

describe('DeviceInfoTab — VPN state label (#12588)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows "Client running" for an inactive row detected from the service', async () => {
    load([base]);
    render(<DeviceInfoTab deviceId={deviceId} />);
    const row = await screen.findByTestId('device-vpn-row-zscaler');
    expect(within(row).getByText('Client running')).toBeInTheDocument();
    expect(within(row).queryByText('Disconnected')).toBeNull();
  });

  it('keeps "Disconnected" when the inactive state is known (not service/process)', async () => {
    load([{ ...base, provider: 'netbird', detectionSource: 'interface' }]);
    render(<DeviceInfoTab deviceId={deviceId} />);
    const row = await screen.findByTestId('device-vpn-row-netbird');
    expect(within(row).getByText('Disconnected')).toBeInTheDocument();
  });

  it('still shows "Connected" for an active row', async () => {
    load([{ ...base, active: true, interfaceName: 'wg0', detectionSource: 'interface', provider: 'wireguard' }]);
    render(<DeviceInfoTab deviceId={deviceId} />);
    const row = await screen.findByTestId('device-vpn-row-wireguard');
    expect(within(row).getByText('Connected')).toBeInTheDocument();
  });
});
