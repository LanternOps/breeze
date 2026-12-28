import '@/lib/i18n';

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DiscoveredAssetList, { mapAsset, toDetail, type ApiDiscoveryAsset } from './DiscoveredAssetList';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, ok = true): Response =>
  ({
    ok,
    status: ok ? 200 : 500,
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

// These guard the load-bearing transform seam for #1731: the API now projects
// snmpData, but the modal is fed through mapAsset → toDetail. If either transform
// drops snmpData/discoveryMethods, the SNMP card silently regresses to empty with
// no type error — exactly the bug class this PR fixes. The API test proves the
// server emits the fields and the modal test proves it renders an AssetDetail that
// has them; these tests prove the middle carries them through.

const apiAsset: ApiDiscoveryAsset = {
  id: 'asset-1',
  assetType: 'switch',
  approvalStatus: 'pending',
  isOnline: true,
  hostname: 'core-sw-01',
  ipAddress: '10.0.2.1',
  macAddress: 'aa:bb:cc:dd:ee:ff',
  manufacturer: 'Cisco',
  openPorts: [],
  snmpData: { sysName: 'core-sw-01', sysDescr: 'Cisco IOS', sysObjectId: '1.3.6.1.4.1.9.1.1' },
  discoveryMethods: ['ping', 'snmp'],
  lastSeenAt: '2026-06-22T00:00:00.000Z',
};

describe('DiscoveredAssetList transforms — snmpData seam (#1731)', () => {
  it('mapAsset carries snmpData and discoveryMethods through from the API DTO', () => {
    const mapped = mapAsset(apiAsset);
    expect(mapped.snmpData).toEqual(apiAsset.snmpData);
    expect(mapped.discoveryMethods).toEqual(['ping', 'snmp']);
  });

  it('toDetail preserves snmpData for the detail modal', () => {
    const detail = toDetail(mapAsset(apiAsset));
    expect(detail.snmpData).toEqual(apiAsset.snmpData);
    expect(detail.discoveryMethods).toEqual(['ping', 'snmp']);
  });

  it('toDetail coerces missing snmpData to an empty object (no undefined leak)', () => {
    const detail = toDetail(mapAsset({ ...apiAsset, snmpData: null }));
    expect(detail.snmpData).toEqual({});
  });
});

it('mapAsset carries typeSource and detectedType through', () => {
  const mapped = mapAsset({
    id: 'a1', assetType: 'router', typeSource: 'manual', detectedAssetType: 'workstation'
  } as any);
  expect(mapped.typeSource).toBe('manual');
  expect(mapped.detectedType).toBe('workstation');
});

it('mapAsset defaults typeSource to auto and detectedType to null when absent', () => {
  const mapped = mapAsset({ id: 'a2', assetType: 'server' } as any);
  expect(mapped.typeSource).toBe('auto');
  expect(mapped.detectedType).toBe(null);
});

it('mapAsset falls back to unknown for an unrecognized detectedAssetType', () => {
  const mapped = mapAsset({ id: 'a3', assetType: 'server', detectedAssetType: 'martian-device' } as any);
  expect(mapped.detectedType).toBe('unknown');
});

it('mapAsset defends an invalid typeSource string to auto', () => {
  const mapped = mapAsset({ id: 'a4', assetType: 'server', typeSource: 'garbage' } as any);
  expect(mapped.typeSource).toBe('auto');
});

it('mapAsset preserves a manual typeSource', () => {
  const mapped = mapAsset({ id: 'a5', assetType: 'server', typeSource: 'manual' } as any);
  expect(mapped.typeSource).toBe('manual');
});

// #3261: replaces the old bare check + name with a labeled "Same device as"
// badge, and the modal no longer needs a devices prop (its picker is gone).
describe('DiscoveredAssetList — "Same device as" badge (#3261)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('renders a labeled badge linking to the linked device', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        data: [
          {
            id: 'asset-1',
            assetType: 'workstation',
            approvalStatus: 'approved',
            isOnline: true,
            hostname: 'ws-01',
            ipAddress: '10.0.0.5',
            linkedDeviceId: 'dev-1',
            linkedDeviceName: 'WS-FRONTDESK',
            linkSource: 'auto',
          },
        ],
      }),
    );

    render(<DiscoveredAssetList />);

    // ResponsiveTable renders both a desktop table and a mobile card view of
    // the same row (one hidden via CSS, not the DOM) — assert on the first.
    const badges = await screen.findAllByTestId('discovered-asset-same-device-badge');
    expect(badges.length).toBeGreaterThan(0);
    expect(badges[0]).toHaveTextContent(/^Agent$/);
    expect(badges[0]).not.toHaveTextContent('Same device as');
    expect(badges[0]!.getAttribute('title')).toBe('WS-FRONTDESK');
    expect(badges[0]!.getAttribute('href')).toBe('/devices/dev-1');
  });

  it('renders no badge for an unlinked asset', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        data: [
          {
            id: 'asset-2',
            assetType: 'workstation',
            approvalStatus: 'pending',
            isOnline: true,
            hostname: 'ws-02',
            ipAddress: '10.0.0.6',
            linkedDeviceId: null,
          },
        ],
      }),
    );

    render(<DiscoveredAssetList />);

    await waitFor(() => expect(screen.getAllByText('ws-02').length).toBeGreaterThan(0));
    expect(screen.queryByTestId('discovered-asset-same-device-badge')).not.toBeInTheDocument();
  });

  it('never fetches /devices now that the modal has no device picker to feed', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [] }));

    render(<DiscoveredAssetList />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls.some(([url]) => url === '/devices')).toBe(false);
  });
});



describe('DiscoveredAssetList — settings hand-off and hook-routed triage (W04)', () => {
  const listAsset: ApiDiscoveryAsset = {
    ...apiAsset,
    id: 'asset-7',
    approvalStatus: 'pending',
    openPorts: [{ port: 443, service: 'https' }],
  };

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(jsonResponse({ data: [listAsset] }));
  });

  const openMenu = async () => fireEvent.click((await screen.findAllByTestId('network-row-menu-asset-7'))[0]!);

  it('has the standard row menu and the web page of the asset on the row', async () => {
    render(<DiscoveredAssetList />);
    expect((await screen.findAllByTestId('network-row-open-web-ui-asset-7')).length).toBeGreaterThan(0);
    await openMenu();

    expect(screen.getAllByRole('menuitem').map((item) => item.getAttribute('data-testid'))).toEqual(
      ['open', 'web-ui', 'details', 'settings', 'approve', 'dismiss'].map((id) => `network-row-${id}-asset-7`),
    );
    expect(screen.getByTestId('network-row-open-asset-7')).toHaveAttribute('href', '/devices/network/asset-7');
    expect(screen.getByTestId('network-row-settings-asset-7')).toHaveAttribute('href', '/devices/network/asset-7#overview/settings/monitoring');
    // Neither the press on the menu nor its items open the peek of the row.
    expect(screen.queryByTestId('asset-modal-open-device-page')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/discovery/assets']);
  });

  it('opens the peek from the menu', async () => {
    render(<DiscoveredAssetList />);
    await openMenu();
    fireEvent.click(screen.getByTestId('network-row-details-asset-7'));
    expect(await screen.findByTestId('asset-modal-open-device-page')).toBeInTheDocument();
  });

  it.each([
    ['no web server answered', [{ port: 443, service: 'https', web: null }]],
    ['no port is open', []],
    ['the ports were not scanned', null],
  ])('offers no web page when %s', async (_why, openPorts) => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [{ ...listAsset, openPorts }] }));
    render(<DiscoveredAssetList />);
    await openMenu();
    expect(screen.queryByTestId('network-row-web-ui-asset-7')).toBeNull();
    expect(screen.queryByTestId('network-row-open-web-ui-asset-7')).toBeNull();
  });

  it.each([
    ['a string', 'junk', []],
    ['an object', { port: 80 }, []],
    ['a number', 80, []],
    ['a list with bad entries', [null, 'x', {}, [], { port: '80' }, { port: 0 }, { port: 443, service: 5 }, 22], [{ port: 443, service: '' }, { port: 22, service: '' }]],
  ])('reads open ports that are %s without a failure', (_what, openPorts, expected) => {
    expect(mapAsset({ ...listAsset, openPorts } as unknown as Parameters<typeof mapAsset>[0]).openPorts).toEqual(expected);
  });

  it('still lists the other assets when the ports of one are unreadable', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [{ ...listAsset, id: 'asset-8', openPorts: [null] }, { ...listAsset, id: 'asset-9', openPorts: 'junk' }, listAsset] }));
    render(<DiscoveredAssetList />);
    for (const id of ['asset-7', 'asset-8', 'asset-9']) expect((await screen.findAllByTestId(`network-row-menu-${id}`)).length).toBeGreaterThan(0);
  });

  it('offers no web page for an asset without an address', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [{ ...listAsset, ipAddress: null }] }));
    render(<DiscoveredAssetList />);
    await openMenu();
    expect(screen.queryByTestId('network-row-web-ui-asset-7')).toBeNull();
    expect(screen.queryByTestId('network-row-open-web-ui-asset-7')).toBeNull();
  });

  it('approves through the mutation hook and refetches the list', async () => {
    render(<DiscoveredAssetList />);
    await openMenu();
    fireEvent.click(screen.getByTestId('network-row-approve-asset-7'));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url, init]) =>
        url === '/discovery/assets/asset-7/approve' && (init as RequestInit)?.method === 'PATCH')).toBe(true),
    );
    // One list load on mount, the PATCH, then the reload.
    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([url]) => url === '/discovery/assets').length).toBe(2),
    );
  });

  it('dismisses through the mutation hook', async () => {
    render(<DiscoveredAssetList />);
    await openMenu();
    fireEvent.click(screen.getByTestId('network-row-dismiss-asset-7'));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url, init]) =>
        url === '/discovery/assets/asset-7/dismiss' && (init as RequestInit)?.method === 'PATCH')).toBe(true),
    );
  });

  it('still bulk-approves through the list-level endpoint (deliberately not the hook)', async () => {
    render(<DiscoveredAssetList />);
    fireEvent.click(await screen.findByLabelText('Select all visible assets'));
    fireEvent.click(screen.getByRole('button', { name: /Approve selected/ }));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => url === '/discovery/assets/bulk-approve')).toBe(true),
    );
  });
});

it('preserves API reachability through the list-to-peek transform', () => {
  const reachability = { state: 'responding', source: 'snmp', observedAt: '2026-09-15T10:00:00Z', lastKnown: null } as const;
  expect(toDetail(mapAsset({ ...apiAsset, reachability })).reachability).toEqual(reachability);
});

it('preserves agent-reported BMC provenance through both asset transforms', () => {
  const mapped = mapAsset({ id: 'bmc-1', ipAddress: '192.0.2.10', linkedDeviceId: 'dev-9', linkSource: 'agent_report' });
  expect(mapped.linkSource).toBe('agent_report');
  expect(toDetail(mapped).linkSource).toBe('agent_report');
});

describe('DiscoveredAssetList — site filter (#14519)', () => {
  const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(jsonResponse({ data: [] }));
  });

  it('with siteId it requests /discovery/assets?siteId=', async () => {
    render(<DiscoveredAssetList siteId={SITE} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`/discovery/assets?siteId=${SITE}`]);
  });

  it('a change that ends under another site reads that site, and a late answer for the first one is dropped', async () => {
    const OTHER = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    let finish!: (r: Response) => void;
    let late!: (r: Response) => void;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method) return new Promise((resolve) => { finish = resolve; });
      return Promise.resolve(jsonResponse({ data: [{ ...apiAsset, id: url.includes(OTHER) ? 'b' : 'a', hostname: url.includes(OTHER) ? 'host-b' : 'host-a', approvalStatus: 'pending' }] }));
    });
    const { rerender } = render(<DiscoveredAssetList siteId={SITE} />);
    fireEvent.click((await screen.findAllByTestId('network-row-menu-a'))[0]!);
    fireEvent.click(screen.getByTestId('network-row-approve-a'));
    rerender(<DiscoveredAssetList siteId={OTHER} />);
    await screen.findAllByText('host-b');
    const before = fetchMock.mock.calls.length;
    finish(jsonResponse({ success: true }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(before + 1));
    expect(fetchMock.mock.lastCall![0]).toBe(`/discovery/assets?siteId=${OTHER}`);

    fetchMock.mockImplementation((url: string) => (url.includes(SITE)
      ? new Promise((resolve) => { late = resolve; })
      : Promise.resolve(jsonResponse({ data: [{ ...apiAsset, id: 'b', hostname: 'host-b' }] }))));
    rerender(<DiscoveredAssetList siteId={SITE} />);
    await waitFor(() => expect(fetchMock.mock.lastCall![0]).toBe(`/discovery/assets?siteId=${SITE}`));
    rerender(<DiscoveredAssetList siteId={OTHER} />);
    await waitFor(() => expect(fetchMock.mock.lastCall![0]).toBe(`/discovery/assets?siteId=${OTHER}`));
    late(jsonResponse({ data: [{ ...apiAsset, id: 'a', hostname: 'host-a' }] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryAllByText('host-a')).toHaveLength(0);
    expect(screen.getAllByText('host-b').length).toBeGreaterThan(0);
  });

  it('without siteId it requests the whole list', async () => {
    render(<DiscoveredAssetList />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/discovery/assets']);
  });
});

describe('subnet chips go by the address of the asset', () => {
  const subnets = ['10.0.1.0/24', '10.0.2.0/24'];
  const at = (id: string, ipAddress: string | null, over: Partial<ApiDiscoveryAsset> = {}): ApiDiscoveryAsset => ({
    ...apiAsset, id, hostname: id, ipAddress, profileId: 'p1', profileName: 'HQ sweep', profileSubnets: subnets, ...over,
  });
  const chip = (name: RegExp) => screen.getByRole('button', { name });
  const shown = (id: string) => screen.queryAllByText(id).length > 0;

  const show = async (assets: ApiDiscoveryAsset[]) => {
    window.history.replaceState(null, '', '/discovery');
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(jsonResponse({ data: assets }));
    render(<DiscoveredAssetList />);
    await screen.findAllByText(assets[0]!.id);
  };

  it('counts and shows the assets in the subnet, not all assets of a profile that scans it', async () => {
    await show([at('host-a', '10.0.1.5'), at('host-b', '10.0.2.5'), at('host-c', '10.0.2.6')]);
    expect(chip(/^10\.0\.1\.0\/24/)).toHaveTextContent('10.0.1.0/241');
    expect(chip(/^10\.0\.2\.0\/24/)).toHaveTextContent('10.0.2.0/242');
    fireEvent.click(chip(/^10\.0\.1\.0\/24/));
    expect(shown('host-a')).toBe(true);
    expect(shown('host-b')).toBe(false);
  });

  it('finds an asset by its address when another profile, or none, found it', async () => {
    await show([at('host-a', '10.0.1.5'), at('host-m', '10.0.1.9', { profileId: null, profileName: null, profileSubnets: null })]);
    expect(chip(/^10\.0\.1\.0\/24/)).toHaveTextContent('10.0.1.0/242');
    fireEvent.click(chip(/^10\.0\.1\.0\/24/));
    expect(shown('host-m')).toBe(true);
  });

  it('gives assets without an address their own chip', async () => {
    await show([at('host-a', '10.0.1.5'), at('host-n', null)]);
    expect(chip(/^No address/)).toHaveTextContent('No address1');
    fireEvent.click(chip(/^No address/));
    expect(shown('host-n')).toBe(true);
    expect(shown('host-a')).toBe(false);
  });

  it('puts an address outside every scanned subnet under its own chip', async () => {
    await show([at('host-a', '10.0.1.5'), at('host-x', '192.168.9.9'), at('host-6', '2001:db8::1')]);
    expect(chip(/^Other subnets/)).toHaveTextContent('Other subnets2');
    fireEvent.click(chip(/^Other subnets/));
    expect(shown('host-x')).toBe(true);
    expect(shown('host-6')).toBe(true);
    expect(shown('host-a')).toBe(false);
  });
});
