import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListManagementPostureProjection, DeviceSummary } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from './list/deviceListTestKit';
import { decodeListFilter } from '../shared/list/useListHashState';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';

// The Fleet posture report's drill-down on the shared device list
// (`device_list_v2` on, #13868).

const preview = vi.hoisted(() => ({ available: true, settled: true }));
vi.mock('./list/useDeviceListPreview', () => ({ useDeviceListPreview: () => preview }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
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

function serve(opts: { rows?: DeviceSummary[] } = {}) {
  const rows = opts.rows ?? ROWS();
  return serveDeviceList(fetchMock, () => ({ rows, total: rows.length }), (url) => {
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
  preview.available = true;
  preview.settled = true;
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

describe('FleetPostureReport drill-down: which list', () => {
  it('reads neither list until the preview answer is known', async () => {
    preview.settled = false;
    const server = serve();
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    expect(await screen.findByTestId('posture-drilldown-pending')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.queries).toHaveLength(0);
    expect(legacyCalls(server)).toHaveLength(0);
  });

  it('keeps the current drill-down, and never asks the device list, while the preview is off', async () => {
    preview.available = false;
    const server = serve();
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    expect(await screen.findByTestId('posture-drilldown')).toBeInTheDocument();
    await waitFor(() => expect(legacyCalls(server)).toHaveLength(1));
    expect(server.queries).toHaveLength(0);
  });
});

describe('FleetPostureReport drill-down on the shared device list', () => {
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
    expect(screen.getByTestId(`${LIST}-preset`)).toHaveTextContent('Datto RMM');
  });

  it('draws detection status, version and last scan, each sorting on the server', async () => {
    const server = serve();
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    const t = await table();
    const one = within(within(t).getByText('host-1').closest('tr')!);
    expect(one.getByTestId(`posture-${uuid(1)}-status`)).toHaveTextContent('active');
    expect(one.getByTestId(`posture-${uuid(1)}-version`)).toHaveTextContent('12.4.1');
    expect(one.getByTestId(`posture-${uuid(1)}-scanned`)).toHaveTextContent(
      formatDateTime(new Date(SCANNED), { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    );
    const two = within(within(t).getByText('host-2').closest('tr')!);
    expect(two.getByTestId(`posture-${uuid(2)}-version`)).toHaveTextContent('—');
    expect(two.getByTestId(`posture-${uuid(2)}-scanned`)).toHaveTextContent('—');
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

  it('offers the projection fields in Add filter', async () => {
    const server = serve();
    render(<FleetPostureReport />);
    fireEvent.click((await productRows())[0]!);
    await table();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(screen.getByTestId('filter-add-field-managementPosture.detected')).toHaveTextContent('Product detected');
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
