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
      expect(cell.textContent).toMatch(/Responding · SNMP \d+m ago/);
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
      expect(cell.textContent).toMatch(/Last polled \d+m ago/);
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

describe('MonitoringAssetsDashboard — showAllInitially (#11824)', () => {
  it('lists unmonitored assets from the first read, so a just-added asset is visible', async () => {
    wire();
    render(<MonitoringAssetsDashboard showAllInitially />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const reads = fetchMock.mock.calls.map(([url]) => String(url)).filter((u) => u.startsWith('/monitoring/assets'));
    expect(reads[0]).toContain('includeUnconfigured=true');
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
