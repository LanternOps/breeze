import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DiscoveredAssetList, { type ApiDiscoveryAsset } from './DiscoveredAssetList';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '../../lib/navigation';
import { showToast } from '../shared/Toast';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const res = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const asset = (id: string, over: Partial<ApiDiscoveryAsset> = {}): ApiDiscoveryAsset => ({
  id, hostname: id, ipAddress: '10.0.1.5', assetType: 'switch', approvalStatus: 'pending', isOnline: true,
  profileId: 'p-1', profileName: 'HQ sweep', profileSubnets: ['10.0.1.0/24'], ...over,
});

let assets: ApiDiscoveryAsset[];
let bulk: () => Response;
beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/discovery#assets');
  assets = [asset('sw-1')];
  bulk = () => res({});
  fetchMock.mockImplementation(async (_url, init) => (init?.method === 'POST' ? bulk() : res({ data: assets })));
});

const table = () => within(screen.getByTestId('responsive-table-desktop'));
const show = async (props: Parameters<typeof DiscoveredAssetList>[0] = {}) => {
  const view = render(<DiscoveredAssetList {...props} />);
  await screen.findByTestId('responsive-table-desktop');
  return view;
};

describe('DiscoveredAssetList: find an asset and open it', () => {
  const names = () => table().getAllByTestId('discovered-asset-dot').length;

  it('opens the record from the name and from the row', async () => {
    await show();
    expect(table().getByRole('link', { name: 'sw-1' })).toHaveAttribute('href', '/devices/network/sw-1');
    fireEvent.click(table().getByTestId('discovered-asset-reachability'));
    expect(navigateTo).toHaveBeenCalledWith('/devices/network/sw-1');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a click that ends a text selection does not leave the page', async () => {
    await show();
    for (const view of ['responsive-table-desktop', 'responsive-table-cards']) {
      const address = within(screen.getByTestId(view)).getAllByText(/10\.0\.1\.5/)[0]!;
      window.getSelection()!.selectAllChildren(address);
      fireEvent.click(address);
      expect(navigateTo, view).not.toHaveBeenCalled();
      window.getSelection()!.removeAllRanges();
      fireEvent.click(address);
      expect(navigateTo, view).toHaveBeenCalledWith('/devices/network/sw-1');
      vi.mocked(navigateTo).mockClear();
    }
  });

  it('is searched by name, address and MAC, and the search stays in the address', async () => {
    assets = [asset('sw-1'), asset('cam-2', { label: 'Front door', ipAddress: '10.0.1.77', macAddress: 'aa:bb:cc:dd:ee:ff' })];
    const { unmount } = await show();
    const box = () => screen.getByRole('textbox', { name: 'Search name, IP or MAC address' });
    for (const text of ['front', '1.77', 'DD:EE']) {
      fireEvent.change(box(), { target: { value: text } });
      fireEvent.blur(box()); // Leaving the box sends the search at once.
      expect(decodeURIComponent(window.location.hash)).toBe(`#assets&assets.q=${text}`);
      expect(names()).toBe(1);
      expect(table().getByRole('link', { name: 'Front door' })).toBeInTheDocument();
    }
    unmount();
    await show();
    expect(box()).toHaveValue('DD:EE');
    expect(names()).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    await waitFor(() => expect(names()).toBe(2));
  });
});

describe('DiscoveredAssetList: how old the state is', () => {
  const green = () => table().getByTestId('discovered-asset-dot').className.includes('bg-green-500');
  const state = () => table().getByTestId('discovered-asset-reachability').textContent;

  it('says when a responding asset was observed, and by what', async () => {
    assets = [asset('sw-1', { reachability: { state: 'responding', source: 'network_check', observedAt: hoursAgo(2) } })];
    await show();
    expect(state()).toMatch(/^Responding · network check .*2/);
    expect(green()).toBe(true);
  });

  it('the online flag of an old scan is no live state', async () => {
    assets = [asset('sw-1', { lastSeenAt: hoursAgo(72) })];
    await show();
    expect(state()).toMatch(/^Last seen · scan .*3/);
    expect(green()).toBe(false);
  });

  it('a responding answer without a time does not look current', async () => {
    assets = [asset('sw-1', { reachability: { state: 'responding', source: 'snmp', observedAt: null } })];
    await show();
    expect(green()).toBe(false);
    expect(state()).toBe('No sighting recorded');
  });

  it('a change of the record is not a sighting', async () => {
    assets = [asset('sw-1', { updatedAt: hoursAgo(1), createdAt: hoursAgo(5) })];
    await show();
    expect(state()).toBe('No sighting recorded');
  });
});

describe('DiscoveredAssetList: filters live in the address', () => {
  beforeEach(() => {
    assets = [asset('sw-1'), asset('prn-1', { assetType: 'printer', approvalStatus: 'approved', profileId: 'p-2', profileName: 'Branch sweep', ipAddress: '10.0.2.5', profileSubnets: ['10.0.2.0/24'] })];
  });

  it('a filter survives a reload and is written under the key of the tab', async () => {
    const view = await show();
    fireEvent.click(screen.getByRole('button', { name: /^Branch sweep/ }));
    fireEvent.click(screen.getByRole('button', { name: /^10\.0\.2\.0\/24/ }));
    expect(window.location.hash).toBe('#assets&assets.profile=p-2&assets.subnet=10.0.2.0%2F24');
    view.unmount();
    await show();
    expect(table().getByText('prn-1')).toBeInTheDocument();
    expect(table().queryByText('sw-1')).not.toBeInTheDocument();
  });

  it('a profile without assets is named, and the filter can be taken off', async () => {
    window.history.replaceState(null, '', '/discovery#assets&assets.profile=p-9');
    await show({ profileNames: { 'p-9': 'Lab sweep' } });
    expect(table().getByText('No assets match the current filters.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Lab sweep/ }));
    expect(window.location.hash).toBe('#assets');
    expect(table().getByText('sw-1')).toBeInTheDocument();
  });

  it.each(['status', 'type'])('ignores a %s that is no choice, also a name every object has', async (key) => {
    window.history.replaceState(null, '', `/discovery#assets&assets.${key}=toString`);
    await show();
    expect(table().getByText('sw-1')).toBeInTheDocument();
  });

  it.each([
    ['loading', 'Loading…'],
    ['failed', 'Profile name not available'],
    ['known', 'Unknown profile'],
  ] as const)('a profile without a name, with the profiles %s, reads "%s"', async (profileNamesState, name) => {
    window.history.replaceState(null, '', '/discovery#assets&assets.profile=p-9');
    await show({ profileNames: {}, profileNamesState });
    expect(screen.getByRole('button', { name: new RegExp(`^${name}`) })).toBeInTheDocument();
  });

  it('keeps the site in the address', async () => {
    window.history.replaceState(null, '', '/discovery#assets/site/s-1');
    await show({ siteId: 's-1' });
    fireEvent.click(screen.getByRole('button', { name: /^Pending/ }));
    expect(window.location.hash).toBe('#assets/site/s-1&assets.status=pending');
  });
});

describe('DiscoveredAssetList: approving and dismissing several', () => {
  const decide = async (name: RegExp) => {
    await show();
    fireEvent.click(screen.getByLabelText('Select all visible assets'));
    fireEvent.click(screen.getByRole('button', { name }));
  };
  beforeEach(() => { assets = [asset('sw-1'), asset('sw-2')]; });

  it.each([
    [/Approve selected/, { approvedCount: 2 }, '2 assets approved'],
    [/Dismiss selected/, { dismissedCount: 2 }, '2 assets dismissed'],
    [/Approve selected/, { approvedCount: 1 }, '1 of 2 assets approved. The others were not changed.'],
    [/Dismiss selected/, {}, 'The selected assets were dismissed'],
  ])('%s with the answer %o says "%s"', async (button, body, message) => {
    bulk = () => res(body);
    await decide(button);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message })));
  });

  it('a failure is said, and the selection stays', async () => {
    bulk = () => res({ error: 'No access to one of the assets' }, 403);
    await decide(/Approve selected/);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(screen.getByRole('button', { name: 'Approve selected (2)' })).toBeEnabled();
  });

  it('reads the list that is shown when the answer comes, not the one it started from', async () => {
    let answer: (response: Response) => void = () => {};
    bulk = () => new Promise<Response>((resolve) => { answer = resolve; }) as unknown as Response;
    const view = await show({ siteId: 's-1' });
    fireEvent.click(screen.getByLabelText('Select all visible assets'));
    fireEvent.click(screen.getByRole('button', { name: /Approve selected/ }));
    view.rerender(<DiscoveredAssetList siteId={undefined} />);
    await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)![0])).not.toContain('s-1'));
    const reads = fetchMock.mock.calls.length;
    answer(res({ approvedCount: 2 }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(reads));
    expect(String(fetchMock.mock.calls.at(-1)![0])).not.toContain('s-1');
  });

  it.each([
    ['a 504', () => res(null, 504)],
    ['a lost connection', () => { throw new TypeError('Failed to fetch'); }],
  ])('after %s it says that the outcome is not known, and shows what the server has', async (_name, answer) => {
    bulk = () => { assets = assets.map((a) => ({ ...a, approvalStatus: 'approved' })); return answer(); };
    await decide(/Approve selected/);
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(vi.mocked(showToast).mock.calls[0]![0].message).toMatch(/it is not known whether the selected assets were approved/);
    // Two assets, each with its column and with the same badge folded under the name for narrow screens.
    await waitFor(() => expect(table().getAllByText('Approved')).toHaveLength(4));
    expect(table().queryByText('Pending')).not.toBeInTheDocument();
  });

  it('sends only the ticked rows that are shown', async () => {
    assets = [asset('sw-1'), asset('sw-2', { approvalStatus: 'approved' })];
    bulk = () => res({ dismissedCount: 1 });
    await show();
    fireEvent.click(screen.getByLabelText('Select all visible assets'));
    fireEvent.click(screen.getByRole('button', { name: /^Pending/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss selected (1)' }));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(String(post[1]!.body))).toEqual({ assetIds: ['sw-1'] });
  });

  it('says the limit before the request when more than 200 are ticked', async () => {
    assets = Array.from({ length: 201 }, (_, n) => asset(`sw-${n}`));
    await show();
    fireEvent.click(screen.getByLabelText('Select all visible assets'));
    expect(screen.getByText('At most 200 assets can be changed at once. 201 are selected.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve selected (201)' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Dismiss selected (201)' })).toBeDisabled();
    fireEvent.click(table().getAllByRole('checkbox')[1]!);
    expect(screen.queryByText(/At most 200/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve selected (200)' })).toBeEnabled();
  }, 30_000);
});
