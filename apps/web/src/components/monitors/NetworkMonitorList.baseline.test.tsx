// What the list of network checks asks for, offers and links to. Written against
// the page's own table, and unchanged by the move to the shared list.
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { navigateTo } from '@/lib/navigation';
import { PALETTE_VIEWS } from '@/lib/palettePages';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { giveTabsRoom } from '@/testUtils/tabWidths';
import MonitoringPage from '../monitoring/MonitoringPage';
import NetworkMonitorList from './NetworkMonitorList';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('./NetworkCheckConversionBanner', () => ({ default: () => null }));
vi.mock('../monitoring/MonitoringAssetsDashboard', () => ({ default: () => null }));

const ORG = 'org-1';
const check = {
  id: 'nm-1', orgId: ORG, assetId: null, name: 'Gateway', monitorType: 'icmp_ping', target: '10.0.0.1', config: {}, pollingInterval: 60,
  timeout: 5, isActive: true, lastChecked: null, lastStatus: 'offline', lastResponseMs: 12.4, lastError: null,
  consecutiveFailures: 0, managedByMonitorId: 'def-1', retiredAt: null, createdAt: '', updatedAt: '',
};
const fetchMock = vi.mocked(fetchWithAuth);
const requests = () => fetchMock.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url)}`).filter((line) => !line.includes('/users/me'));

giveTabsRoom();
beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/monitoring#results');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: ORG, name: 'Contoso' }], sites: [] } as never);
  vi.mocked(navigateTo).mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) => new Response(JSON.stringify(
    String(url) === '/monitors/nm-1' ? { data: { ...check, tlsState: null, recentResults: [] } }
      : String(url).startsWith('/monitors?') ? { data: [check], total: 1 }
        : { data: {} },
  )));
});

describe('the list of network checks', () => {
  it('reads the checks of the organization, without a limit', async () => {
    render(<NetworkMonitorList />);
    await screen.findAllByText('Gateway');
    expect(requests()).toEqual(['GET /monitors?orgId=org-1']);
  });

  it('reads the checks of one asset without naming an organization, and Clear goes back to all', async () => {
    const onClearAsset = vi.fn();
    render(<NetworkMonitorList assetId="asset-1" onClearAsset={onClearAsset} />);
    await screen.findAllByText('Gateway');
    expect(requests()).toEqual(['GET /monitors?assetId=asset-1']);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(requests()).toHaveLength(2));
    expect(requests()[1]).toBe('GET /monitors?orgId=org-1');
    expect(onClearAsset).toHaveBeenCalledOnce();
    await screen.findAllByText('Gateway');
  });

  it('asks for a check now of the one row', async () => {
    render(<NetworkMonitorList />);
    fireEvent.click((await screen.findAllByRole('button', { name: /Run check now/ }))[0]!);
    await waitFor(() => expect(requests()).toContain('POST /monitors/nm-1/check'));
  });

  it('opens the check from its name', async () => {
    render(<NetworkMonitorList />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Gateway' }))[0]!);
    await waitFor(() => expect(requests()).toContain('GET /monitors/nm-1'));
    expect(await screen.findByRole('dialog')).toHaveTextContent('10.0.0.1');
  });

  it('leaves the new check to the head of the page, so there is one button for it', async () => {
    render(<MonitoringPage />);
    await screen.findAllByText('Gateway');
    expect(screen.getAllByRole('button', { name: 'New check' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'New check' }));
    expect(navigateTo).toHaveBeenLastCalledWith('/alerts/monitors/new#kind=network_check');
  });

  it('keeps its own way to a new check where there is none yet', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [], total: 0 })));
    render(<NetworkMonitorList />);
    fireEvent.click(within(await screen.findByTestId('network-monitors-empty')).getByRole('button'));
    expect(navigateTo).toHaveBeenLastCalledWith('/alerts/monitors/new#kind=network_check');
  });

  it('starts a new check in the monitor editor, with the asset of the list', async () => {
    render(<NetworkMonitorList assetId="asset 1" />);
    await screen.findAllByText('Gateway');
    fireEvent.click(screen.getByRole('button', { name: 'New check' }));
    expect(navigateTo).toHaveBeenLastCalledWith('/alerts/monitors/new#kind=network_check&assetId=asset%201');
  });

  it('shows the state and the time of a check before what may lie outside a laptop screen', async () => {
    render(<NetworkMonitorList />);
    await screen.findAllByText('Gateway');
    expect(screen.getAllByRole('columnheader').map((th) => th.textContent?.trim()).slice(0, 9))
      .toEqual(['Name', 'Status', 'Last Checked', 'Response', 'Type', 'Network asset', 'Target', 'Monitor', 'Interval']);
  });
});

describe('addresses that lead to the network checks', () => {
  const open = async (hash: string) => {
    window.history.replaceState(null, '', `/monitoring${hash}`);
    render(<MonitoringPage />);
    await screen.findAllByText('Gateway');
    return requests().filter((line) => line.includes('/monitors'));
  };

  it('the command palette opens all of them', async () => {
    const href = PALETTE_VIEWS.map((page) => page.href).find((entry) => entry.startsWith('/monitoring#results'))!;
    expect(await open(href.slice('/monitoring'.length))).toEqual(['GET /monitors?orgId=org-1']);
  });

  it.each([
    ['#results&checkStatus=offline', 'GET /monitors?orgId=org-1&status=offline'],
    ['#checks&checkType=icmp_ping', 'GET /monitors?orgId=org-1&monitorType=icmp_ping'],
    // A value that the page does not know narrows nothing.
    ['#results&checkType=nonsense&checkStatus=offline', 'GET /monitors?orgId=org-1&status=offline'],
  ])('%s', async (hash, request) => {
    expect(await open(hash)).toEqual([request]);
  });
});
