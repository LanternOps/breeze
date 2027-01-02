import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import NetworkMonitorList from './NetworkMonitorList';
vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));
const org = vi.hoisted(() => ({ state: { currentOrgId: 'org-1' as string | null, allOrgs: false, error: null as string | null, organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Acme' }], sites: [{ id: 'site-1', name: 'HQ' }] } }));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: (sel?: (s: unknown) => unknown) => (sel ? sel(org.state) : org.state) }));
const banner = vi.hoisted(() => ({ onConverted: () => {} }));
vi.mock('./NetworkCheckConversionBanner', () => ({
  default: ({ onConverted }: { onConverted: () => void }) => {
    banner.onConverted = onConverted;
    return <div data-testid="conversion-banner" />;
  },
}));
const json = (data: unknown) => new Response(JSON.stringify(data));
const row = (over = {}) => ({ id: 'nm-1', orgId: 'org-1', assetId: null, name: 'Gateway', monitorType: 'icmp_ping', target: '10.0.0.1', config: {}, pollingInterval: 60, timeout: 5, isActive: true, lastChecked: null, lastStatus: 'unknown', lastResponseMs: null, lastError: null, consecutiveFailures: 0, managedByMonitorId: null, retiredAt: null, createdAt: '', updatedAt: '', ...over });

const filterByStatus = () => {
  fireEvent.click(screen.getByTestId('network-checks-filter-add'));
  fireEvent.click(within(screen.getByTestId('network-checks-filter-fields')).getByRole('button', { name: /Status/ }));
};

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
  org.state.currentOrgId = 'org-1';
  window.history.replaceState(null, '', '/monitoring#results');
});
describe('NetworkMonitorList read-only results', () => {
  it('links managed checks to monitors and removes delete and legacy create', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [row({ managedByMonitorId: 'def-1' })] }));
    render(<NetworkMonitorList />);
    expect((await screen.findAllByTestId('network-check-open-monitor'))[0]).toHaveAttribute('href', '/alerts/monitors/def-1');
    expect(screen.queryByTitle(/delete monitor/i)).toBeNull();
    expect(screen.queryByText(/add monitor/i)).toBeNull();
  });
  it('marks unconverted checks and renders the conversion banner', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [row()] }));
    render(<NetworkMonitorList />);
    expect((await screen.findAllByTestId('network-check-not-converted'))[0]).toBeInTheDocument();
    expect(screen.getByTestId('conversion-banner')).toBeInTheDocument();
  });
  it('keeps history mounted while results load and when results are empty', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [] }));
    render(<NetworkMonitorList />);
    expect(screen.getByTestId('conversion-banner')).toBeInTheDocument();
    await screen.findByText(/No network/i);
    expect(screen.getByTestId('conversion-banner')).toBeInTheDocument();
  });
  it('the refresh after Run check reads the list as it is by then, not the site it was started under (#14512)', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [row()] }));
    const { rerender } = render(<NetworkMonitorList siteId="site-1" />);
    await screen.findAllByText('Gateway');
    vi.useFakeTimers();
    try {
      await act(async () => { fireEvent.click(screen.getAllByText('Run check now')[0]!); });
      await act(async () => { rerender(<NetworkMonitorList />); });
      vi.mocked(fetchWithAuth).mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    } finally {
      vi.useRealTimers();
    }
    expect(vi.mocked(fetchWithAuth).mock.calls.map(([url]) => url)).toEqual(['/monitors?orgId=org-1']);
  });
  it('offers no conversion under a site filter: it covers the whole organization (#14512)', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [row()] }));
    const { rerender } = render(<NetworkMonitorList siteId="site-1" />);
    await screen.findAllByText('Gateway');
    expect(screen.queryByTestId('conversion-banner')).toBeNull();
    await act(async () => { rerender(<NetworkMonitorList />); });
    expect(screen.getByTestId('conversion-banner')).toBeInTheDocument();
  });
  it('a conversion that finishes after a site filter was set refreshes the list of that site (#14512)', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [row()] }));
    const { rerender } = render(<NetworkMonitorList />);
    await screen.findAllByText('Gateway');
    const startedWithoutSite = banner.onConverted;
    await act(async () => { rerender(<NetworkMonitorList siteId="site-1" />); });
    vi.mocked(fetchWithAuth).mockClear();
    await act(async () => startedWithoutSite());
    expect(vi.mocked(fetchWithAuth).mock.calls.map(([url]) => url)).toEqual(['/monitors?orgId=org-1&siteId=site-1']);
  });
  it('under a site, blames the other filters when one is set (#14512)', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [] }));
    render(<NetworkMonitorList siteId="site-1" />);
    expect(await screen.findByTestId('network-monitors-site-empty')).toHaveTextContent('No network checks to show at this site');
    expect(screen.getByTestId('network-monitors-site-empty')).toHaveTextContent(/all organizations.*neither a site nor an asset/);
    filterByStatus();
    expect(await screen.findByText('No network checks at this site match the other filters')).toBeInTheDocument();
  });
});

describe('NetworkMonitorList — what a check checks', () => {
  const wire = (assets: () => Response) => vi.mocked(fetchWithAuth).mockImplementation(async (url) => (
    String(url).startsWith('/monitoring/assets') ? assets() : json({ data: [row({ assetId: 'asset-1' }), row({ id: 'nm-2', name: 'Website' })] })));

  it('names and links the network asset and its site', async () => {
    wire(() => json({ data: [{ id: 'asset-1', label: 'Core switch', hostname: 'sw1', ipAddress: '10.0.0.1', siteId: 'site-1' }] }));
    render(<NetworkMonitorList />);
    expect((await screen.findAllByRole('link', { name: 'Core switch' }))[0]).toHaveAttribute('href', '/devices/network/asset-1');
    expect(screen.getAllByRole('link', { name: 'HQ' })[0]).toHaveAttribute('href', '/sites/site-1');
  });

  it('still opens the asset when its name could not be read', async () => {
    wire(() => new Response('{}', { status: 500 }));
    render(<NetworkMonitorList />);
    expect((await screen.findAllByRole('link', { name: 'Open network asset' }))[0]).toHaveAttribute('href', '/devices/network/asset-1');
  });
});

describe('NetworkMonitorList — filters in the address', () => {
  const answer = () => vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [row({ pollingInterval: 90 })] }));

  it('reads once, with the filters of the address, and writes a change back', async () => {
    window.history.replaceState(null, '', '/monitoring#results&checkType=http_check&checkStatus=offline');
    answer();
    render(<NetworkMonitorList />);
    await screen.findAllByText('Gateway');
    expect(vi.mocked(fetchWithAuth).mock.calls.map(([url]) => url)).toEqual(['/monitors?orgId=org-1&monitorType=http_check&status=offline']);
    // The old keys became the shared list's one filter.
    expect(window.location.hash).toMatch(/^#results&checks\.filters=[^&]+$/);
    fireEvent.click(screen.getByRole('button', { name: /Remove.*Offline/ }));
    await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls.at(-1)?.[0]).toBe('/monitors?orgId=org-1&monitorType=http_check'));
    await screen.findAllByText('Gateway');
  });

  it('says that a filter hides the checks, not that there are none', async () => {
    window.history.replaceState(null, '', '/monitoring#results&checkStatus=offline');
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [] }));
    render(<NetworkMonitorList />);
    fireEvent.click(await screen.findByTestId('network-monitors-no-match-clear-filters'));
    expect(window.location.hash).toBe('#results');
    expect(await screen.findByText(/No network checks yet/)).toBeInTheDocument();
  });

  it('says a polling interval whole', async () => {
    answer();
    render(<NetworkMonitorList />);
    expect(await screen.findAllByText('1m 30s')).not.toHaveLength(0);
  });
});

describe('NetworkMonitorList — a read that failed', () => {
  const failing = (status = 500) => vi.mocked(fetchWithAuth).mockImplementation(async () => new Response('{}', { status }));
  const answering = (rows: unknown[] = [row()]) => vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: rows }));

  it('says so in place of the list, keeps the conversion banner, and reads again on Retry', async () => {
    failing();
    render(<NetworkMonitorList />);
    const state = await screen.findByTestId('network-monitors-load-error');
    expect(screen.queryByText(/No network checks/i)).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByTestId('conversion-banner')).toBeInTheDocument();
    answering();
    fireEvent.click(within(state).getByRole('button', { name: 'Retry' }));
    expect(await screen.findAllByText('Gateway')).not.toHaveLength(0);
    expect(screen.queryByTestId('network-monitors-load-error')).toBeNull();
  });
  it('a read that took too long says what was read', async () => {
    failing(504);
    render(<NetworkMonitorList />);
    expect(await screen.findByTestId('network-monitors-load-error')).toHaveTextContent('Failed to fetch monitors');
    expect(screen.getByTestId('network-monitors-load-error')).toHaveTextContent('Try again in a moment.');
  });
  it('a refusal offers no Retry', async () => {
    failing(403);
    render(<NetworkMonitorList />);
    const state = await screen.findByTestId('network-monitors-load-error');
    expect(within(state).queryByRole('button', { name: 'Retry' })).toBeNull();
  });
  it('a failed refresh keeps the rows and says once that they may be old', async () => {
    answering();
    render(<NetworkMonitorList />);
    await screen.findAllByText('Gateway');
    failing();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByTestId('network-checks-stale')).toBeInTheDocument();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getAllByText('Gateway')).not.toHaveLength(0);
    answering([row({ name: 'Core' })]);
    fireEvent.click(screen.getByTestId('network-checks-stale-retry'));
    expect(await screen.findAllByText('Core')).not.toHaveLength(0);
    expect(screen.queryByTestId('network-checks-stale')).toBeNull();
  });
  it('rows that a refusal took away do not come back with the next failure', async () => {
    answering();
    render(<NetworkMonitorList />);
    await screen.findAllByText('Gateway');
    failing(403);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByText('Gateway')).toBeNull());
    failing();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('Gateway')).toBeNull();
  });
  it('a failed read under another filter does not leave the rows of the first', async () => {
    answering();
    render(<NetworkMonitorList />);
    await screen.findAllByText('Gateway');
    failing();
    filterByStatus();
    expect(await screen.findByTestId('network-monitors-load-error')).toBeInTheDocument();
    expect(screen.queryByText('Gateway')).toBeNull();
  });
});
