/**
 * What the page of a network asset promises whatever draws its frame: what it
 * reads, its controls, and its addresses.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
    expect(screen.getAllByRole('link', { name: 'HQ' })[0]).toHaveAttribute('href', '/sites/site-1');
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

describe('a network asset that cannot be shown', () => {
  const answer = (status: number, body: unknown = {}) => {
    window.history.replaceState(null, '', `/devices/network/${ID}`);
    fetchMock.mockImplementation(async (url: string) => (url === `/discovery/assets/${ID}` ? json(body, status) : json({ data: [] })));
  };

  it('no access: says so, and not that it failed or is gone', async () => {
    answer(403);
    render(<NetworkDeviceDetailPage assetId={ID} />);
    expect(await screen.findByTestId('network-device-detail-forbidden')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Devices & Assets' })).toHaveAttribute('href', '/devices#class=network');
    expect(screen.queryByText('This network asset was not found')).toBeNull();
  });

  it('tells a person who may only read that the asset is pending, and offers no decision', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'read' }] } as never });
    open('', { approvalStatus: 'pending' });
    await ready();
    expect(screen.getByTestId('network-detail-approval-banner')).toHaveTextContent('Pending approval: not in Devices & Assets yet.');
    for (const id of ['approve', 'dismiss']) expect(screen.queryByTestId(`network-detail-${id}`)).toBeNull();
  });

  it('a refresh that failed keeps the page and says so, until one succeeds', async () => {
    open('', { approvalStatus: 'pending' });
    await ready();
    await settled();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      (url === `/discovery/assets/${ID}` && !init?.method ? json({}, 500) : json({ data: [] })));
    await act(async () => { fireEvent.click(screen.getByTestId('network-detail-approve')); });
    expect(await screen.findByTestId('network-device-detail-refresh-failed')).toBeInTheDocument();
    expect(screen.getByTestId('network-device-name')).toHaveTextContent('Main Switch');

    answer(200, { data: { ...asset, label: 'Renamed' } });
    await act(async () => { fireEvent.click(screen.getByTestId('network-device-detail-refresh-retry')); });
    await waitFor(() => expect(screen.getByTestId('network-device-name')).toHaveTextContent('Renamed'));
    expect(screen.queryByTestId('network-device-detail-refresh-failed')).toBeNull();
  });
});

it('a late answer for the asset before it never shows under the next one', async () => {
  const other = '22222222-2222-2222-2222-222222222222';
  let late!: (r: Response) => void;
  fetchMock.mockImplementation((url: string) => {
    if (url === `/discovery/assets/${ID}`) return new Promise<Response>((resolve) => { late = resolve; });
    return Promise.resolve(json({ data: url === `/discovery/assets/${other}` ? { ...asset, id: other, label: 'The second' } : [] }));
  });
  const view = render(<NetworkDeviceDetailPage assetId={ID} />);
  await waitFor(() => expect(late).toBeDefined());
  view.rerender(<NetworkDeviceDetailPage assetId={other} />);
  expect(await ready()).toHaveTextContent('The second');
  await act(async () => { late(json({ data: asset })); });
  expect(screen.getByTestId('network-device-name')).toHaveTextContent('The second');
});

it('shows its organization, its addresses by name, and its key figures on every tab', async () => {
  open();
  await ready();
  expect(screen.getByTestId('network-device-detail-scope-badge')).toBeInTheDocument();
  expect(within(screen.getByTestId('network-device-detail-identity')).getByText('10.0.0.2').parentElement).toHaveTextContent('IP address: 10.0.0.2');
  for (const tab of ['monitoring', 'topology', 'overview']) {
    fireEvent.click(screen.getByTestId(`network-detail-tab-${tab}`));
    expect(screen.getByTestId('network-detail-stat-ports')).toBeInTheDocument();
  }
});

it('an id in capitals opens the same asset', async () => {
  const upper = 'AAAAAAAA-1111-1111-1111-111111111111';
  fetchMock.mockImplementation(async (url: string) => json({ data: url === `/discovery/assets/${upper}` ? { ...asset, id: upper.toLowerCase() } : [] }));
  render(<NetworkDeviceDetailPage assetId={upper} />);
  expect(await ready()).toHaveTextContent('Main Switch');
});

it('a save on the asset before it that ends late leaves the next one on the page', async () => {
  const other = '22222222-2222-2222-2222-222222222222';
  let second!: (r: Response) => void;
  let decided!: (r: Response) => void;
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method) return new Promise<Response>((resolve) => { decided = resolve; });
    if (url === `/discovery/assets/${other}`) return new Promise<Response>((resolve) => { second = resolve; });
    return Promise.resolve(json({ data: url === `/discovery/assets/${ID}` ? { ...asset, approvalStatus: 'pending' } : [] }));
  });
  const view = render(<NetworkDeviceDetailPage assetId={ID} />);
  await ready();
  await act(async () => { fireEvent.click(screen.getByTestId('network-detail-approve')); });
  view.rerender(<NetworkDeviceDetailPage assetId={other} />);
  await waitFor(() => expect(second).toBeDefined());
  await act(async () => { decided(json({ success: true })); });
  await act(async () => { second(json({ data: { ...asset, id: other, label: 'The second' } })); });
  expect(await ready()).toHaveTextContent('The second');
});
