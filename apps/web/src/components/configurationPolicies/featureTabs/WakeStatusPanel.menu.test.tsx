import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth }));
// The shared menu reads the device when it opens, and again after an action.
vi.mock('../../devices/DeviceMenu', () => ({
  DeviceMenuOnDemand: ({ name, nameOrganization, onRead }: { name: string; nameOrganization?: boolean; onRead: (device: unknown, asked: number, before?: unknown) => void }) => (
    <>
      <button onClick={() => onRead({}, 1)}>open menu of {name}</button>
      <button onClick={() => onRead({}, 2, {})}>wake {name}{nameOrganization && ' of its organization'}</button>
    </>
  ),
}));

import WakeStatusPanel from './WakeStatusPanel';

it('shows the new attempt after a wake from the menu, and reads nothing when the menu only opens', async () => {
  let woken = false;
  fetchWithAuth.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({
    data: [{
      deviceId: 'dev-1', hostname: 'host-1', osType: 'windows', status: 'offline', state: 'ready', reasonCodes: [], vendor: 'dell', model: 'X',
      lastAttempt: woken ? { outcome: 'pending', refusalCode: null, at: '2026-08-01T00:00:00.000Z' } : null,
      consecutiveTimeouts: 0, testWakeAllowed: false, show: true, mode: 'always',
    }],
    counts: { ready: 1 }, total: 1, page: 1, limit: 25, scanned: 1, capped: false,
  }) }));
  render(<WakeStatusPanel policyId="p1" />);
  fireEvent.click(await screen.findByText('open menu of host-1'));
  expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  woken = true;
  // Two customers can have a host of one name: the questions of the menu say whose it is.
  fireEvent.click(screen.getByText('wake host-1 of its organization'));
  await waitFor(() => expect(screen.getByRole('table')).toHaveTextContent(/2026/));
});
