/** #13532: alerts of offline devices are marked, filtered, and resolved only while the device is still offline. */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AlertsPage from './AlertsPage';
import { encodeAlertsHash, parseAlertsHash } from './alertsHash';
import { fetchWithAuth } from '../../stores/auth';

const showToast = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      orgScope: 'current', currentOrgId: 'org-1', allOrgs: false, error: null,
      organizationsLoaded: true, organizations: [], serviceManagementMode: 'off',
    }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const make = (n: number, over: Record<string, unknown> = {}) => ({
  id: `5d4c3b2a-1111-4222-8333-44445555666${n}`, title: `Alert ${n}`, message: 'm', severity: 'critical', status: 'active',
  deviceId: 'd1', deviceName: 'SRV-01', triggeredAt: '2026-08-24T16:00:00Z', stale: false, deviceOfflineSince: null, ...over,
});
const offline = { stale: true, deviceOfflineSince: '2026-08-25T10:00:00Z' };

let rows: ReturnType<typeof make>[];
let summary: Record<string, unknown>;
let detail: Record<string, unknown>;
let onBulk: (body: Record<string, unknown>) => Response;
const bulkBodies = () =>
  fetchMock.mock.calls.filter(([url]) => url === '/alerts/bulk').map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
const listCalls = () =>
  fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/alerts?')).map((url) => new URLSearchParams(url.slice(8)));

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  rows = [make(1, offline), make(2)];
  summary = { total: 2, openBySeverity: { critical: 2 }, stale: 1 };
  detail = {};
  onBulk = (body) => json({ updated: (body.alertIds as string[]).length, skipped: 0, failed: 0, failedIds: [], notStaleIds: [] });
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/alerts/bulk') return onBulk(JSON.parse(String(init?.body)));
    if (url.startsWith('/alerts?')) {
      const stale = new URLSearchParams(url.slice(8)).get('stale');
      const data = rows.filter((r) => stale === null || String(r.stale) === stale);
      return json({ data, pagination: { total: data.length } });
    }
    if (url.startsWith('/devices/options?')) return json({ data: [], page: { total: 1 } });
    if (url.startsWith('/alerts/summary')) return json(summary);
    const row = rows.find((r) => url === `/alerts/${r.id}`);
    return row ? json({ ...row, ...detail, notifications: [] }) : json({ data: [] });
  });
});

const row = async (n: number) => screen.findByTestId(`alert-row-${make(n).id}`);
const filterStale = async () => {
  fireEvent.click(await screen.findByTestId('alert-filter-quick-stale'));
  await waitFor(() => expect(listCalls().at(-1)!.get('stale')).toBe('true'));
  await waitFor(() => expect(screen.queryByTestId(`alert-row-${make(2).id}`)).toBeNull());
};
const chooseResolve = async (...which: number[]) => {
  for (const n of which) fireEvent.click(within(await row(n)).getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: /Bulk/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Resolve' }));
};

describe('AlertsPage: alerts of offline devices', () => {
  it('marks the row with the time, and only that row', async () => {
    render(<AlertsPage />);
    const note = within(await row(1)).getByTestId('alert-stale');
    expect(note).toHaveTextContent('Device offline');
    expect(note).toHaveTextContent(/Offline since .*2026/);
    expect(within(await row(2)).queryByTestId('alert-stale')).toBeNull();
  });

  it('marks it without a time when the device was never seen', async () => {
    rows = [make(1, { stale: true })];
    render(<AlertsPage />);
    const note = within(await row(1)).getByTestId('alert-stale');
    expect(note).toHaveTextContent(/^Device offline$/);
  });

  it('the drawer says what it means, and drops the mark when the device is back', async () => {
    render(<AlertsPage />);
    fireEvent.click(await row(1));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByTestId('alert-stale')).toHaveTextContent('may be out of date');
    fireEvent.click(screen.getByTestId('alert-drawer-close'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    detail = { stale: false, deviceOfflineSince: null };
    fireEvent.click(await row(1));
    const again = await screen.findByRole('dialog');
    await waitFor(() => expect(within(again).queryByTestId('alert-stale')).toBeNull());
  });

  it('filters the list on the server and keeps the filter in the URL', async () => {
    render(<AlertsPage />);
    await filterStale();
    expect(parseAlertsHash(window.location.hash).filter?.conditions).toEqual([{ field: 'stale', operator: 'equals', value: 'true' }]);
    expect(screen.getByTestId('alert-filter-chip-stale')).toHaveTextContent('Only alerts not checked while offline');
  });

  it('the strip counts them, and a press on the count shows them', async () => {
    summary = { ...summary, stale: 4 };
    render(<AlertsPage />);
    const count = await screen.findByTestId('alerts-summary-stale');
    expect(count).toHaveTextContent('4 on offline devices');
    expect(count).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(count);
    await waitFor(() => expect(listCalls().at(-1)!.get('stale')).toBe('true'));
    expect(screen.getByTestId('alerts-summary-stale')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('alerts-summary-stale'));
    await waitFor(() => expect(listCalls().at(-1)!.has('stale')).toBe(false));
  });

  it('a press on the count replaces a status that hides them, and leaves the open ones when it is undone', async () => {
    window.location.hash = encodeAlertsHash({ status: ['resolved'] });
    render(<AlertsPage />);
    const count = await screen.findByTestId('alerts-summary-stale');
    await waitFor(() => expect(listCalls().at(-1)!.get('status')).toBe('resolved'));
    fireEvent.click(count);
    await waitFor(() => expect(listCalls().at(-1)!.get('stale')).toBe('true'));
    expect(listCalls().at(-1)!.get('status')).toBe('active,acknowledged');
    expect(screen.getByTestId('alerts-summary-stale')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('alerts-summary-stale'));
    await waitFor(() => expect(listCalls().at(-1)!.has('stale')).toBe(false));
    expect(listCalls().at(-1)!.get('status')).toBe('active,acknowledged');
  });

  it.each([['none', { stale: 0 }], ['a server that does not count them', { stale: undefined }]])('the strip shows no count for %s', async (_, over) => {
    summary = { ...summary, ...over };
    render(<AlertsPage />);
    await row(1);
    await screen.findByText('Active and acknowledged alerts');
    expect(screen.queryByTestId('alerts-summary-stale')).toBeNull();
  });

  it('with the filter on, Resolve asks also for one alert, says what follows, and sends onlyIfStale', async () => {
    render(<AlertsPage />);
    await filterStale();
    await chooseResolve(1);
    expect(bulkBodies()).toHaveLength(0);
    expect(await screen.findByTestId('bulk-stale-note')).toHaveTextContent('raises a new alert');
    fireEvent.click(screen.getByTestId('bulk-confirm'));
    await waitFor(() => expect(bulkBodies()).toEqual([{ action: 'resolve', alertIds: [make(1).id], onlyIfStale: true }]));
  });

  it('says how many were left open because the device came back', async () => {
    rows = [make(1, offline), make(3, offline), make(4, offline)];
    onBulk = () => json({ updated: 1, skipped: 2, failed: 0, failedIds: [], skippedIds: [make(3).id, make(4).id], notStaleIds: [make(3).id] });
    render(<AlertsPage />);
    await filterStale();
    await chooseResolve(1, 3, 4);
    fireEvent.click(await screen.findByTestId('bulk-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      message: '1 alert resolved', detail: '1 left open because the device is no longer offline (Alert 3) · 1 skipped (Alert 4)', type: 'success',
    }));
  });

  it('without the filter, Resolve is sent as before and other actions never carry the option', async () => {
    render(<AlertsPage />);
    await chooseResolve(1, 2);
    expect(await screen.findByTestId('bulk-confirm')).toBeInTheDocument();
    expect(screen.queryByTestId('bulk-stale-note')).toBeNull();
    fireEvent.click(screen.getByTestId('bulk-confirm'));
    await waitFor(() => expect(bulkBodies()).toEqual([{ action: 'resolve', alertIds: [make(1).id, make(2).id] }]));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    await filterStale();
    fireEvent.click(within(await row(1)).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /Bulk/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Acknowledge' }));
    await waitFor(() => expect(bulkBodies()[1]).toEqual({ action: 'acknowledge', alertIds: [make(1).id] }));
  });

  it('a filter on alerts that are not stale does not send the option', async () => {
    rows = [make(1, offline), make(2), make(3)];
    render(<AlertsPage />);
    await row(1);
    fireEvent.click(screen.getByTestId('alert-filter-add'));
    fireEvent.click(screen.getByTestId('alert-filter-field-stale'));
    // Added as "yes"; the chip changes it.
    await waitFor(() => expect(listCalls().at(-1)!.get('stale')).toBe('true'));
    fireEvent.click(screen.getByTestId('alert-filter-chip-stale'));
    fireEvent.change(await screen.findByTestId('value-enum-select'), { target: { value: 'false' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(listCalls().at(-1)!.get('stale')).toBe('false'));
    expect(screen.getByTestId('alert-filter-chip-stale')).toHaveTextContent('Not checked while offline is no');
    await waitFor(() => expect(screen.queryByTestId(`alert-row-${make(1).id}`)).toBeNull());
    await chooseResolve(2, 3);
    fireEvent.click(await screen.findByTestId('bulk-confirm'));
    await waitFor(() => expect(bulkBodies()).toEqual([{ action: 'resolve', alertIds: [make(2).id, make(3).id] }]));
  });

  it('an alert whose device came back after it was chosen is still sent: the server leaves it open and says so', async () => {
    rows = [make(1, offline), make(3, offline)];
    render(<AlertsPage />);
    await filterStale();
    await chooseResolve(1, 3);
    rows = [make(1, offline), make(3)];
    onBulk = () => json({ updated: 1, skipped: 1, failed: 0, failedIds: [], notStaleIds: [make(3).id] });
    fireEvent.click(await screen.findByTestId('bulk-confirm'));
    await waitFor(() => expect(bulkBodies()).toEqual([{ action: 'resolve', alertIds: [make(1).id, make(3).id], onlyIfStale: true }]));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      message: '1 alert resolved', detail: '1 left open because the device is no longer offline (Alert 3)',
    })));
  });

  it('"Select all matching" reads only the alerts of offline devices, and resolves them only while they are offline', async () => {
    const many = [make(1, offline), ...Array.from({ length: 29 }, (_, i) => ({ ...make(1, offline), id: `5d4c3b2a-1111-4222-8333-4444555577${String(i).padStart(2, '0')}` })), make(2)];
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith('/alerts?')) return answer(input, init);
      const params = new URLSearchParams(url.slice(8));
      const found = many.filter((r) => params.get('stale') !== 'true' || r.stale);
      const [page, limit] = [Number(params.get('page')), Number(params.get('limit'))];
      return json({ data: found.slice((page - 1) * limit, page * limit), pagination: { total: found.length } });
    });
    window.location.hash = '#size=25';
    render(<AlertsPage />);
    await row(1);
    fireEvent.click(await screen.findByTestId('alert-filter-quick-stale'));
    fireEvent.click(await screen.findByRole('checkbox', { name: /select all/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Select all 30 matching' }));
    await screen.findByText('30 selected');
    fireEvent.click(screen.getByRole('button', { name: /Bulk/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Resolve' }));
    expect(await screen.findByTestId('bulk-stale-note')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('bulk-confirm'));
    await waitFor(() => expect(bulkBodies()).toEqual([
      { action: 'resolve', alertIds: many.filter((r) => r.stale).map((r) => r.id), onlyIfStale: true },
    ]));
  });
});
