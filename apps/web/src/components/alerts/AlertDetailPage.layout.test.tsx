// The alert on the shared record layout: what its header says and offers.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../lib/i18n';

const h = vi.hoisted(() => ({ refused: new Set<string>() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !h.refused.has(`${r}:${a}`) }),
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
import { useOrgStore } from '@/stores/orgStore';

const make = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `Alert ${id}`, message: 'CPU over 90%', severity: 'critical', status: 'active',
  deviceId: 'd-1', deviceName: 'web-01', orgId: 'org-1', orgName: 'Contoso', siteId: 's-1', siteName: 'Main office',
  triggeredAt: '2026-08-24T16:00:00Z', notifications: [], ...over,
});
let alerts: Record<string, ReturnType<typeof make>>;
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });

beforeEach(() => {
  h.refused.clear();
  alerts = { 'a-1': make('a-1'), 'a-2': make('a-2') };
  useOrgStore.setState({ serviceManagementMode: 'native' });
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => {
    const alert = alerts[url.replace('/alerts/', '')];
    return json(alert ?? { data: [], relatedAlerts: [] });
  });
});

const open = async (id = 'a-1') => {
  const view = render(<AlertDetailPage alertId={id} />);
  await screen.findByRole('heading', { level: 1, name: `Alert ${id}` });
  return view;
};
const inFront = () => within(screen.getByTestId('alert-detail-actions')).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);
const NAMES = ['Acknowledge', 'Resolve', 'End suppression', 'Suppress', 'Change suppression', 'Create ticket', 'Create PSA ticket', 'Dismiss'];
const more = () => {
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  return screen.getAllByRole('menuitem').map((item) => NAMES.find((name) => screen.queryByRole('menuitem', { name }) === item) ?? item.textContent);
};
const MORE = 'More actions';

describe('AlertDetailPage: the header of the record', () => {
  it.each([
    ['active', 'Acknowledge', ['Resolve', 'Suppress', 'Create ticket', 'Dismiss']],
    ['acknowledged', 'Resolve', ['Suppress', 'Create ticket', 'Dismiss']],
    ['suppressed', 'End suppression', ['Resolve', 'Change suppression', 'Create ticket', 'Dismiss']],
  ])('an alert that is %s has %s in front and the rest under More, Dismiss last', async (status, front, rest) => {
    alerts['a-1'] = make('a-1', { status });
    await open();
    expect(inFront()).toEqual([front, MORE]);
    expect(more()).toEqual(rest);
  });

  it('without the permission to acknowledge, Resolve is in front', async () => {
    h.refused.add('alerts:acknowledge');
    await open();
    expect(inFront()).toEqual(['Resolve', MORE]);
  });

  it('a dismissed alert offers only the ticket', async () => {
    alerts['a-1'] = make('a-1', { status: 'dismissed' });
    await open();
    expect(inFront()).toEqual([MORE]);
    expect(more()).toEqual(['Create ticket']);
  });

  it('says the severity, the status and whose alert it is', async () => {
    await open();
    const header = screen.getByTestId('alert-detail-header');
    expect(header).toHaveTextContent('Critical');
    expect(within(header).getByTestId('alert-detail-status')).toHaveTextContent('Active');
    expect(within(header).getByTestId('alert-place')).toHaveTextContent('Contoso');
    expect(within(header).getByRole('link', { name: 'Main office' })).toHaveAttribute('href', '/sites/s-1');
  });

  it('a question about one alert is not carried over to the next', async () => {
    alerts['a-1'] = make('a-1', { status: 'acknowledged' });
    const view = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    expect(await screen.findByTestId('alert-resolve-note')).toBeInTheDocument();
    view.rerender(<AlertDetailPage alertId="a-2" />);
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Alert a-2'));
    expect(screen.queryByTestId('alert-resolve-note')).toBeNull();
  });
});

it('names the device as the alert list does: by its display name, else by its host name', async () => {
  const device = { id: 'd-1', hostname: 'WS-0001', osType: 'windows', status: 'online' };
  alerts['a-1'] = make('a-1', { message: 'CPU high on {{device}}', deviceName: 'Front desk', device });
  const view = await open();
  expect(screen.getByText('CPU high on Front desk')).toBeInTheDocument();
  expect(screen.queryByText(/WS-0001/)).toBeNull();
  view.unmount();
  alerts['a-1'] = make('a-1', { message: 'CPU high on {{device}}', deviceName: undefined, device });
  await open();
  expect(screen.getByText('CPU high on WS-0001')).toBeInTheDocument();
});
