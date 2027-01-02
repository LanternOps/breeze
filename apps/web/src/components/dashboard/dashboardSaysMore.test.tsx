import '@/lib/i18n';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const granted = vi.hoisted(() => ({ all: new Set<string>() }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
vi.mock('../../stores/auth', async (orig) => ({
  ...(await orig<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../lib/permissions', async (orig) => ({
  ...(await orig<typeof import('../../lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: (resource: string, action: string) => granted.all.has(`${resource}:${action}`) }),
}));

import AlertsFeed from './AlertsFeed';
import DashboardPage from './DashboardPage';
import FleetStatusCard from './FleetStatusCard';
import RecentActivity from './RecentActivity';
import { useDashboardQuery, type DashboardQueryState } from '../../hooks/useDashboardQuery';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import type { AlertRow, AlertsSummary, DeviceStats, OfflineDevice } from './types';

const fetchMock = vi.mocked(fetchWithAuth);
const respond = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
function loaded<T>(data: T, more: Partial<DashboardQueryState<T>> = {}): DashboardQueryState<T> {
  return { data, error: null, isLoading: false, isFetching: false, unavailable: false, staleScope: false, ...more };
}
const none = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
const summary: AlertsSummary = {
  bySeverity: none, openBySeverity: none, total: 1,
  byStatus: { active: 1, acknowledged: 0, resolved: 0, suppressed: 0, dismissed: 0 },
};
const stats: DeviceStats = {
  total: 9, online: 1, offline: 8, byStatus: { online: 1, offline: 8 }, migrationRequiredCount: 0, logShippingFailingCount: 0,
};
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

beforeEach(() => {
  granted.all = new Set(['alerts:acknowledge', 'alerts:write', 'devices:write', 'devices:execute', 'devices:read', 'organizations:read']);
  useAuthStore.setState({ tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.x` } as never });
  navigateTo.mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input) => (String(input) === '/devices/d1' ? new Promise<Response>(() => {}) : respond({}, 404)));
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-1', name: 'First Org' }] as never });
});

describe('the offline devices', () => {
  const rows: OfflineDevice[] = [
    { id: 'd1', hostname: 'ws-1', displayName: 'Front desk', lastSeenAt: hoursAgo(50), orgId: 'org-1' },
    { id: 'd2', hostname: 'ws-2', displayName: null, lastSeenAt: hoursAgo(3), orgId: 'org-1' },
    { id: 'd3', hostname: 'ws-3', displayName: null, lastSeenAt: null, orgId: 'org-1' },
  ];
  const show = (showOrg = true) => render(
    <FleetStatusCard devices={loaded(stats)} offline={loaded(rows)} alerts={loaded(summary)} showOrg={showOrg} onChanged={() => {}} />,
  );

  it('have their display name and since when, the one lost last on top', () => {
    show();
    const lines = screen.getAllByTestId(/^dashboard-offline-device-d\d$/);
    expect(lines.map((line) => within(line).getByTestId('device-record-link').textContent)).toEqual(['ws-2', 'Front desk', 'ws-3']);
    expect(lines[0]).toHaveTextContent('3 hours ago');
    expect(lines[1]).toHaveTextContent('2 days ago');
    expect(lines[2]).toHaveTextContent('Never seen');
    expect(within(lines[0]!).getByText('3 hours ago')).toHaveAttribute('title', expect.stringContaining('Last seen'));
  });

  it('say whose they are only while all organizations are shown', () => {
    const { unmount } = show();
    expect(screen.getAllByRole('link', { name: 'First Org' })[0]).toHaveAttribute('href', '/organizations/org-1');
    unmount();
    show(false);
    expect(screen.queryByRole('link', { name: 'First Org' })).toBeNull();
  });

  it('have the menu of the device', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: /Actions.*Front desk|Front desk.*[Aa]ctions/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/devices/d1'));
  });

  it('are read again once the menu put one into maintenance, and not for a mere look', async () => {
    const onChanged = vi.fn();
    let maintenanceUntil: string | null = null;
    fetchMock.mockImplementation(async () => respond({ id: 'd1', hostname: 'ws-1', status: 'offline', orgId: 'org-1', maintenanceUntil }));
    render(<FleetStatusCard devices={loaded(stats)} offline={loaded(rows)} alerts={loaded(summary)} showOrg onChanged={onChanged} />);
    const trigger = () => screen.getByTestId('dashboard-offline-menu-d1');
    const reads = () => fetchMock.mock.calls.filter(([url]) => url === '/devices/d1').length;
    fireEvent.click(trigger());
    await screen.findAllByRole('menuitem');
    fireEvent.click(trigger());
    fireEvent.click(trigger());
    await waitFor(() => expect(reads()).toBeGreaterThan(1));
    await act(async () => {});
    expect(onChanged).not.toHaveBeenCalled();

    maintenanceUntil = new Date(Date.now() + 3_600_000).toISOString();
    fireEvent.click(trigger());
    fireEvent.click(trigger());
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });
});

describe('an alert of the feed', () => {
  const row: AlertRow = {
    id: 'a1', title: 'Disk full', severity: 'high', status: 'active', deviceId: 'd1', deviceHostname: 'ws-1',
    orgId: 'org-1', orgName: 'First Org', createdAt: hoursAgo(1),
  };
  const onRetry = vi.fn();
  const feed = (status = 'active', staleScope = false) => (
    <AlertsFeed alerts={loaded({ rows: [{ ...row, status }], total: 1 }, { staleScope })} summary={loaded(summary)} devices={loaded(stats)} showOrg onRetry={onRetry} />
  );
  const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Actions for Disk full' }));
  beforeEach(() => onRetry.mockReset());

  it('can be acknowledged in place, and the row does not open', async () => {
    fetchMock.mockImplementation(async () => respond({ id: 'a1', status: 'acknowledged' }));
    render(feed());
    openMenu();
    await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: /Acknowledge/ })); });
    expect(fetchMock).toHaveBeenCalledWith('/alerts/a1/acknowledge', expect.objectContaining({ method: 'POST' }));
    await waitFor(() => expect(onRetry).toHaveBeenCalled());
    expect(navigateTo).not.toHaveBeenCalled();
    expect(screen.getByText('Acknowledged')).toBeInTheDocument();
    openMenu();
    expect(screen.queryByRole('menuitem', { name: /Acknowledge/ })).toBeNull();
  });

  it('asks before it is dismissed, names the alert and sends nothing yet', async () => {
    const { rerender } = render(feed());
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Dismiss/ }));
    const question = await screen.findByRole('dialog');
    expect(question).toHaveTextContent('Disk full');
    fireEvent.click(question);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
    rerender(feed('active', true));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('offers only what the person may do', async () => {
    granted.all = new Set(['alerts:acknowledge']);
    const { unmount } = render(feed());
    openMenu();
    expect(await screen.findByRole('menuitem', { name: /Acknowledge/ })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Resolve|Suppress|Dismiss/ })).toBeNull();
    unmount();
    granted.all = new Set();
    render(feed());
    expect(screen.queryByRole('button', { name: 'Actions for Disk full' })).toBeNull();
  });
});

describe('Recent activity', () => {
  it('says what it leaves out, also when it is empty', () => {
    render(<RecentActivity activity={loaded([])} onRetry={() => {}} />);
    expect(screen.getByText('Routine entries, such as agent reports and connection checks, are left out here. The audit log has all of them.')).toBeInTheDocument();
  });
});

describe('the age of the page', () => {
  it('is known for every figure and is not renewed by a failed read', async () => {
    fetchMock.mockResolvedValueOnce(respond({ n: 1 })).mockResolvedValueOnce(respond({}, 500));
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const { result, rerender } = renderHook(({ tick }) => useDashboardQuery('/x', tick, (json) => json), { initialProps: { tick: 0 } });
      await waitFor(() => expect(result.current.updatedAt).toBe(1_000_000));
      now.mockReturnValue(2_000_000);
      rerender({ tick: 1 });
      await waitFor(() => expect(result.current.error).not.toBeNull());
      expect(result.current.updatedAt).toBe(1_000_000);
    } finally { now.mockRestore(); }
  });

  it('is that of the oldest figures, not of the device numbers', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let alertsFail = false;
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/devices/stats') return respond({ data: stats });
        if (url === '/alerts/summary') return alertsFail ? respond({}, 500) : respond(summary);
        return respond({}, 404);
      });
      render(<DashboardPage />);
      expect(await screen.findByText('Just now')).toBeInTheDocument();
      alertsFail = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(3 * 60_000 + 5_000); });
      expect(screen.queryByText('Just now')).toBeNull();
      expect(screen.getByTestId('dashboard-updated')).toHaveTextContent('3m ago');
      expect(screen.getByTestId('dashboard-updated')).toHaveAttribute('title', 'The oldest figures on this page are from then.');
    } finally { vi.useRealTimers(); }
  });

  it('asks for the offline devices seen last', async () => {
    render(<DashboardPage />);
    // The device list's own query: like the count, it leaves out a device in maintenance.
    await waitFor(() => expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/devices/query'));
    const init = fetchMock.mock.calls.find(([url]) => url === '/devices/query')![1] as { method: string; body: string };
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toMatchObject({
      class: 'agent',
      filter: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'offline' }] },
      sort: { key: 'lastSeen', dir: 'desc' },
      page: 1,
    });
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/devices?'))).toBe(false);
  });
});
