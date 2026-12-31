import '@/lib/i18n';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));

import AlertDetailPage from './AlertDetailPage';
import { rememberAlertsList, setAlertsListOwner } from '@/lib/alertsListAddress';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
let alert: Record<string, unknown>;
let related: () => unknown;
let correlation: boolean;

beforeEach(() => {
  window.sessionStorage.clear();
  alert = {
    id: 'a-1', title: 'CPU high', message: 'm', severity: 'critical', status: 'active',
    deviceId: 'd-1', deviceName: 'web-01', orgId: 'org-1', triggeredAt: '2026-08-24T16:00:00Z',
    notifications: [{ id: 'n1', status: 'failed', channelName: 'Ops mail', channelType: 'email', errorMessage: 'Mailbox full', createdAt: '2026-08-24T16:01:00Z' }],
  };
  related = () => json({ relatedAlerts: [{ id: 'a-2', title: 'Disk full', severity: 'high', status: 'resolved', triggeredAt: '2026-08-24T16:02:00Z' }] });
  correlation = true;
  setAlertsListOwner('user-a');
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url === '/alerts/a-1/correlations') return related();
    if (url === '/config/ml-feature-flags') return json({ mlFeatureFlags: { 'ml.alert_correlation.enabled': { enabled: correlation } } });
    return json(url === '/alerts/a-1' ? alert : { data: [] });
  });
});

const open = async () => {
  render(<AlertDetailPage alertId="a-1" />);
  await screen.findByRole('heading', { name: 'CPU high' });
};

describe('AlertDetailPage: what the list also shows', () => {
  it('lists who was told, and why it failed', async () => {
    await open();
    const history = screen.getByTestId('alert-notification-history');
    expect(history).toHaveTextContent('Ops mail');
    expect(history).toHaveTextContent('Mailbox full');
  });

  it('lists the related alerts as links', async () => {
    await open();
    const card = await screen.findByTestId('alert-related');
    expect(within(card).getByRole('link', { name: 'Disk full' })).toHaveAttribute('href', '/alerts/a-2');
    expect(card).toHaveTextContent('Resolved');
    // Only the direct pairs: the group in the list can hold more.
    expect(within(card).getByRole('heading')).toHaveTextContent('Paired directly with this alert');
  });

  it('leaves them out, and does not read them, when correlation is off for the organization of the alert', async () => {
    correlation = false;
    await open();
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([url]) => url === '/config/ml-feature-flags')).toBe(true));
    await act(async () => {});
    expect(screen.queryByTestId('alert-related')).toBeNull();
    expect(fetchWithAuth.mock.calls.some(([url]) => url === '/alerts/a-1/correlations')).toBe(false);
  });

  it('names the device of a related alert whose title still holds the placeholder', async () => {
    related = () => json({ relatedAlerts: [{ id: 'a-3', title: 'Low disk on {{deviceName}}', severity: 'high', status: 'active', triggeredAt: '2026-08-24T16:02:00Z', context: { deviceName: 'db-02' } }] });
    await open();
    expect(await screen.findByRole('link', { name: 'Low disk on db-02' })).toBeInTheDocument();
  });

  it('says that the related alerts could not be read', async () => {
    related = () => json({}, 500);
    await open();
    expect(await screen.findByTestId('alert-related-failed')).toBeInTheDocument();
  });

  it('a refused read of the related alerts says so and offers no Retry', async () => {
    related = () => json({ error: 'Forbidden' }, 403);
    await open();
    expect(await screen.findByTestId('alert-related')).toHaveTextContent("You don't have permission to view this.");
    expect(screen.queryByTestId('alert-related-retry')).toBeNull();
  });

  it('names the monitor in its link and leaves out the rule that the monitor made', async () => {
    alert = { ...alert, monitorId: 'm-1', rule: { id: 'r-1', name: 'CPU over 90%' } };
    await open();
    expect(within(screen.getByTestId('alert-details-monitor')).getByRole('link', { name: 'CPU over 90%' })).toHaveAttribute('href', '/alerts/monitors/m-1');
    expect(screen.queryByText('Alert Rule')).toBeNull();
  });

  it('leads back to the list with the filter the person came from', async () => {
    rememberAlertsList(null, '#severity=critical');
    await open();
    expect(screen.getByRole('link', { name: 'Alerts' })).toHaveAttribute('href', '/alerts#severity=critical');
  });

  it('leads another person on the same tab to the plain list', async () => {
    rememberAlertsList(null, '#q=secret');
    setAlertsListOwner('user-b');
    await open();
    expect(screen.getByRole('link', { name: 'Alerts' })).toHaveAttribute('href', '/alerts');
  });
});
