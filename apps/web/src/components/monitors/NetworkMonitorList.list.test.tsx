// The list of network checks as the shared list: sort, search, pages, menu and address.
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import NetworkMonitorList from './NetworkMonitorList';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('./NetworkCheckConversionBanner', () => ({ default: () => null }));

const check = (id: string, over = {}) => ({
  id, orgId: 'org-1', assetId: null, name: id, monitorType: 'icmp_ping', target: '10.0.0.1', config: {}, pollingInterval: 60,
  timeout: 5, isActive: true, lastChecked: null, lastStatus: 'online', lastResponseMs: null, lastError: null,
  consecutiveFailures: 0, managedByMonitorId: null, retiredAt: null, createdAt: '', updatedAt: '', ...over,
});
type Row = ReturnType<typeof check>;
let rows: Row[];
const fetchMock = vi.mocked(fetchWithAuth);
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const listReads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/monitors?'));
const names = () => screen.queryAllByTestId(/^network-checks-table-row-/).map((tr) => within(tr).getAllByRole('button')[0]!.textContent);
const signIn = (...permissions: string[]) => useAuthStore.setState({
  user: { id: 'u1', permissions: permissions.map((entry) => ({ resource: entry.split(':')[0], action: entry.split(':')[1] })) } as never, preferencesUnread: false,
});
const chooseOrg = (id: string) => useOrgStore.setState({
  currentOrgId: id, allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Contoso' }, { id: 'org-2', name: 'Fabrikam' }], sites: [],
} as never);

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/monitoring#results');
  signIn('*:*');
  chooseOrg('org-1');
  rows = [
    check('gateway', { lastResponseMs: 9, assetId: 'asset-1' }),
    check('website', { lastResponseMs: 100, target: 'https://example.com', monitorType: 'http_check' }),
    check('dns', { target: 'ns1.example.net', isActive: false }),
  ];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) => {
    const path = String(url);
    if (path.startsWith('/monitoring/assets')) return json({ data: [{ id: 'asset-1', label: 'Core switch', hostname: null, ipAddress: null, siteId: null }] });
    if (path.startsWith('/monitors?')) return json({ data: rows, total: rows.length });
    if (/^\/monitors\/[^/]+$/.test(path)) return json({ data: { ...rows[0], tlsState: null, recentResults: [] } });
    return json({ data: {} });
  });
});
afterEach(() => vi.useRealTimers());

describe('the list of network checks', () => {
  it('starts in the order of the server and sorts all checks by a header', async () => {
    render(<NetworkMonitorList />);
    await waitFor(() => expect(names()).toEqual(['gateway', 'website', 'dns']));
    fireEvent.click(screen.getByTestId('network-checks-table-sort-name'));
    expect(names()).toEqual(['dns', 'gateway', 'website']);
    fireEvent.click(screen.getByTestId('network-checks-table-sort-response'));
    fireEvent.click(screen.getByTestId('network-checks-table-sort-response'));
    // The check without a response stays last.
    expect(names()).toEqual(['website', 'gateway', 'dns']);
    expect(window.location.hash).toContain('checks.sort=response.desc');
    expect(listReads()).toHaveLength(1);
  });

  it.each([['switch', 'gateway'], ['EXAMPLE.net', 'dns'], ['webs', 'website']])('the search %s finds %s, without another read', async (text, found) => {
    render(<NetworkMonitorList />);
    await screen.findAllByRole('link', { name: 'Core switch' });
    fireEvent.change(screen.getByTestId('network-checks-filter-search'), { target: { value: text } });
    await waitFor(() => expect(names()).toEqual([found]));
    expect(window.location.hash).toContain('checks.q=');
    expect(listReads()).toHaveLength(1);
  });

  it('shows 50 checks on a page and the rest on the next', async () => {
    rows = Array.from({ length: 51 }, (_, i) => check(`check ${i + 1}`));
    render(<NetworkMonitorList />);
    await waitFor(() => expect(names()).toHaveLength(50));
    fireEvent.click(within(screen.getByTestId('network-checks')).getByRole('button', { name: 'Next page' }));
    expect(names()).toEqual(['check 51']);
  });

  it('a check that was asked for keeps the page, the sort and the search when the list is read again', async () => {
    rows = Array.from({ length: 51 }, (_, i) => check(`check ${i + 1}`));
    window.history.replaceState(null, '', '/monitoring#results&checks.sort=name.asc&checks.page=2&checks.q=check');
    render(<NetworkMonitorList />);
    await waitFor(() => expect(names()).toHaveLength(1));
    const [name] = names();
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(screen.getAllByTestId(`network-checks-inline-check-${name}`)[0]!); });
    rows = rows.map((row) => ({ ...row, lastStatus: 'offline' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(names()).toEqual([name]);
    expect(screen.getByTestId(`network-checks-table-row-${name}`)).toHaveTextContent('Offline');
    expect(listReads()).toHaveLength(2);
  });

  it('says that a check is switched off', async () => {
    render(<NetworkMonitorList />);
    expect(await screen.findByTestId('network-checks-table-row-dns')).toHaveTextContent('Inactive');
    expect(screen.getByTestId('network-checks-table-row-website')).not.toHaveTextContent('Inactive');
  });

  it('opens the details from the row menu too', async () => {
    render(<NetworkMonitorList />);
    fireEvent.click(within(await screen.findByTestId('network-checks-table-row-gateway')).getByTestId('network-checks-menu-gateway'));
    fireEvent.click(await screen.findByTestId('network-checks-action-details-gateway'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('a filter that matches nothing says so, and Clear brings all back', async () => {
    fetchMock.mockImplementation(async (url) => json({ data: String(url).includes('status=') ? [] : rows }));
    window.history.replaceState(null, '', '/monitoring#results&checkStatus=degraded');
    render(<NetworkMonitorList />);
    fireEvent.click(await screen.findByTestId('network-monitors-no-match-clear-filters'));
    await waitFor(() => expect(names()).toHaveLength(3));
    expect(window.location.hash).not.toMatch(/filters|checkStatus/);
  });

  it('adds a filter from the bar and sends it to the server', async () => {
    render(<NetworkMonitorList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.click(screen.getByTestId('network-checks-filter-add'));
    fireEvent.click(within(screen.getByTestId('network-checks-filter-fields')).getByRole('button', { name: /Status/ }));
    await waitFor(() => expect(listReads().at(-1)).toBe('/monitors?orgId=org-1&status=online'));
  });
});

describe('what a person may do with a check', () => {
  const run = () => screen.queryAllByTestId(/^network-checks-inline-check-/);
  const dialogRun = async () => {
    fireEvent.click(screen.getAllByRole('button', { name: 'gateway' })[0]!);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Close');
    return within(dialog).queryByRole('button', { name: /check now/i });
  };

  it('runs a check with the right to run something on devices', async () => {
    signIn('devices:read', 'devices:execute');
    render(<NetworkMonitorList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    expect(run().length).toBeGreaterThan(0);
    expect(await dialogRun()).not.toBeNull();
  });

  it('without that right neither the row nor the details offer it', async () => {
    signIn('devices:read', 'alerts:write');
    render(<NetworkMonitorList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    expect(run()).toEqual([]);
    expect(await dialogRun()).toBeNull();
  });

  it.each([['alerts:write', 1], ['devices:execute', 0]] as const)('the checks of one asset with %s: %i button for a new one', async (right, buttons) => {
    signIn('devices:read', right);
    render(<NetworkMonitorList assetId="asset-1" />);
    await waitFor(() => expect(names().length).toBeGreaterThan(0));
    expect(screen.queryAllByRole('button', { name: 'New check' })).toHaveLength(buttons);
  });

  it('a check that runs for all organizations is not run from here', async () => {
    rows = [check('shared', { orgId: null }), check('own')];
    render(<NetworkMonitorList />);
    await waitFor(() => expect(names()).toEqual(['shared', 'own']));
    expect(screen.queryByTestId('network-checks-inline-check-shared')).toBeNull();
    expect(screen.getAllByTestId('network-checks-inline-check-own').length).toBeGreaterThan(0);
  });
});

describe('another organization', () => {
  it('shows nothing of the former one: no row, no open check, no late answer', async () => {
    const late: Array<(response: Response) => void> = [];
    render(<NetworkMonitorList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.click(screen.getAllByRole('button', { name: 'gateway' })[0]!);
    await screen.findByRole('dialog');
    fetchMock.mockImplementation((url) => (String(url) === '/monitors?orgId=org-1'
      ? new Promise((resolve) => { late.push(resolve); })
      : Promise.resolve(json({ data: [check('theirs', { orgId: 'org-2' })] }))));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh', hidden: true }));
    await act(async () => chooseOrg('org-2'));
    await waitFor(() => expect(names()).toEqual(['theirs']));
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => late[0]!(json({ data: rows })));
    expect(names()).toEqual(['theirs']);
  });
});
