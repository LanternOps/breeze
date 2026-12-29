// apps/web/src/components/monitoring/MonitoringAssetsDashboard.test.tsx
import '@/lib/i18n';

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import MonitoringAssetsDashboard from './MonitoringAssetsDashboard';
import { fetchWithAuth } from '@/stores/auth';
import { navigateTo } from '@/lib/navigation';

vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: (sel: (s: unknown) => unknown) => sel({ currentOrgId: 'org-1' }) }));
vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const navigateMock = vi.mocked(navigateTo);
const res = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

const baseAsset = {
  id: 'asset-1',
  hostname: 'core-sw-01',
  ipAddress: '10.0.0.2',
  assetType: 'switch',
  lastSeenAt: minutesAgo(5),
  monitoring: { configured: true, active: true },
  snmp: {
    configured: true, deviceId: 'snmp-1', snmpVersion: 'v2c', templateId: 't-1',
    pollingInterval: 300, port: 161, isActive: true, lastPolled: minutesAgo(2), lastStatus: 'online',
  },
  network: { configured: true, totalCount: 2, activeCount: 2 },
  reachability: { state: 'responding', source: 'snmp', observedAt: minutesAgo(2), lastKnown: null },
};

function wire(assets: unknown[] = [baseAsset]) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method) return Promise.resolve(res({ success: true }));
    if (url.startsWith('/monitoring/assets')) return Promise.resolve(res({ data: assets }));
    if (url === '/snmp/templates') return Promise.resolve(res({ templates: [] }));
    return Promise.resolve(res({}));
  });
}

const writes = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit)?.method);

beforeEach(() => {
  window.history.replaceState(null, '', '/monitoring#assets');
  fetchMock.mockReset();
  navigateMock.mockReset();
});

describe.each(['responsive-table-desktop', 'responsive-table-cards'])('%s', (surface) => {
  const row = async () => within(await screen.findByTestId(surface));

  describe('MonitoringAssetsDashboard — reachability and collection columns (W01 fields)', () => {
    it('names an asset by the label it was added with, not its IP (#11824)', async () => {
      wire([{ ...baseAsset, hostname: null, label: 'QA sweep printer' }]);
      render(<MonitoringAssetsDashboard />);

      expect(await (await row()).findByText('QA sweep printer')).toBeInTheDocument();
    });

    it('names the source and the age, never a bare "Online"', async () => {
      wire();
      render(<MonitoringAssetsDashboard />);

      const cell = await (await row()).findByTestId('monitoring-asset-reachability-asset-1');
      expect(cell.textContent).toMatch(/Responding · SNMP \d+ ?m\w*\.? ago/);
      expect((await row()).queryByText('Online')).not.toBeInTheDocument();
      expect(cell.textContent).not.toBe('Online');
      expect(cell.textContent).not.toMatch(/\bOnline\b/);
    });

    it('renders an explicit unknown when the API has no reachability yet (pre-W01)', async () => {
      const { reachability, ...withoutReachability } = baseAsset;
      wire([withoutReachability]);
      render(<MonitoringAssetsDashboard />);

      const cell = await (await row()).findByTestId('monitoring-asset-reachability-asset-1');
      expect(cell).toHaveTextContent('—');
      expect(cell).toHaveAttribute('aria-label', 'unknown');
    });

    it('states each timestamp once per row: SNMP reachability already carries the poll age', async () => {
      // The row used to read "Last seen 21h ago", "Responding · SNMP Just
      // now", "Last polled Just now" and "Last polled Just now" — four ages,
      // three of them the same fact, one of them a discovery-scan time that
      // read like the device had gone quiet.
      wire();
      render(<MonitoringAssetsDashboard />);

      const cell = await (await row()).findByTestId('monitoring-asset-collection-asset-1');
      expect(cell.textContent).toMatch(/Collecting/);
      expect((await screen.findByTestId(surface)).textContent).not.toMatch(/Last polled|Last seen/);
    });

    it('keeps the poll age on the collection cell when reachability came from another source', async () => {
      wire([{ ...baseAsset, reachability: { state: 'responding', source: 'network_check', observedAt: minutesAgo(1), lastKnown: null } }]);
      render(<MonitoringAssetsDashboard />);

      const cell = await (await row()).findByTestId('monitoring-asset-collection-asset-1');
      expect(cell.textContent).toMatch(/Last polled \d+ ?m\w*\.? ago/);
      expect((await screen.findByTestId(surface)).textContent?.match(/Last polled/g)).toHaveLength(1);
    });

    it('reports W01\'s no_template status as its own state, not as a failure', async () => {
      wire([{ ...baseAsset, snmp: { ...baseAsset.snmp, lastStatus: 'no_template' } }]);
      render(<MonitoringAssetsDashboard />);

      expect(await (await row()).findByTestId('monitoring-asset-collection-asset-1')).toHaveTextContent('No template');
    });

    it('reports a paused poller as paused and a never-polled one as never polled', async () => {
      wire([
        { ...baseAsset, id: 'a-paused', snmp: { ...baseAsset.snmp, isActive: false } },
        { ...baseAsset, id: 'a-new', snmp: { ...baseAsset.snmp, lastPolled: null, lastStatus: null } },
      ]);
      render(<MonitoringAssetsDashboard />);

      expect(await (await row()).findByTestId('monitoring-asset-collection-a-paused')).toHaveTextContent('Paused');
      expect((await row()).getByTestId('monitoring-asset-collection-a-new')).toHaveTextContent('Never polled');
    });
  });

  describe('MonitoringAssetsDashboard — row actions', () => {
    const openMenu = async () => fireEvent.click(await (await row()).findByTestId('network-row-menu-asset-1'));

    it('links the asset to its record, and the menu to its record and settings', async () => {
      wire();
      render(<MonitoringAssetsDashboard />);

      expect(await (await row()).findByRole('link', { name: 'core-sw-01' })).toHaveAttribute('href', '/devices/network/asset-1');
      expect((await row()).getByRole('button', { name: 'Open Web UI' })).toBeInTheDocument();
      await openMenu();
      expect(screen.getByTestId('network-row-open-asset-1')).toHaveAttribute('href', '/devices/network/asset-1');
      expect(screen.getByTestId('network-row-settings-asset-1')).toHaveAttribute('href', '/devices/network/asset-1#overview/settings/monitoring');
      expect(fetchMock.mock.calls.some(([url]) => url.startsWith('/discovery/'))).toBe(false);
    });

    it('pauses SNMP polling through the mutation hook and reads the list again', async () => {
      wire();
      render(<MonitoringAssetsDashboard />);

      await openMenu();
      fireEvent.click(screen.getByTestId('network-row-pause-asset-1'));

      await waitFor(() => expect(writes()).toHaveLength(1));
      expect(writes()[0]![0]).toBe('/monitoring/assets/asset-1/snmp');
      expect((writes()[0]![1] as RequestInit).method).toBe('PATCH');
      expect(JSON.parse((writes()[0]![1] as RequestInit).body as string)).toEqual({ isActive: false });
      await waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) => url.startsWith('/monitoring/assets') && !init?.method)).toHaveLength(2));
    });

    it('resumes a paused poller with isActive:true', async () => {
      wire([{ ...baseAsset, snmp: { ...baseAsset.snmp, isActive: false } }]);
      render(<MonitoringAssetsDashboard />);

      await openMenu();
      fireEvent.click(screen.getByTestId('network-row-resume-asset-1'));

      await waitFor(() => expect(writes()).toHaveLength(1));
      expect(JSON.parse((writes()[0]![1] as RequestInit).body as string)).toEqual({ isActive: true });
    });

    it('disables only SNMP, after a question that names the asset with its address', async () => {
      wire([{ ...baseAsset, label: 'Core switch' }]);
      render(<MonitoringAssetsDashboard />);

      await openMenu();
      fireEvent.click(screen.getByTestId('network-row-disable-asset-1'));
      expect(await screen.findByRole('dialog')).toHaveTextContent('Core switch (10.0.0.2)');
      expect(writes()).toHaveLength(0);
      fireEvent.click(screen.getByTestId('network-row-disable-confirm'));

      await waitFor(() => expect(writes()).toHaveLength(1));
      expect(writes()[0]![0]).toBe('/monitoring/assets/asset-1/snmp');
      expect(JSON.parse((writes()[0]![1] as RequestInit).body as string)).toEqual({ isActive: false });
    });

    it.each([
      { configured: false, isActive: false },
      { configured: false, isActive: true },
      { configured: true, isActive: false },
    ])('hides SNMP disable when SNMP is $configured configured and $isActive active', async (snmp) => {
      wire([{ ...baseAsset, snmp: { ...baseAsset.snmp, ...snmp } }]);
      render(<MonitoringAssetsDashboard />);

      await openMenu();
      expect(screen.getByTestId('network-row-settings-asset-1')).toBeInTheDocument();
      expect(screen.queryByTestId('network-row-disable-asset-1')).not.toBeInTheDocument();
      expect(writes()).toHaveLength(0);
    });
  });

  describe('MonitoringAssetsDashboard — the ?assetId deep link still lands somewhere', () => {
    it('redirects to the device page settings rather than opening a panel', async () => {
      wire();
      render(<MonitoringAssetsDashboard initialAssetId="asset-9" />);

      await waitFor(() =>
        expect(navigateMock).toHaveBeenCalledWith('/devices/network/asset-9#overview/settings/monitoring', { replace: true }),
      );
    });

    it('never fetches the per-asset detail endpoint any more', async () => {
      wire();
      render(<MonitoringAssetsDashboard />);
      await (await row()).findByTestId('monitoring-asset-reachability-asset-1');

      expect(fetchMock.mock.calls.some(([url]) => url === '/monitoring/assets/asset-1')).toBe(false);
    });
  });

  describe('MonitoringAssetsDashboard — asset type label (#9646)', () => {
    it('shows the translated type label, not the raw enum', async () => {
      wire([{ ...baseAsset, assetType: 'access_point' }]);
      render(<MonitoringAssetsDashboard />);

      const scope = await row();
      expect(await scope.findByText('Access Point')).toBeInTheDocument();
      expect(scope.queryByText(/access_point/i)).not.toBeInTheDocument();
    });
  });

});

describe('MonitoringAssetsDashboard — tiles, filters and the address', () => {
  const snmp = (over: object) => ({ ...baseAsset.snmp, ...over });
  const FLEET = [
    { ...baseAsset, id: 'ok', hostname: 'core-switch' },
    { ...baseAsset, id: 'cut', hostname: 'edge-router', assetType: 'router', snmp: snmp({ lastStatus: 'warning' }) },
    { ...baseAsset, id: 'tpl', hostname: 'lab-printer', assetType: 'printer', snmp: snmp({ lastStatus: 'no_template', lastPolled: null }) },
    { ...baseAsset, id: 'agent', hostname: 'branch-ap', assetType: 'access_point', snmp: snmp({ lastStatus: 'no_agent_in_site', lastPolled: null }) },
    { ...baseAsset, id: 'off', hostname: 'old-nas', assetType: 'nas', monitoring: { configured: true, active: false }, snmp: snmp({ isActive: false, lastStatus: 'offline' }) },
  ];
  const rows = async () => {
    const table = within(await screen.findByTestId('responsive-table-desktop'));
    return table.queryAllByTestId(/^monitoring-asset-reachability-/).map((el) => el.dataset.testid!.replace('monitoring-asset-reachability-', ''));
  };
  const tile = (id: string) => screen.getByTestId(`monitoring-tile-${id}`);

  it('counts every asset whose SNMP polling fails, also one that is not polled at all', async () => {
    wire(FLEET);
    render(<MonitoringAssetsDashboard />);
    expect(await rows()).toHaveLength(5);
    // A warning, no template, and no agent in the site; the paused one does not count.
    expect(tile('attention')).toHaveTextContent('3');
    expect(within(screen.getByTestId('responsive-table-desktop')).getByTestId('monitoring-asset-collection-agent')).toHaveTextContent('No agent in the site');
  });

  it.each([
    ['configured', ['ok', 'cut', 'tpl', 'agent', 'off']],
    ['active', ['ok', 'cut', 'tpl', 'agent']],
    ['paused', ['off']],
    ['attention', ['cut', 'tpl', 'agent']],
  ])('the %s tile lists the assets it counts, and a second press all of them', async (id, expected) => {
    window.location.hash = '#assets&q=nothing-like-it';
    wire(FLEET);
    render(<MonitoringAssetsDashboard />);
    await screen.findByTestId('monitoring-assets-summary');
    expect(tile(id)).toHaveTextContent(String(expected.length));
    fireEvent.click(tile(id));
    expect(await rows()).toEqual(expected);
    expect(tile(id)).toHaveAttribute('aria-pressed', 'true');
    expect(window.location.hash).toBe(`#assets&state=${id}`);
    fireEvent.click(tile(id));
    expect(await rows()).toHaveLength(5);
    expect(window.location.hash).toBe('#assets');
  });

  it('calls an asset failing when its polls brought nothing yet, and partial when they once did', async () => {
    wire([{ ...baseAsset, id: 'never', snmp: snmp({ lastStatus: 'warning', lastPolled: null }) }, { ...baseAsset, id: 'once', snmp: snmp({ lastStatus: 'warning' }) }]);
    render(<MonitoringAssetsDashboard />);
    expect(await rows()).toHaveLength(2);
    const collection = (id: string) => within(screen.getByTestId('responsive-table-desktop')).getByTestId(`monitoring-asset-collection-${id}`);
    expect(collection('never')).toHaveTextContent('Failing');
    expect(collection('once')).toHaveTextContent('Partial');
  });

  it('the last tile says that it counts without the filters', async () => {
    window.location.hash = '#assets&q=edge';
    wire(FLEET);
    render(<MonitoringAssetsDashboard />);
    expect(await rows()).toEqual(['cut']);
    expect(tile('all')).toHaveTextContent('Without filters');
    expect(tile('all')).toHaveTextContent('5');
    fireEvent.click(tile('all'));
    expect(await rows()).toHaveLength(5);
  });

  it('is searched by name and address, and narrowed by type', async () => {
    wire([...FLEET, { ...baseAsset, id: 'ip', hostname: null, ipAddress: '192.168.7.9' }]);
    render(<MonitoringAssetsDashboard />);
    const box = await screen.findByRole('textbox', { name: 'Search name or IP address' });
    fireEvent.change(box, { target: { value: '192.168.7' } });
    fireEvent.blur(box); // Leaving the box sends the search at once.
    expect(await rows()).toEqual(['ip']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Type' }), { target: { value: 'printer' } });
    const table = within(screen.getByTestId('responsive-table-desktop'));
    expect(table.getByTestId('monitoring-assets-no-match')).toBeInTheDocument();
    fireEvent.click(table.getByTestId('monitoring-assets-no-match-clear-filters'));
    expect(await rows()).toHaveLength(6);
  });

  it('keeps the filters and "all discovered assets" over a reload', async () => {
    wire(FLEET);
    const { unmount } = render(<MonitoringAssetsDashboard />);
    await rows();
    fireEvent.click(screen.getByRole('button', { name: 'Showing monitored assets' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Type' }), { target: { value: 'router' } });
    unmount();
    fetchMock.mockClear();
    render(<MonitoringAssetsDashboard />);
    expect(await rows()).toEqual(['cut']);
    const reads = fetchMock.mock.calls.map(([url]) => String(url)).filter((u) => u.startsWith('/monitoring/assets'));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain('includeUnconfigured=true');
  });

  it.each([[90, '1m 30s'], [5400, '1h 30m'], [300, '5m'], [45, '45s'], [86400, '24h']])('says an interval of %i seconds whole', async (pollingInterval, text) => {
    wire([{ ...baseAsset, snmp: snmp({ pollingInterval }) }]);
    render(<MonitoringAssetsDashboard />);
    await rows();
    expect(screen.getAllByText(new RegExp(`every ${text}$`)).length).toBeGreaterThan(0);
  });
});

describe('MonitoringAssetsDashboard — an action that outlives the site filter (#14512)', () => {
  it.each(['pause', 'disable'])('%s started under the site refreshes the full list once the site is gone', async (action) => {
    let finish!: (r: Response) => void;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => (init?.method
      ? new Promise<Response>((resolve) => { finish = resolve; })
      : Promise.resolve(res({ data: [baseAsset] }))));
    const { rerender } = render(<MonitoringAssetsDashboard siteId="site-1" />);
    fireEvent.click((await screen.findAllByTestId('network-row-menu-asset-1'))[0]!);
    fireEvent.click(screen.getByTestId(`network-row-${action}-asset-1`));
    if (action === 'disable') fireEvent.click(await screen.findByTestId('network-row-disable-confirm'));
    await waitFor(() => expect(writes()).toHaveLength(1));
    rerender(<MonitoringAssetsDashboard />);
    await waitFor(() => expect(fetchMock.mock.lastCall![0]).toBe('/monitoring/assets?orgId=org-1'));
    const before = fetchMock.mock.calls.length;
    finish(res({ success: true }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
    expect(fetchMock.mock.calls.slice(before).map(([url]) => url)).toEqual(['/monitoring/assets?orgId=org-1']);
  });
});

describe('MonitoringAssetsDashboard — a read that failed', () => {
  const failing = (status = 500) => fetchMock.mockImplementation(() => Promise.resolve(res({}, status)));
  const summary = () => screen.queryByTestId('monitoring-assets-summary');

  it('says so in place of the figures and the list, and reads again on Retry', async () => {
    failing();
    render(<MonitoringAssetsDashboard />);
    const state = await screen.findByTestId('monitoring-assets-load-error');
    expect(summary()).toBeNull();
    expect(screen.queryByText('No assets found.')).toBeNull();
    expect(screen.queryByTestId('responsive-table')).toBeNull();
    wire();
    fireEvent.click(within(state).getByRole('button', { name: 'Retry' }));
    expect(await screen.findAllByText('core-sw-01')).not.toHaveLength(0);
    expect(summary()).toBeInTheDocument();
    expect(screen.queryByTestId('monitoring-assets-load-error')).toBeNull();
  });

  it('a refusal offers no Retry', async () => {
    failing(403);
    render(<MonitoringAssetsDashboard />);
    const state = await screen.findByTestId('monitoring-assets-load-error');
    expect(within(state).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(summary()).toBeNull();
  });

  it('an answer without a list is a failure, not an empty list', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(res({})));
    render(<MonitoringAssetsDashboard />);
    expect(await screen.findByTestId('monitoring-assets-load-error')).toBeInTheDocument();
  });

  it('a failed refresh keeps the rows below the failure', async () => {
    wire();
    render(<MonitoringAssetsDashboard />);
    await screen.findAllByText('core-sw-01');
    failing();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByTestId('monitoring-assets-load-error')).toBeInTheDocument();
    expect(screen.getAllByText('core-sw-01')).not.toHaveLength(0);
  });

  it('a failed read of all assets does not leave the monitored ones as the answer', async () => {
    wire();
    render(<MonitoringAssetsDashboard />);
    await screen.findAllByText('core-sw-01');
    failing();
    fireEvent.click(screen.getByRole('button', { name: 'Showing monitored assets' }));
    expect(await screen.findByTestId('monitoring-assets-load-error')).toBeInTheDocument();
    expect(screen.queryByText('core-sw-01')).toBeNull();
    expect(summary()).toBeNull();
  });
});

describe('MonitoringAssetsDashboard — sorting', () => {
  const FLEET = [
    { ...baseAsset, id: 'a1', hostname: 'sw-10', ipAddress: '10.0.0.10', assetType: 'switch' },
    { ...baseAsset, id: 'a2', hostname: 'sw-9', ipAddress: '10.0.0.9', assetType: 'printer', snmp: { ...baseAsset.snmp, lastStatus: 'offline' } },
    { ...baseAsset, id: 'a3', hostname: 'ap-1', ipAddress: '10.0.0.200', assetType: 'router', monitoring: { configured: true, active: false } },
  ];
  const names = () => within(screen.getByTestId('responsive-table-desktop')).getAllByRole('link').map((a) => a.textContent);
  const sort = (key: string) => fireEvent.click(screen.getByTestId(`monitoring-assets-sort-${key}`));

  it('sorts by the column that is pressed, turns it round, and goes back to the order of the server', async () => {
    wire(FLEET);
    render(<MonitoringAssetsDashboard />);
    await screen.findByTestId('monitoring-assets-sort-ip');
    await waitFor(() => expect(names()).toEqual(['sw-10', 'sw-9', 'ap-1']));
    sort('ip');
    expect(names()).toEqual(['sw-9', 'sw-10', 'ap-1']);
    sort('ip');
    expect(names()).toEqual(['ap-1', 'sw-10', 'sw-9']);
    expect(screen.getByTestId('monitoring-assets-sort-ip').closest('th')).toHaveAttribute('aria-sort', 'descending');
    sort('ip');
    expect(names()).toEqual(['sw-10', 'sw-9', 'ap-1']);
  });

  it('puts what needs a look first when it sorts by state and by collection', async () => {
    wire(FLEET);
    render(<MonitoringAssetsDashboard />);
    await waitFor(() => expect(names()).toHaveLength(3));
    sort('overall');
    expect(names()[0]).toBe('ap-1');
    sort('collection');
    expect(names()[0]).toBe('sw-9');
  });

  it('keeps the order in the address, beside the filters, and the cards follow it', async () => {
    window.history.replaceState(null, '', '/monitoring#assets&q=sw&sort=-asset');
    wire(FLEET);
    render(<MonitoringAssetsDashboard />);
    await waitFor(() => expect(names()).toEqual(['sw-10', 'sw-9']));
    const cards = within(screen.getByTestId('responsive-table-cards'));
    expect(cards.getAllByRole('link').map((a) => a.textContent)).toEqual(['sw-10', 'sw-9']);
    sort('asset');
    expect(window.location.hash).toBe('#assets&q=sw');
    sort('asset');
    expect(window.location.hash).toBe('#assets&q=sw&sort=asset');
  });

  it('sorts by the name of the type', async () => {
    wire(FLEET);
    render(<MonitoringAssetsDashboard />);
    await waitFor(() => expect(names()).toHaveLength(3));
    sort('type');
    expect(names()).toEqual(['sw-9', 'ap-1', 'sw-10']);
    sort('type');
    expect(names()).toEqual(['sw-10', 'ap-1', 'sw-9']);
  });

  it('shows on the cards which order is on, and changes it there', async () => {
    window.history.replaceState(null, '', '/monitoring#assets&sort=-ip');
    wire(FLEET);
    render(<MonitoringAssetsDashboard />);
    const select = await screen.findByRole('combobox', { name: 'Sort by' });
    expect(select).toHaveDisplayValue('IP, descending');
    expect(select.parentElement).toHaveClass('sm:hidden');
    fireEvent.change(select, { target: { value: 'asset:asc' } });
    expect(window.location.hash).toBe('#assets&sort=asset');
    expect(names()).toEqual(['ap-1', 'sw-9', 'sw-10']);
  });

  it('writes every header of the row in capitals and in one weight', async () => {
    wire(FLEET);
    render(<MonitoringAssetsDashboard />);
    await waitFor(() => expect(names()).toHaveLength(3));
    for (const button of screen.getAllByTestId(/^monitoring-assets-sort-/)) {
      expect(button.closest('th')).toHaveClass('[&>button]:uppercase', 'font-semibold');
    }
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toHaveClass('font-semibold');
  });
});
