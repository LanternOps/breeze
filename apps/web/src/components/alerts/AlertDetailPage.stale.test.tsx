import { render, screen } from '@testing-library/react';
import '../../lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));

import AlertDetailPage from './AlertDetailPage';

const alert = {
  id: 'a-1', title: 'CPU high', message: 'm', severity: 'critical', status: 'active',
  deviceId: 'd-1', deviceName: 'web-01', triggeredAt: '2026-08-24T16:00:00Z',
};
async function open(over: Record<string, unknown>) {
  fetchWithAuth.mockImplementation(async (url: string) => ({
    ok: true, status: 200, json: async () => (url.endsWith('/tickets') ? { data: [] } : { ...alert, ...over }),
  }));
  render(<AlertDetailPage alertId={alert.id} />);
  await screen.findByRole('heading', { name: alert.title });
}
beforeEach(() => fetchWithAuth.mockReset());

describe('AlertDetailPage: the device is offline (#13532)', () => {
  it.each(['active', 'acknowledged'])('an %s alert says since when, and what it means', async (status) => {
    await open({ status, stale: true, deviceOfflineSince: '2026-08-25T10:00:00Z' });
    const note = screen.getByTestId('alert-stale');
    expect(note).toHaveTextContent('Device offline');
    expect(note).toHaveTextContent(/Offline since .*2026/);
    expect(note).toHaveTextContent('may be out of date');
  });

  it.each([
    ['one that is not stale', { stale: false, deviceOfflineSince: null }],
    ['an answer without the fields', {}],
    // The page writes the new status in before it reads the alert again.
    ['a closed one, whatever the last answer said', { status: 'resolved', stale: true }],
  ])('says nothing for %s', async (_, over) => {
    await open(over);
    expect(screen.queryByTestId('alert-stale')).toBeNull();
  });
});
