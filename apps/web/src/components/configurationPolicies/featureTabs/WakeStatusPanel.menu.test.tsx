import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  handleSessionExpired: vi.fn(),
  fetchWithAuth,
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] }, tokens: null }),
}));

import WakeStatusPanel from './WakeStatusPanel';

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: '', json: async () => body });

// The panel with the real device menu: only the requests are stood in for.
describe('the device menu of a wake status row', () => {
  let deviceStatus = 200;
  let woken = false;
  const reads = (path: string) => fetchWithAuth.mock.calls.filter(([url, init]) => String(url).split('?')[0] === path && !init?.method).length;
  const statusReads = () => reads('/configuration-policies/p1/wake-status');
  const trigger = () => screen.findByRole('button', { name: 'Actions for host-1' });
  const opened = async () => { fireEvent.click(await trigger()); return screen.findByRole('menu'); };
  const close = async () => {
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  };

  beforeEach(() => {
    deviceStatus = 200;
    woken = false;
    fetchWithAuth.mockReset();
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/configuration-policies/p1/wake-status')) {
        return answer({
          data: [{
            deviceId: 'dev-1', hostname: 'host-1', osType: 'windows', status: 'offline', state: 'ready', reasonCodes: [], vendor: 'dell', model: 'X',
            lastAttempt: woken ? { outcome: 'pending', refusalCode: null, at: '2026-08-01T00:00:00.000Z' } : null,
            consecutiveTimeouts: 0, testWakeAllowed: false, show: true, mode: 'always',
          }],
          counts: { ready: 1 }, total: 1, page: 1, limit: 25, scanned: 1, capped: false,
        });
      }
      if (url === '/devices/dev-1' && !init?.method) {
        return answer({ id: 'dev-1', hostname: 'host-1', osType: 'windows', status: 'offline', orgId: 'org-b', orgName: 'Contoso', siteId: 's1', siteName: 'HQ' }, deviceStatus);
      }
      if (init?.method === 'POST') {
        woken = true;
        return answer({ commandId: 'c1', wakeAttemptId: 'w1', relay: { hostname: 'relay-1' }, broadcast: '10.0.0.255' });
      }
      return answer({});
    });
  });

  it('opened again and again, reads the device but not the whole wake status', async () => {
    render(<WakeStatusPanel policyId="p1" />);
    await opened();
    await close();
    await opened();
    await waitFor(() => expect(reads('/devices/dev-1')).toBe(2));
    await close();
    await opened();
    await waitFor(() => expect(reads('/devices/dev-1')).toBe(3));
    await act(async () => {});
    expect(statusReads()).toBe(1);
  });

  it('after Wake the row shows the new attempt', async () => {
    render(<WakeStatusPanel policyId="p1" />);
    await opened();
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Wake/ }));
    await waitFor(() => expect(statusReads()).toBe(2));
    await waitFor(() => expect(screen.getByRole('table')).toHaveTextContent(/2026/));
  });

  it('a device that is gone when the menu opens again is read out of the list', async () => {
    render(<WakeStatusPanel policyId="p1" />);
    await opened();
    await close();
    deviceStatus = 404;
    await trigger().then((button) => fireEvent.click(button));
    await waitFor(() => expect(statusReads()).toBe(2));
  });
});
