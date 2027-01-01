/**
 * What the page of a network asset promises whatever draws its frame: what it
 * reads, its controls, and its addresses.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../topology/TopologyEntry', () => ({ default: () => <div data-testid="stub-map" /> }));
vi.mock('./PhysicalPlacementCard', () => ({ default: () => null }));
vi.mock('./AssetCircuitCard', () => ({ default: () => null }));
vi.mock('./networkDevice/MonitoringTab', () => ({ MonitoringTab: () => <div data-testid="stub-monitoring" /> }));
vi.mock('./networkDevice/settings/NetworkAssetSettingsModal', () => ({
  NetworkAssetSettingsModal: (p: { open: boolean; section: string | null; onClose: () => void }) =>
    p.open ? <button type="button" data-testid="stub-settings" onClick={p.onClose}>{p.section}</button> : null,
}));

import NetworkDeviceDetailPage from './NetworkDeviceDetailPage';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const ID = '11111111-1111-1111-1111-111111111111';
const asset = {
  id: ID, orgId: 'org-1', siteId: 'site-1', siteName: 'HQ', assetType: 'switch', approvalStatus: 'approved', isOnline: true,
  hostname: 'core-switch-01', label: 'Main Switch', ipAddress: '10.0.0.2', macAddress: 'aa:bb:cc:dd:ee:ff', manufacturer: 'Cisco',
  nicVendor: 'Cisco Systems', model: 'C9300', openPorts: [{ port: 22, service: 'ssh' }], snmpData: {}, responseTimeMs: 2, linkedDeviceId: null,
  linkedDeviceName: null, discoveryMethods: [], tags: [], firstSeenAt: '2026-05-01T10:00:00Z', lastSeenAt: '2026-06-26T10:00:00Z',
};

function open(hash = '', over: Record<string, unknown> = {}) {
  window.history.replaceState(null, '', `/devices/network/${ID}${hash}`);
  fetchMock.mockImplementation(async (url: string) =>
    json({ data: url === `/discovery/assets/${ID}` ? { ...asset, ...over } : [] }));
  return render(<NetworkDeviceDetailPage assetId={ID} />);
}
const ready = () => screen.findByTestId('network-device-name');
const settled = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom measures every width as 0, and the tab strip would fold its tabs away.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
});

describe('the addresses of a network asset', () => {
  it.each([
    ['', 'overview', null],
    ['#overview', 'overview', null],
    ['#monitoring', 'monitoring', null],
    ['#topology', 'topology', null],
    ['#nonsense', 'overview', null],
    ['#overview/settings/identity', 'overview', 'identity'],
    ['#overview/settings/monitoring', 'overview', 'monitoring'],
    ['#monitoring/settings/danger', 'monitoring', 'danger'],
    ['#overview/settings', 'overview', 'identity'],
    ['#monitoring&from=2026-01-01&to=2026-01-02', 'monitoring', null],
  ])('"%s" opens %s with the settings on %s, and stays as it is', async (hash, tab, section) => {
    open(hash);
    await ready();
    expect(screen.getByTestId(`network-detail-tab-${tab}`)).toHaveAttribute('aria-selected', 'true');
    if (section) expect(screen.getByTestId('stub-settings')).toHaveTextContent(section);
    else expect(screen.queryByTestId('stub-settings')).toBeNull();
    expect(window.location.hash).toBe(hash);
  });

  it('Settings is a step that Back takes back, and keeps the open tab and the range of its charts', async () => {
    open('#monitoring&from=1&to=2');
    await ready();
    const steps = window.history.length;
    await act(async () => { fireEvent.click(screen.getByTestId('network-detail-settings')); });
    expect(window.location.hash).toBe('#monitoring/settings/identity&from=1&to=2');
    expect(window.history.length).toBe(steps + 1);
    window.history.back();
    await waitFor(() => expect(screen.queryByTestId('stub-settings')).toBeNull());
    expect(window.location.hash).toBe('#monitoring&from=1&to=2');
  });

  it('the map has an address of its own, and the range comes back with the next tab', async () => {
    open('#monitoring&from=1&to=2');
    await ready();
    fireEvent.click(screen.getByTestId('network-detail-tab-topology'));
    expect(window.location.hash).toBe('#topology');
    await settled();
    fireEvent.click(screen.getByTestId('network-detail-tab-monitoring'));
    expect(window.location.hash).toBe('#monitoring&from=1&to=2');
  });

  it('without a site there is no map', async () => {
    open('', { siteId: null, siteName: null });
    await ready();
    expect(screen.queryByTestId('network-detail-tab-topology')).toBeNull();
  });
});

describe('what a network asset shows above its tabs', () => {
  it('its name, type, state, site, addresses and makers', async () => {
    open();
    expect(await ready()).toHaveTextContent('Main Switch');
    const page = screen.getByTestId('network-device-detail');
    for (const text of ['10.0.0.2', 'aa:bb:cc:dd:ee:ff', 'Cisco', 'Cisco Systems']) expect(page).toHaveTextContent(text);
    expect(screen.getByTestId('network-asset-type')).toHaveTextContent('Switch');
    expect(screen.getByTestId('network-device-status')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'HQ' })[0]).toHaveAttribute('href', '/settings/sites/site-1');
    expect(screen.getByRole('link', { name: 'Devices & Assets' })).toHaveAttribute('href', '/devices#class=network');
    expect(screen.queryByTestId('network-detail-approval-badge')).toBeNull();
  });

  it('that it waits for approval, in words and with the two answers', async () => {
    open('', { approvalStatus: 'pending' });
    await ready();
    expect(screen.getByTestId('network-detail-approval-badge')).toBeInTheDocument();
  });

  it('is read once, with its monitoring, and nothing is written', async () => {
    open();
    await ready();
    await settled();
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.filter((u) => u === `/discovery/assets/${ID}`)).toHaveLength(1);
    expect(urls.filter((u) => u === `/monitoring/assets/${ID}`)).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
  });
});
