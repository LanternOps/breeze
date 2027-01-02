import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AlertsPage from './AlertsPage';
import { parseAlertsHash } from './alertsHash';
import { alertsListAddress } from '@/lib/alertsListAddress';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const h = vi.hoisted(() => ({ mode: 'native', denied: new Set<string>() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !h.denied.has(`${r}:${a}`) }),
  hasPermission: () => true,
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      orgScope: 'current', currentOrgId: 'org-1', allOrgs: false, error: null,
      organizationsLoaded: true, organizations: [], serviceManagementMode: h.mode,
    }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const make = (n: number, over: Record<string, unknown> = {}) => ({
  id: `5d4c3b2a-1111-4222-8333-44445555666${n}`, title: `Alert ${n}`, message: 'm', severity: 'critical', status: 'active',
  orgId: 'org-1', deviceId: 'd1', deviceName: 'SRV-01', triggeredAt: '2026-08-24T16:00:00Z', ...over,
});

let rows: ReturnType<typeof make>[];
let tickets: (url: string) => Response | Promise<Response>;
let psa: () => Response;
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/alerts');
  h.mode = 'native';
  h.denied = new Set();
  rows = [make(1), make(2), make(3)];
  tickets = () => json({ data: [] });
  psa = () => json({ result: 'admitted', data: { createState: 'never_attempted', externalTicketNumber: null } }, 202);
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/psa-ticket')) return psa();
    if (init?.method === 'POST') return json({ updated: 2 });
    if (url.startsWith('/alerts?')) return json({ data: rows, pagination: { total: rows.length } });
    if (url.startsWith('/devices/options?')) return json({ data: [], page: { total: 1 } });
    if (url.startsWith('/alerts/summary')) return json({ total: rows.length, openBySeverity: {} });
    if (url.endsWith('/tickets')) return tickets(url);
    const row = rows.find((r) => url === `/alerts/${r.id}`);
    return row ? json({ ...row, siteId: 'site-1', siteName: 'Berlin', notifications: [] }) : json({ data: [] });
  });
});

const rowEl = (n: number) => screen.findByTestId(`alert-row-${make(n).id}`);
const openMenu = async (n: number) => fireEvent.click(within(await rowEl(n)).getByTestId(`alert-menu-${make(n).id}`));
const select = async (...ns: number[]) => {
  for (const n of ns) fireEvent.click(within(await rowEl(n)).getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Bulk Actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Resolve' }));
};

describe('AlertsPage: create a ticket from the row', () => {
  it('opens the ticket form of that alert and says that a ticket is already open', async () => {
    tickets = () => json({ data: [{ id: 't1', internalNumber: 'T-7', subject: 'x', status: 'open' }] });
    render(<AlertsPage />);
    await openMenu(2);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create ticket' }));
    const dialog = await screen.findByTestId('alert-ticket-dialog');
    expect(dialog).toHaveTextContent('T-7');
    expect(fetchMock.mock.calls.map(([url]) => url)).toContain(`/alerts/${make(2).id}/tickets`);
  });

  it('opens the form for the alert pressed last, also when the answer for the first comes later', async () => {
    let first!: (r: Response) => void;
    tickets = (url) => (url.includes(make(1).id) ? new Promise((resolve) => { first = resolve; }) : json({ data: [] }));
    render(<AlertsPage />);
    await openMenu(1);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create ticket' }));
    await openMenu(2);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create ticket' }));
    expect(await screen.findByDisplayValue('Alert 2')).toBeInTheDocument();
    await act(async () => first(json({ data: [] })));
    expect(screen.queryByDisplayValue('Alert 1')).toBeNull();
  });

  it.each([
    ['without the permission for tickets', 'native', ['tickets:write']],
    ['without the permission for tickets kept in another system', 'external', ['tickets:write']],
    ['when no ticket system is chosen', 'off', []],
  ])('is not offered %s', async (_case, mode, denied) => {
    h.mode = mode;
    h.denied = new Set(denied);
    render(<AlertsPage />);
    await openMenu(1);
    expect(screen.getByRole('menuitem', { name: 'Dismiss' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /ticket/i })).toBeNull();
  });
});

describe('AlertsPage: tickets kept in the PSA', () => {
  beforeEach(() => { h.mode = 'external'; });

  // The route answers 200 and requests nothing when the alert had a request before.
  it.each([
    ['rejected', null, 'warning', 'No new PSA ticket was requested. The earlier request for this alert has the state: Rejected.'],
    ['failed', null, 'warning', 'No new PSA ticket was requested. The earlier request for this alert has the state: Failed.'],
    ['skipped_no_company', null, 'warning', 'No new PSA ticket was requested. The earlier request for this alert has the state: No company link.'],
    ['never_attempted', null, 'info', 'No new PSA ticket was requested. The earlier request for this alert has the state: Queued.'],
    ['created', '4711', 'info', 'This alert already has a PSA ticket: 4711.'],
    ['created', null, 'info', 'No new PSA ticket was requested. The earlier request for this alert has the state: Created.'],
    [undefined, null, 'warning', 'No new PSA ticket was requested. The earlier request for this alert has the state: Unknown.'],
  ])('says what became of the earlier request: %s %s', async (createState, externalTicketNumber, type, message) => {
    psa = () => json({ result: 'exists', data: { createState, externalTicketNumber } });
    render(<AlertsPage />);
    await openMenu(2);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create PSA ticket' }));
    await waitFor(() => expect(vi.mocked(showToast)).toHaveBeenCalledWith({ type, message }));
    expect(vi.mocked(showToast)).toHaveBeenCalledTimes(1);
  });

  it('the row requests the PSA ticket of that alert, as its own page does, and says so', async () => {
    render(<AlertsPage />);
    await openMenu(2);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create PSA ticket' }));
    await waitFor(() => expect(vi.mocked(showToast)).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'PSA ticket requested' })));
    expect(posts().map(([url]) => url)).toEqual([`/alerts/${make(2).id}/psa-ticket`]);
    // The form is the one for a ticket in Breeze.
    expect(screen.queryByTestId('alert-ticket-dialog')).toBeNull();
  });

  it('the row has the one entry with the words of the alert\'s own page, and no ticket in Breeze', async () => {
    render(<AlertsPage />);
    await openMenu(1);
    expect(screen.getAllByRole('menuitem', { name: /ticket/i }).map((item) => item.textContent)).toEqual(['Create PSA ticket']);
  });

  it.each([['active', true], ['acknowledged', true], ['suppressed', false], ['resolved', false], ['dismissed', false]])(
    'the row of an alert that is %s: offered = %s', async (status, offered) => {
      rows = [make(1, { status })];
      render(<AlertsPage />);
      const row = await rowEl(1);
      const trigger = within(row).queryByTestId(`alert-menu-${make(1).id}`);
      if (trigger) fireEvent.click(trigger);
      expect(screen.queryByRole('menuitem', { name: 'Create PSA ticket' }) !== null).toBe(offered);
      expect(screen.queryByRole('menuitem', { name: 'Create ticket' })).toBeNull();
    });

  it('the row cannot send it twice while it is being sent', async () => {
    let finish!: (r: Response) => void;
    const answers = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => (String(input).endsWith('/psa-ticket')
      ? new Promise<Response>((resolve) => { finish = resolve; }) : answers(input, init)));
    render(<AlertsPage />);
    await openMenu(1);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create PSA ticket' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    await openMenu(1);
    const entry = screen.getByRole('menuitem', { name: 'Create PSA ticket' });
    expect(entry).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(entry);
    expect(posts()).toHaveLength(1);
    await act(async () => finish(json({ result: 'admitted' }, 202)));
  });

  it('the panel of an alert requests it too', async () => {
    render(<AlertsPage />);
    fireEvent.click(await rowEl(1));
    const drawer = await screen.findByRole('dialog', { name: 'Alert 1' });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Create PSA ticket' }));
    await waitFor(() => expect(posts().map(([url]) => url)).toEqual([`/alerts/${make(1).id}/psa-ticket`]));
  });
});

describe('AlertsPage: resolving a selection asks first', () => {
  it('asks for one alert with the same question and note as its row', async () => {
    render(<AlertsPage />);
    await select(1);
    fireEvent.change(await screen.findByTestId('alert-resolve-note'), { target: { value: 'done' } });
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('alert-resolve-confirm'));
    await waitFor(() => expect(posts().map(([url, init]) => [url, init?.body])).toEqual([[`/alerts/${make(1).id}/resolve`, '{"note":"done"}']]));
    await waitFor(() => expect(screen.queryByText('1 selected')).toBeNull());
  });

  it('asks for two alerts, with their number', async () => {
    render(<AlertsPage />);
    await select(1, 2);
    expect(await screen.findByRole('dialog')).toHaveTextContent('2');
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('bulk-confirm'));
    await waitFor(() => expect(posts()).toHaveLength(1));
  });
});

describe('AlertsPage: an opened alert', () => {
  it('names its site', async () => {
    render(<AlertsPage />);
    fireEvent.click(await rowEl(1));
    const drawer = await screen.findByRole('dialog', { name: 'Alert 1' });
    expect(await within(drawer).findByRole('link', { name: 'Berlin' })).toHaveAttribute('href', expect.stringContaining('site-1'));
  });

  it('is in the address beside the filter, and leaves it when the drawer closes', async () => {
    window.history.replaceState(null, '', '/alerts#severity=critical');
    render(<AlertsPage />);
    fireEvent.click(await rowEl(2));
    await screen.findByRole('dialog');
    const filter = parseAlertsHash('#severity=critical').filter;
    expect(window.location.hash).toContain(make(2).id);
    expect(parseAlertsHash(window.location.hash).filter).toEqual(filter);
    fireEvent.click(screen.getByTestId('alert-drawer-close'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).not.toContain(make(2).id);
    expect(parseAlertsHash(window.location.hash).filter).toEqual(filter);
    // The same row opens it again.
    fireEvent.click(await rowEl(2));
    expect(await screen.findByRole('dialog', { name: 'Alert 2' })).toBeInTheDocument();
  });
});

it.each(['resolved', 'dismissed'])('Resolve on one selected alert that is already %s asks for no note and reports it as skipped', async (status) => {
  rows = [make(1, { status }), make(2)];
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/alerts/bulk') return json({ updated: 0, skipped: 1 });
    if (init?.method === 'POST') return json({ error: 'Alert is already finished' }, 400);
    if (url.startsWith('/alerts?')) return json({ data: rows, pagination: { total: rows.length } });
    return json({ data: [], page: { total: 1 }, total: 0, openBySeverity: {} });
  });
  render(<AlertsPage />);
  await select(1);
  expect(screen.queryByTestId('alert-resolve-confirm')).toBeNull();
  fireEvent.click(await screen.findByTestId('bulk-confirm'));
  await waitFor(() => expect(vi.mocked(showToast)).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('1 skipped') })));
  expect(posts().map(([url]) => url)).toEqual(['/alerts/bulk']);
});

it('the way back to the list keeps the search and leaves out the alert that was open', async () => {
  useAuthStore.setState({ user: { id: 'user-a' } as never });
  window.history.replaceState(null, '', `/alerts#${make(1).id}&q=disk`);
  render(<AlertsPage />);
  await rowEl(1);
  await waitFor(() => expect(alertsListAddress('org-1')).toBe('/alerts#q=disk'));
  useAuthStore.setState({ user: null });
});
