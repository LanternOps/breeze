/** The two buttons under a device's security status. */
import '@/lib/i18n';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth }));

import { useAuthStore } from '@/stores/auth';
import DeviceSecurityStatus from './DeviceSecurityStatus';

const DEVICE = {
  deviceId: 'dev-1', deviceName: 'pc-01', provider: null, providerVersion: null, definitionsVersion: null, definitionsUpdatedAt: null,
  lastScanAt: null, lastScanType: null, realTimeProtection: true, firewallEnabled: true, encryptionStatus: 'encrypted', status: 'protected', threatsDetected: 0,
};
const signIn = (...permissions: string[]) => useAuthStore.setState({
  user: { id: 'u1', permissions: permissions.map((p) => ({ resource: p.split(':')[0], action: p.split(':')[1] })) } as never,
} as never);
const show = async (onReviewThreats?: () => void) => {
  render(<DeviceSecurityStatus deviceId="dev-1" showAvActions onReviewThreats={onReviewThreats} />);
  await screen.findByText(/pc-01/);
};
const scan = () => screen.queryByRole('button', { name: 'Quick scan' });
const review = () => screen.queryByRole('button', { name: 'Review threats' });

beforeEach(() => {
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ data: DEVICE }) }));
});
afterEach(() => {
  cleanup();
  useAuthStore.setState({ user: null } as never);
});

describe('Quick scan', () => {
  it.each([
    { name: 'with devices:execute', set: () => signIn('devices:read', 'devices:execute'), offered: true },
    { name: 'while the grants are not known', set: () => useAuthStore.setState({ user: { id: 'u1' } as never } as never), offered: true },
    { name: 'without devices:execute', set: () => signIn('devices:read'), offered: false },
  ])('$name: offered = $offered', async ({ set, offered }) => {
    set();
    await show();
    expect(scan() !== null).toBe(offered);
  });
});

describe('Review threats', () => {
  it('is not drawn where there is no list to go to', async () => {
    signIn('*:*');
    await show();
    expect(review()).toBeNull();
  });

  it('goes to the list, also for a person who may only read', async () => {
    signIn('devices:read');
    const onReviewThreats = vi.fn();
    await show(onReviewThreats);
    fireEvent.click(review()!);
    expect(onReviewThreats).toHaveBeenCalledTimes(1);
    expect(fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([]);
  });
});
