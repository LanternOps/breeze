import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListManagementPostureProjection, DeviceListQuery, DeviceSummary } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from './list/deviceListTestKit';
import { decodeListFilter } from '../shared/list/useListHashState';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { navigateTo } from '@/lib/navigation';
import { HANDOFF_STORAGE_PREFIX } from '@/lib/selectionHandoff';

// The Fleet posture report's drill-down on the shared device list (#13868).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import FleetPostureReport from './FleetPostureReport';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'posture-drilldown-list';
const ORG_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ORG_B = 'bbbbbbbb-0000-4000-8000-000000000001';
const SCANNED = '2026-12-01T09:30:00.000Z';

const totals = {
  totalDevices: 10, neverScanned: 0, stale: 0, scannedNoneDetected: 5, detectedDevices: 5, freshDetectedDevices: 5,
};
const org = (orgId: string, products: Array<{ product: string; status: string }>) => ({
  orgId, ...totals,
  products: products.map((p) => ({ ...p, deviceCount: 2, freshDeviceCount: 2 })),
});
const SUMMARY = (category = 'rmm') => ({
  data: {
    category,
    stalenessDays: 7,
    totals,
    orgs: [
      org(ORG_A, [{ product: 'Datto RMM', status: 'active' }, { product: 'NinjaOne', status: 'installed' }]),
      org(ORG_B, [{ product: 'Datto RMM', status: 'active' }]),
    ],
  },
});

const posture = (over: Partial<DeviceListManagementPostureProjection> = {}): DeviceListManagementPostureProjection => ({
  detected: true, status: 'active', version: '12.4.1', scannedAt: SCANNED, ...over,
});
const ROWS = () => [
  summary(1, { orgId: ORG_A, orgName: 'Alpha Org', projections: { managementPosture: posture() } }),
  summary(2, {
    orgId: ORG_A, orgName: 'Alpha Org',
    projections: { managementPosture: posture({ status: 'installed', version: null, scannedAt: null }) },
  }),
];

function serve(opts: { rows?: DeviceSummary[]; page?: (q: DeviceListQuery) => Response | { rows: DeviceSummary[]; total: number } | undefined } = {}) {
  const rows = opts.rows ?? ROWS();
  return serveDeviceList(fetchMock, (q) => opts.page?.(q) ?? { rows, total: rows.length }, (url) => {
    if (url.startsWith('/devices/management-posture/summary')) {
      const category = new URLSearchParams(url.split('?')[1]).get('category') ?? 'rmm';
      return json(SUMMARY(category));
    }
    if (url.startsWith('/devices/management-posture/devices')) return json({ data: { devices: [], total: 0 } });
    return json({ data: [] });
  });
}

const productRows = () => screen.findAllByTestId('posture-product-row');
const table = () => screen.findByTestId(`${LIST}-table`);
const lastQuery = (server: ReturnType<typeof serve>) => server.queries[server.queries.length - 1];
const listFilter = () => {
  const raw = new URLSearchParams(window.location.hash.slice(1)).get('posture.filters');
  return raw ? decodeListFilter(raw) : null;
};
const legacyCalls = (server: ReturnType<typeof serve>) =>
  server.calls.filter((c) => c.url.startsWith('/devices/management-posture/devices'));

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/devices/posture');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({
    currentOrgId: null, allOrgs: true,
    organizations: [{ id: ORG_A, name: 'Alpha Org' }, { id: ORG_B, name: 'Beta Org' }],
  } as never);
});

describe('the devices behind "Never scanned" and "Stale scans" (F3)', () => {
  const NEVER = { field: 'managementPosture.scannedAt', operator: 'isNull' };
  const STALE = { field: 'managementPosture.scannedAt', operator: 'notWithinLast', value: { amount: 30, unit: 'days' } };
  const counted = { ...totals, neverScanned: 4, stale: 3 };

  function serveCounts(over: Partial<typeof totals> = {}) {
    return serveDeviceList(fetchMock, () => ({ rows: ROWS(), total: 2 }), (url) => {
      if (!url.startsWith('/devices/management-posture/summary')) return json({ data: [] });
      const params = new URLSearchParams(url.split('?')[1]);
      const data = SUMMARY(params.get('category') ?? 'rmm').data;
      return json({ data: { ...data, stalenessDays: Number(params.get('stalenessDays')), totals: { ...counted, ...over } } });
    });
  }

  it('each count opens the list of its devices, over every organization it counts, and closes it', async () => {
    const server = serveCounts();
    render(<FleetPostureReport />);
    const tile = await screen.findByTestId('posture-total-never-scanned');
    expect(tile.closest('button') ?? tile.querySelector('button')).toHaveAttribute('data-print', 'keep'); // A figure to read.
    fireEvent.click(tile);
    await screen.findByTestId('posture-scan-list-table');
    const never = lastQuery(server)!;
    expect(never.filter).toMatchObject({ operator: 'AND', conditions: [NEVER] });
    expect(never.scope?.orgIds).toBeUndefined();
    expect(never.include).toEqual([{ name: 'managementPosture', args: { category: 'rmm' } }]);
    expect(screen.getByTestId('posture-total-never-scanned')).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(screen.getByTestId('posture-total-never-scanned'));
    expect(screen.queryByTestId('posture-scan-list-neverScanned')).toBeNull();
  });

  it('stale uses the window the count was made with, and the organization in the header', async () => {
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    const server = serveCounts();
    render(<FleetPostureReport />);
    await screen.findByTestId('posture-total-stale');
    fireEvent.change(screen.getByTestId('posture-window-select'), { target: { value: '30' } });
    await waitFor(() => expect(server.calls.some((c) => c.url.includes('stalenessDays=30'))).toBe(true));
    fireEvent.click(await screen.findByTestId('posture-total-stale'));
    await screen.findByTestId('posture-scan-list-table');
    expect(lastQuery(server)).toMatchObject({ scope: { orgIds: [ORG_A] }, filter: { operator: 'AND', conditions: [STALE] } });
    expect(screen.getByTestId('posture-scan-list-preset')).toHaveTextContent('Last scan more than 30 days ago');
  });

  it('a count of 0 opens nothing', async () => {
    serveCounts({ neverScanned: 0, stale: 0 });
    render(<FleetPostureReport />);
    expect((await screen.findByTestId('posture-total-stale')).tagName).toBe('DIV');
    expect(screen.getByTestId('posture-total-never-scanned').tagName).toBe('DIV');
  });
});

describe('FleetPostureReport drill-down on the shared device list', () => {
  it('a product row opens and closes its devices from the keyboard, and says which', async () => {
    serve();
    const user = userEvent.setup();
    render(<FleetPostureReport />);
    const row = (await productRows())[0]!;
    const button = within(row).getByRole('button', { name: 'Datto RMM' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    button.focus();
    await user.keyboard('{Enter}');
    await table();
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveFocus();
    await user.keyboard(' ');
    expect(screen.queryByTestId(`${LIST}-table`)).toBeNull();
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  it('reads the devices of the clicked product in that organization only', async () => {
    const server = serve();
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    await table();
    expect(server.queries[0]).toMatchObject({
      scope: { orgIds: [ORG_A] },
      include: [{ name: 'managementPosture', args: { category: 'rmm', product: 'Datto RMM', status: 'active' } }],
      filter: { operator: 'AND', conditions: [{ field: 'managementPosture.detected', operator: 'equals', value: true }] },
    });
    expect(legacyCalls(server)).toHaveLength(0);
    expect(screen.getByTestId(`${LIST}-preset`)).toHaveTextContent('Datto RMM (Active)');
  });

  it('offers the actions of the device list on the ticked devices (F4)', async () => {
    serve();
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    await table();
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-run-script`));
    expect(await screen.findByRole('dialog')).toHaveTextContent('host-1');
    // The scripts of the organization whose devices are ticked, not of the header.
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) =>
      String(url).startsWith('/scripts') && String(url).includes(`orgId=${ORG_A}`))).toBe(true));
  });

  it('offers the scripts of its one organization for all matching devices, also when one was never shown', async () => {
    const server = serve({ page: () => ({ rows: ROWS(), total: 300 }) });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (url !== '/devices/query/targets') return answer(url, init);
      return JSON.parse(String(init!.body)).countOnly
        ? json({ counts: { 'run-script': { eligible: 3, overCap: false, blockReason: null } } })
        : json({ eligibleIds: [uuid(1), uuid(9)], eligibleCount: 2, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
    });
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    await table();
    expect(server.queries[0]).toMatchObject({ scope: { orgIds: [ORG_A] } });
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    const run = await screen.findByTestId(`${LIST}-bulk-action-run-script`);
    await waitFor(() => expect(run).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(run);
    fireEvent.click(await screen.findByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) =>
      String(url).startsWith('/scripts') && String(url).includes(`orgId=${ORG_A}`))).toBe(true));
  });

  it('hands every matching device to the deployment, with the product that chose them (F4)', async () => {
    const rows = ROWS();
    serveDeviceList(fetchMock, () => ({ rows, total: 300 }), (url, body) => {
      if (url.startsWith('/devices/management-posture/summary')) return json(SUMMARY());
      if (url === '/devices/query/targets' && (body as { countOnly?: boolean }).countOnly) {
        return json({ counts: { 'deploy-software': { eligible: 300, overCap: false, blockReason: null } } });
      }
      return json({ data: [] });
    });
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    await table();
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-more`));
    const deploy = await screen.findByTestId(`${LIST}-bulk-action-deploy-software`);
    await waitFor(() => expect(deploy).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(deploy);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(expect.stringMatching(/^\/software#deploy=@/)));
    const stored = Object.entries(window.sessionStorage).find(([key]) => key.startsWith(HANDOFF_STORAGE_PREFIX));
    expect(JSON.parse(stored?.[1] ?? '{}').selection.query).toMatchObject({
      scope: { orgIds: [ORG_A] },
      include: [{ name: 'managementPosture', args: { category: 'rmm', product: 'Datto RMM', status: 'active' } }],
    });
  });

  it('a failed read says so with a retry that reads again', async () => {
    let fail = true;
    const server = serve({ page: () => (fail ? json({ error: 'boom' }, 500) : undefined) });
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    const retry = await screen.findByTestId(`${LIST}-state-retry`);
    const before = server.queries.length;
    fail = false;
    fireEvent.click(retry);
    expect(within(await table()).getByText('host-1')).toBeInTheDocument();
    expect(server.queries.length).toBeGreaterThan(before);
  });

  it('draws detection status, version and last scan, each sorting on the server', async () => {
    const server = serve();
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    const t = await table();
    const one = within(within(t).getByText('host-1').closest('tr')!);
    // The status reads as its label (#13852), as the report's own badges do.
    expect(one.getByTestId(`posture-${uuid(1)}-status`)).toHaveTextContent(/^Active$/);
    expect(one.getByTestId(`posture-${uuid(1)}-version`)).toHaveTextContent('12.4.1');
    expect(one.getByTestId(`posture-${uuid(1)}-scanned`)).toHaveTextContent(
      formatDateTime(new Date(SCANNED), { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    );
    const two = within(within(t).getByText('host-2').closest('tr')!);
    expect(two.getByTestId(`posture-${uuid(2)}-version`).textContent).toBe('—Not reported');
    expect(two.getByTestId(`posture-${uuid(2)}-scanned`).textContent).toBe('—Not reported');
    // The host name still opens the device.
    expect(within(t).getByText('host-1').closest('a')).toHaveAttribute('href', `/devices/${uuid(1)}`);

    for (const [name, key] of [
      ['Detection status', 'managementPosture.status'],
      ['Detected version', 'managementPosture.version'],
      ['Last scan', 'managementPosture.scannedAt'],
    ]) {
      const header = within(await table()).getByRole('columnheader', { name: new RegExp(`^${name}`) });
      fireEvent.click(within(header).getByRole('button'));
      await waitFor(() => expect(lastQuery(server).sort?.key).toBe(key));
    }
  });

  it('offers the projection fields in Add filter, except the one the preset pins', async () => {
    const server = serve();
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    await table();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    // Every row has the product detected (the preset): the field is not offered (#14316).
    expect(screen.queryByTestId('filter-add-field-managementPosture.detected')).toBeNull();
    fireEvent.click(screen.getByTestId('filter-add-field-managementPosture.scannedAt'));
    const scannedThisWeek = { field: 'managementPosture.scannedAt', operator: 'withinLast', value: { amount: 7, unit: 'days' } };
    // The list's own filter, sent after the locked preset.
    await waitFor(() => expect(listFilter()).toEqual({ operator: 'AND', conditions: [scannedThisWeek] }));
    await waitFor(() =>
      expect(lastQuery(server).filter).toEqual({
        operator: 'AND',
        conditions: [{ field: 'managementPosture.detected', operator: 'equals', value: true }, scannedThisWeek],
      }),
    );
  });

  it('has no "Open in Devices" link: the Devices page cannot read the posture filter', async () => {
    serve();
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    await table();
    // Control: the preset and the toolbar are drawn, only the link is not.
    expect(screen.getByTestId(`${LIST}-preset`)).toBeInTheDocument();
    expect(screen.getByTestId(`${LIST}-filters`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
  });

  it('another product reads its own devices, and the previous list state leaves the URL', async () => {
    const server = serve();
    render(<FleetPostureReport />);
    const rows = await productRows();
    fireEvent.click(rows[0]!);
    await table();
    window.history.replaceState(null, '', '/devices/posture#rmm&posture.sort=managementPosture.version.desc&posture.page=2');
    fireEvent.click(rows[1]!);
    await waitFor(() =>
      expect(lastQuery(server).include).toEqual([
        { name: 'managementPosture', args: { category: 'rmm', product: 'NinjaOne', status: 'installed' } },
      ]),
    );
    expect(lastQuery(server).page).toBe(1);
    expect(lastQuery(server).sort).toBeUndefined();
    expect(window.location.hash.startsWith('#rmm')).toBe(true);
    expect(window.location.hash).not.toMatch(/posture\.(sort|page)=/);
    // The other organization's row reads that organization.
    fireEvent.click(rows[2]!);
    await waitFor(() => expect(lastQuery(server).scope).toEqual({ orgIds: [ORG_B] }));
    // Closing the drill-down also clears it.
    window.history.replaceState(null, '', '/devices/posture#rmm&posture.page=3');
    fireEvent.click(rows[2]!);
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-table`)).toBeNull());
    expect(window.location.hash).toBe('#rmm');
  });

  it('another category closes the drill-down without reading the old product under the new category', async () => {
    const server = serve();
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    await table();
    const before = server.queries.length;
    fireEvent.change(screen.getByTestId('posture-category-select'), { target: { value: 'mdm' } });
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-table`)).toBeNull());
    await productRows();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.queries.slice(before)).toEqual([]);
    expect(window.location.hash).toBe('#mdm');
  });

  it('keeps the category of a URL that also carries the list’s keys', async () => {
    window.history.replaceState(null, '', '/devices/posture#mdm&posture.page=2');
    const server = serve();
    render(<FleetPostureReport />);
    await productRows();
    expect(screen.getByTestId('posture-category-select')).toHaveValue('mdm');
    expect(server.calls.some((c) => c.url.includes('/summary?category=mdm'))).toBe(true);
  });

  it('a detection status the scan does not define opens no list', async () => {
    const server = serveDeviceList(fetchMock, () => ({ rows: [], total: 0 }), (url) => {
      if (url.includes('category=remoteAccess')) return json(SUMMARY('remoteAccess'));
      if (url.startsWith('/devices/management-posture/summary')) {
        return json({ data: { ...SUMMARY().data, orgs: [org(ORG_A, [{ product: 'Datto RMM', status: 'retired' }])] } });
      }
      return json({ data: [] });
    });
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    expect(await screen.findByTestId('posture-drilldown-unavailable')).toBeInTheDocument();
    expect(server.queries).toHaveLength(0);
  });
});

describe('the window and the opened list are in the address (SF3)', () => {
  const counted = { ...totals, neverScanned: 4, stale: 3 };

  /** Answers the summary for the category and the window it was asked for. */
  function serveReport(total = 2) {
    return serveDeviceList(fetchMock, () => ({ rows: ROWS(), total }), (url) => {
      if (!url.startsWith('/devices/management-posture/summary')) return json({ data: [] });
      const params = new URLSearchParams(url.split('?')[1]);
      const data = SUMMARY(params.get('category') ?? 'rmm').data;
      return json({ data: { ...data, stalenessDays: Number(params.get('stalenessDays')), totals: counted } });
    });
  }
  const summaries = (server: ReturnType<typeof serveReport>) =>
    server.calls.filter((c) => c.url.includes('/summary?category=rmm')).map((c) => c.url);

  it('a reload shows the same window and the same product of the same organization', async () => {
    serveReport();
    const first = render(<FleetPostureReport />);
    fireEvent.change(await screen.findByTestId('posture-window-select'), { target: { value: '30' } });
    await waitFor(() => expect(window.location.hash).toBe('#window=30'));
    fireEvent.click((await productRows())[2]!);
    await table();
    first.unmount();

    fetchMock.mockReset();
    const server = serveReport();
    render(<FleetPostureReport />);
    await table();
    expect(screen.getByTestId('posture-window-select')).toHaveValue('30');
    expect(summaries(server).at(-1)).toContain('stalenessDays=30');
    expect(lastQuery(server)).toMatchObject({
      scope: { orgIds: [ORG_B] },
      include: [{ name: 'managementPosture', args: { category: 'rmm', product: 'Datto RMM', status: 'active' } }],
    });
  });

  it('a reload keeps the page and the sort of the opened list', async () => {
    window.history.replaceState(
      null, '', `/devices/posture#rmm&open=${ORG_A},NinjaOne,installed&posture.sort=managementPosture.version.desc&posture.page=2`,
    );
    const server = serveReport(120);
    render(<FleetPostureReport />);
    await table();
    expect(lastQuery(server).sort).toEqual({ key: 'managementPosture.version', dir: 'desc' });
    expect(lastQuery(server).page).toBe(2);
    expect(window.location.hash).toContain('posture.sort=');
    expect(window.location.hash).toContain('posture.page=2');
    expect(screen.getByTestId(`${LIST}-pager-range`)).toHaveTextContent('51');
  });

  it('a link opens the devices behind "Stale scans", counted with its window', async () => {
    window.history.replaceState(null, '', '/devices/posture#rmm&window=90&open=stale');
    serveReport();
    render(<FleetPostureReport />);
    await screen.findByTestId('posture-scan-list-table');
    expect(screen.getByTestId('posture-scan-list-preset')).toHaveTextContent('Last scan more than 90 days ago');
  });

  it('does not open the scans of the former organization, with its filters, in another one', async () => {
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    serveReport();
    const first = render(<FleetPostureReport />);
    fireEvent.click(await screen.findByTestId('posture-total-stale'));
    await screen.findByTestId('posture-scan-list-table');
    const address = window.location.hash;
    first.unmount();
    // The same organization: open again. Another one, as Back after a switch: not.
    const second = render(<FleetPostureReport />);
    await screen.findByTestId('posture-scan-list-table');
    second.unmount();
    useOrgStore.setState({ currentOrgId: ORG_B } as never);
    window.history.replaceState(null, '', `/devices/posture${address}`);
    render(<FleetPostureReport />);
    await productRows();
    expect(screen.queryByTestId('posture-scan-list-stale')).toBeNull();
  });

  it('Refresh reads the numbers again and leaves the opened product open', async () => {
    const server = serveReport();
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    await table();
    fireEvent.click(screen.getByTestId('posture-refresh'));
    await waitFor(() => expect(summaries(server)).toHaveLength(2));
    await table();
    expect(screen.getByTestId(`${LIST}-preset`)).toHaveTextContent('Datto RMM (Active)');
  });

  it('another window closes the list that was counted with the former one', async () => {
    serveReport();
    render(<FleetPostureReport />);
    fireEvent.click(await screen.findByTestId('posture-total-stale'));
    await screen.findByTestId('posture-scan-list-table');
    fireEvent.change(screen.getByTestId('posture-window-select'), { target: { value: '14' } });
    await productRows();
    expect(screen.queryByTestId('posture-scan-list-stale')).toBeNull();
    expect(window.location.hash).toBe('#window=14');
  });

  it('another category keeps the window, and Back opens the product again', async () => {
    window.history.replaceState(null, '', `/devices/posture#rmm&window=30&open=${ORG_A},NinjaOne,installed`);
    serveReport();
    render(<FleetPostureReport />);
    await table();
    fireEvent.change(screen.getByTestId('posture-category-select'), { target: { value: 'mdm' } });
    await waitFor(() => expect(window.location.hash).toBe('#mdm&window=30'));
    await productRows();
    expect(screen.queryByTestId(`${LIST}-table`)).toBeNull();
    expect(screen.getByTestId('posture-window-select')).toHaveValue('30');
    window.history.back();
    await table();
    expect(screen.getByTestId('posture-category-select')).toHaveValue('rmm');
    expect(screen.getByTestId(`${LIST}-preset`)).toHaveTextContent('NinjaOne (Installed)');
  });

  it('a window the page does not offer, and a product that is not there, open the plain report', async () => {
    window.history.replaceState(null, '', `/devices/posture#rmm&window=5&open=${ORG_A},Gone,active`);
    const server = serveReport();
    render(<FleetPostureReport />);
    await productRows();
    expect(screen.getByTestId('posture-window-select')).toHaveValue('7');
    expect(screen.queryByTestId(`${LIST}-table`)).toBeNull();
    expect(server.queries).toEqual([]);
  });
});
