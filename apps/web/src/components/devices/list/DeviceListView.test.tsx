import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery, DeviceSummary, FilterConditionGroup } from '@breeze/shared';

import { i18n } from '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { encodeListFilter } from '../../shared/list/useListHashState';
import { showToast } from '../../shared/Toast';
import type { ObjectAction } from '../../shared/list/types';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { DeviceListView, openInDevicesHref, type DeviceListViewProps } from './DeviceListView';
import { encodeFilterToHash } from '../filterUrl';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
const grants = vi.hoisted(() => ({ can: (_resource: string, _action: string): boolean => true }));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string, action: string) => grants.can(resource, action) }),
}));
// The real toolbar is covered by its own suites; this stand-in exposes the
// filter and search the list hands it.
vi.mock('../DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({
    value,
    onChange,
    listFilters,
    onListFiltersChange,
    hiddenFields,
    unreadable,
    presetChip,
  }: {
    value: FilterConditionGroup | null;
    onChange: (next: FilterConditionGroup | null) => void;
    listFilters: { search: string };
    onListFiltersChange: (next: { search: string }) => void;
    hiddenFields?: readonly string[];
    unreadable?: boolean;
    presetChip?: { label: string; testId?: string };
  }) => (
    <div
      data-testid="toolbar-stub"
      data-filter={JSON.stringify(value)}
      data-search={listFilters.search}
      data-unreadable={String(unreadable === true)}
      data-hidden-fields={(hiddenFields ?? []).join(',')}
    >
      {presetChip && <span data-testid={presetChip.testId}>{presetChip.label}</span>}
      <button type="button" data-testid="toolbar-online" onClick={() => onChange(ONLINE)}>
        online
      </button>
      <button type="button" data-testid="toolbar-search" onClick={() => onListFiltersChange({ search: 'web' })}>
        search
      </button>
    </div>
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const ONLINE: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'status', operator: 'equals', value: 'online' }],
};
const WINDOWS: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }],
};

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function summary(n: number, overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  const id = uuid(n);
  return {
    rowId: `agent:${id}`,
    id,
    class: 'agent',
    orgId: 'org-1',
    orgName: 'Org One',
    siteId: 'site-1',
    siteName: 'Main',
    agentId: `agent-${n}`,
    hostname: `host-${n}`,
    displayName: null,
    status: 'online',
    os: 'windows',
    osVersion: '11',
    osBuild: null,
    architecture: null,
    deviceRole: 'workstation',
    isHeadless: null,
    pendingReboot: null,
    cpuPercent: null,
    ramPercent: null,
    batteryStatus: null,
    cpuModel: null,
    cpuCores: null,
    ramTotalMb: null,
    diskTotalGb: null,
    serialNumber: null,
    productSku: null,
    hardwareModel: null,
    lastSeenAt: null,
    enrolledAt: null,
    agentVersion: null,
    watchdogVersion: null,
    helperVersion: null,
    agentServerUrl: null,
    wanIp: null,
    lanIp: null,
    tags: [],
    lastUser: null,
    uptimeSeconds: null,
    desktopAccess: null,
    activeVpns: null,
    reliabilityScore: null,
    hardwareHealth: null,
    linkGroupId: null,
    linkGroupRole: null,
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Answers `/devices/query` with `pageFor(query)`; anything else is a 404. */
function serve(pageFor: (q: DeviceListQuery) => { rows: DeviceSummary[]; total: number }) {
  const queries: DeviceListQuery[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/devices/query') {
      const query = JSON.parse(String(init?.body)) as DeviceListQuery;
      queries.push(query);
      const { rows, total } = pageFor(query);
      return json({
        data: rows,
        pagination: { page: query.page, pageSize: query.pageSize, total },
        appliedSort: query.sort ?? null,
        evaluatedAt: new Date(0).toISOString(),
      });
    }
    return json({ error: 'not found' }, 404);
  });
  return queries;
}

function renderView(overrides: Partial<DeviceListViewProps> = {}) {
  const props: DeviceListViewProps = {
    context: { scope: 'all' },
    handlers: {},
    messagingEnabled: false,
    ...overrides,
  };
  return { ...render(<DeviceListView {...props} />), props };
}

const LIST = 'devices-list-v2';
const table = () => screen.getByTestId(`${LIST}-table`);
/** The table and the phone cards both render in jsdom: look in the table. */
const findRow = async (hostname: string) => {
  await screen.findByTestId(`${LIST}-table`);
  return within(table()).findByText(hostname);
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(showToast).mockReset();
  grants.can = () => true;
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('DeviceListView: the shared list with the device preset', () => {
  it('reads POST /devices/query for the context and draws the rows with the device columns', async () => {
    const queries = serve(() => ({ rows: [summary(1), summary(2)], total: 2 }));
    renderView({ context: { scope: 'org', orgId: 'org-1' } });
    expect(await findRow('host-1')).toBeInTheDocument();
    expect(within(table()).getByText('host-2')).toBeInTheDocument();
    expect(queries[0]).toMatchObject({ scope: { orgIds: ['org-1'] }, class: 'agent', page: 1 });
    // No defaultSort given: the query carries no sort.
    expect(queries[0]!.sort).toBeUndefined();
    expect(screen.getByTestId(LIST)).toBeInTheDocument();
  });

  it.each([
    ['none saved', { lists: {} }, 25],
    ['newer ones', { lists: { devices: { v: 1, columns: [], pageSize: 100 } } }, 100],
  ])('settings of the old list wait until the account was read: %s', async (_name, preferences, pageSize) => {
    window.localStorage.setItem('breeze.devices.pageSize', '25');
    useAuthStore.setState({ preferencesUnread: true });
    const queries = serve(() => ({ rows: [summary(1)], total: 1 }));
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {}))); // the account does not answer yet
    renderView({ context: { scope: 'all' } });
    await act(async () => {});
    expect(queries).toHaveLength(0);
    expect(window.localStorage.getItem('breeze.list.u1.devices')).toBeNull();
    await act(async () => {
      useAuthStore.getState().updateUser({ preferences } as never);
      useAuthStore.setState({ preferencesUnread: false });
    });
    vi.unstubAllGlobals();
    expect(await findRow('host-1')).toBeInTheDocument();
    expect(queries.map((q) => q.pageSize ?? (q as { limit?: number }).limit)).toEqual([pageSize]);
  });

  it('tells the page when the list is a permission denial (#14049)', async () => {
    serve(() => ({ rows: [], total: 0 }));
    fetchMock.mockImplementation(async (url: string) =>
      url === '/devices/query'
        ? new Response(JSON.stringify({ error: 'Permission denied' }), { status: 403, headers: { 'Content-Type': 'application/json' } })
        : new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    const onAccessDenied = vi.fn();
    renderView({ onAccessDenied });
    expect(await screen.findByTestId(`${LIST}-state-forbidden`)).toBeInTheDocument();
    await waitFor(() => expect(onAccessDenied).toHaveBeenLastCalledWith(true));
    expect(screen.queryByTestId('toolbar-stub')).toBeNull();
  });

  it('an organization-pinned list offers no Organization filter field; the fleet list does (#14049)', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    const { unmount } = renderView({ context: { scope: 'org', orgId: 'org-1' } });
    await findRow('host-1');
    expect(screen.getByTestId('toolbar-stub')).toHaveAttribute('data-hidden-fields', 'orgId');
    unmount();
    renderView({ context: { scope: 'all' } });
    await findRow('host-1');
    expect(screen.getByTestId('toolbar-stub')).toHaveAttribute('data-hidden-fields', '');
  });

  it('a field the preset pins with equals is not offered as a filter on that list (#14316)', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    const { unmount } = renderView({ context: { scope: 'org', orgId: 'org-1' }, preset: { filter: ONLINE, label: 'Online' } });
    await findRow('host-1');
    expect(screen.getByTestId('toolbar-stub')).toHaveAttribute('data-hidden-fields', 'orgId,status');
    unmount();
    renderView({ context: { scope: 'all' }, preset: { filter: WINDOWS, label: 'Windows devices' } });
    await findRow('host-1');
    expect(screen.getByTestId('toolbar-stub')).toHaveAttribute('data-hidden-fields', 'osType');
  });

  it('a preset that narrows a field without pinning it leaves the field offered', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    const { unmount } = renderView({
      context: { scope: 'all' },
      preset: { filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'srv' }] }, label: 'Servers' },
    });
    await findRow('host-1');
    expect(screen.getByTestId('toolbar-stub')).toHaveAttribute('data-hidden-fields', '');
    unmount();
    renderView({
      context: { scope: 'all' },
      preset: {
        filter: { operator: 'OR', conditions: [ONLINE.conditions[0]!, WINDOWS.conditions[0]!] },
        label: 'Online or Windows',
      },
    });
    await findRow('host-1');
    expect(screen.getByTestId('toolbar-stub')).toHaveAttribute('data-hidden-fields', '');
  });

  it('a preset is a locked chip ANDed with the toolbar filter, preset first', async () => {
    const queries = serve(() => ({ rows: [summary(1)], total: 1 }));
    renderView({ preset: { filter: WINDOWS, label: 'Windows devices' } });
    await findRow('host-1');
    expect(screen.getByTestId(`${LIST}-preset`)).toHaveTextContent('Windows devices');
    expect(queries[0]!.filter).toEqual(WINDOWS);

    fireEvent.click(screen.getByTestId('toolbar-online'));
    await waitFor(() => expect(queries.length).toBeGreaterThan(1));
    expect(queries[queries.length - 1]!.filter).toEqual({
      operator: 'AND',
      conditions: [...WINDOWS.conditions, ...ONLINE.conditions],
    });
  });

  it('with a preset, "Open in Devices" links to /devices with the preset and the user filter in the hash', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    window.history.replaceState(null, '', `/elsewhere#filters=${encodeListFilter(ONLINE)}`);
    renderView({ preset: { filter: WINDOWS, label: 'Windows devices' } });
    await findRow('host-1');
    const link = screen.getByTestId(`${LIST}-open-in-devices`);
    const combined = { operator: 'AND', conditions: [...WINDOWS.conditions, ...ONLINE.conditions] } as FilterConditionGroup;
    const href = link.getAttribute('href') ?? '';
    expect(href.startsWith('/devices#')).toBe(true);
    expect(href).toContain(`filters=${encodeListFilter(combined)}`);
    // The old list is gone: the link carries the new key only.
    expect(href).not.toContain('filtersV2');
  });

  it('"Open in Devices" leaves out the row the user is still building, as the list does', () => {
    const building = { ...ONLINE, conditions: [...ONLINE.conditions, { field: 'hostname', operator: 'contains', value: '' }] } as FilterConditionGroup;
    expect(openInDevicesHref(WINDOWS, building, '')).toBe(openInDevicesHref(WINDOWS, ONLINE, ''));
  });

  it('"Open in Devices" keeps removed devices shown when the list shows them', () => {
    expect(openInDevicesHref(WINDOWS, null, '')).not.toContain('removed');
    expect(openInDevicesHref(WINDOWS, null, '', true)).toMatch(/[#&]removed=1(&|$)/);
  });

  it.each([true, false])('the "Open in Devices" link says whether this list shows removed devices (%s)', async (includeDecommissioned) => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    renderView({ preset: { filter: WINDOWS, label: 'Windows devices' }, includeDecommissioned });
    await findRow('host-1');
    const href = screen.getByTestId(`${LIST}-open-in-devices`).getAttribute('href') ?? '';
    expect(/[#&]removed=1(&|$)/.test(href)).toBe(includeDecommissioned);
  });

  it('a preset the Devices page cannot read (openInDevicesFilter null) has no "Open in Devices" link, but still filters', async () => {
    const queries = serve(() => ({ rows: [summary(1)], total: 1 }));
    renderView({ preset: { filter: WINDOWS, label: 'Windows devices', openInDevicesFilter: null } });
    await findRow('host-1');
    expect(screen.getByTestId(`${LIST}-preset`)).toHaveTextContent('Windows devices');
    expect(queries[0]!.filter).toEqual(WINDOWS);
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
  });

  it('a filter in the link that cannot be read holds the list: no request, no export, no "Open in Devices", no class counts', async () => {
    const queries = serve(() => ({ rows: [summary(1)], total: 1 }));
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      const res = await answer(url, init);
      return url === '/devices/query' ? json({ ...((await res.json()) as object), classCounts: { agent: 1, network: 0, manual: 2 } }) : res;
    });
    window.history.replaceState(null, '', '/elsewhere');
    renderView({ preset: { filter: WINDOWS, label: 'Windows devices' } });
    await findRow('host-1');
    expect(screen.getByTestId(`${LIST}-export`)).toBeInTheDocument();
    expect(screen.getByTestId(`${LIST}-open-in-devices`)).toBeInTheDocument();
    expect(screen.getByTestId('device-class-segment')).toBeInTheDocument();

    const asked = queries.length;
    act(() => {
      window.history.replaceState(null, '', '/elsewhere#filters=broken');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.getByTestId(`${LIST}-state-unreadable`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-table`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-export`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
    expect(screen.queryByTestId('device-class-segment')).toBeNull();
    // The toolbar stays, so the filter can be replaced; it is told, so no default group replaces it unasked.
    expect(screen.getByTestId('toolbar-stub')).toHaveAttribute('data-unreadable', 'true');
    fireEvent.click(screen.getByTestId('toolbar-online'));
    await waitFor(() => expect(queries.length).toBe(asked + 1));
    expect(queries[asked]!.filter).toEqual({ operator: 'AND', conditions: [...WINDOWS.conditions, ...ONLINE.conditions] });
  });

  it('without a preset there is no "Open in Devices" link', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    renderView();
    await findRow('host-1');
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
  });

  it('reports each page of rows it loads to the page', async () => {
    serve(() => ({ rows: [summary(1), summary(2)], total: 2 }));
    const onRowsLoaded = vi.fn();
    renderView({ onRowsLoaded });
    await findRow('host-1');
    expect(onRowsLoaded).toHaveBeenCalledTimes(1);
    expect(onRowsLoaded.mock.calls[0]![0].map((r: DeviceSummary) => r.id)).toEqual([uuid(1), uuid(2)]);
  });

  it('a new refreshKey reads the list again', async () => {
    const queries = serve(() => ({ rows: [summary(1)], total: 1 }));
    const { rerender, props } = renderView();
    await findRow('host-1');
    const before = queries.length;
    rerender(<DeviceListView {...props} refreshKey={1} />);
    await waitFor(() => expect(queries.length).toBeGreaterThan(before));
  });

  it('shows the page empty state when nothing is listed and no filter is set', async () => {
    serve(() => ({ rows: [], total: 0 }));
    renderView({ emptyState: <p data-testid="devices-empty-next-step">Add a device</p> });
    expect(await screen.findByTestId('devices-empty-next-step')).toBeInTheDocument();
  });
});

describe('DeviceListView: actions', () => {
  it('the bulk bar says why it offers nothing when the user may run no bulk action', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    // The page offers reboot and run script; this user may only read devices.
    grants.can = (resource, action) => resource === 'devices' && action === 'read';
    renderView({ handlers: { reboot: vi.fn(), 'run-script': vi.fn() } });
    await findRow('host-1');
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    expect(await screen.findByTestId(`${LIST}-bulk-empty-hint`)).toHaveTextContent(
      'You do not have permission to run bulk actions on devices.',
    );
  });

  it('a list whose page offers no bulk action has no row selection, so no empty bulk bar', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    renderView({ handlers: {} });
    await findRow('host-1');
    expect(screen.queryByTestId(`${LIST}-table-select-page`)).toBeNull();
    expect(screen.queryAllByTestId(`${LIST}-table-select-agent:${uuid(1)}`)).toEqual([]);
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
  });

  it('a page whose only action is a row action has no row selection either', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    const rowOnly: ObjectAction<DeviceRow, DeviceListQuery> = {
      id: 'open-thing',
      label: 'Open',
      appliesTo: () => true,
      surfaces: ['row'],
      run: async () => undefined,
    };
    renderView({ handlers: {}, pageActions: [rowOnly as never] });
    await findRow('host-1');
    expect(screen.queryByTestId(`${LIST}-table-select-page`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
  });

  it('the bulk bar carries no hint when an action is offered', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    renderView({ handlers: { 'run-script': vi.fn() } });
    await findRow('host-1');
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    await screen.findByTestId(`${LIST}-bulk`);
    expect(screen.queryByTestId(`${LIST}-bulk-empty-hint`)).toBeNull();
  });

  it('a bulk action on ticked rows calls the page handler with those rows', async () => {
    serve(() => ({ rows: [summary(1), summary(2), summary(3)], total: 3 }));
    const reboot = vi.fn();
    renderView({ handlers: { reboot } });
    await findRow('host-1');
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(3)}`));
    fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-reboot`));
    await waitFor(() => expect(reboot).toHaveBeenCalledTimes(1));
    expect(reboot.mock.calls[0]![0].map((r: DeviceSummary) => r.id)).toEqual([uuid(1), uuid(3)]);
  });

  it('Wake and End maintenance hand the page only the rows the menu counted as eligible (#14307)', async () => {
    serve(() => ({
      rows: [summary(1, { status: 'online' }), summary(2, { status: 'offline' }), summary(3, { status: 'maintenance' })],
      total: 3,
    }));
    const wake = vi.fn();
    const maintenanceOff = vi.fn();
    renderView({ handlers: { wake, 'maintenance-off': maintenanceOff } });
    await findRow('host-1');
    for (const n of [1, 2, 3]) fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(n)}`));
    fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-wake`));
    await waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
    expect(wake.mock.calls[0]![0].map((r: DeviceSummary) => r.id)).toEqual([uuid(2), uuid(3)]);
    fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-maintenance-off`));
    await waitFor(() => expect(maintenanceOff).toHaveBeenCalledTimes(1));
    expect(maintenanceOff.mock.calls[0]![0].map((r: DeviceSummary) => r.id)).toEqual([uuid(3)]);
  });

  it('page actions are added after the standard ones and cannot replace one', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    const reboot = vi.fn();
    const impostor = vi.fn();
    const uninstall = vi.fn();
    const pageAction = (id: string, run: () => void): ObjectAction<DeviceSummary, DeviceListQuery> => ({
      id,
      label: `page ${id}`,
      appliesTo: () => true,
      run: async () => run(),
      surfaces: ['bulk'],
    });
    renderView({
      handlers: { reboot },
      pageActions: [pageAction('reboot', impostor), pageAction('uninstall-app', uninstall)],
    });
    await findRow('host-1');
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    const bar = screen.getByTestId(`${LIST}-bulk`);
    const ids = within(bar)
      .getAllByRole('button')
      .map((b) => b.getAttribute('data-testid'))
      .filter((id): id is string => !!id && id.startsWith(`${LIST}-bulk-action-`));
    expect(ids[0]).toBe(`${LIST}-bulk-action-reboot`);
    expect(ids).toContain(`${LIST}-bulk-action-uninstall-app`);
    expect(ids.filter((id) => id === `${LIST}-bulk-action-reboot`)).toHaveLength(1);

    fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-reboot`));
    await waitFor(() => expect(reboot).toHaveBeenCalledTimes(1));
    expect(impostor).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-uninstall-app`));
    await waitFor(() => expect(uninstall).toHaveBeenCalledTimes(1));
  });

  it('an action on an "all matching" selection does not reach the page handler and says why', async () => {
    serve((q) => ({ rows: Array.from({ length: q.pageSize }, (_, i) => summary(i + 1)), total: 120 }));
    const reboot = vi.fn();
    renderView({ handlers: { reboot } });
    await findRow('host-1');
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(screen.getByTestId(`${LIST}-select-all-matching`));
    fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-reboot`));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: i18n.t('devices:deviceListV2.matchingNotAvailable'),
    });
    expect(reboot).not.toHaveBeenCalled();
  });
});

describe('DeviceListView: links and settings from the current Devices page', () => {
  it('adopts the old #filtersV2 key before the first request, then keeps only the new key', async () => {
    const queries = serve(() => ({ rows: [summary(1)], total: 1 }));
    window.history.replaceState(null, '', `/devices#${encodeFilterToHash(ONLINE)}`);
    renderView();
    await findRow('host-1');
    expect(queries[0]!.filter).toEqual(ONLINE);
    expect(window.location.hash).toContain(`filters=${encodeListFilter(ONLINE)}`);
    expect(window.location.hash).not.toContain('filtersV2');
  });

  it('adopts an old link followed while the list is open, and holds on one that cannot be read', async () => {
    const queries = serve(() => ({ rows: [summary(1)], total: 1 }));
    renderView();
    await findRow('host-1');
    const follow = (hash: string) =>
      act(() => {
        window.history.replaceState(null, '', `/devices${hash}`);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
    follow(`#${encodeFilterToHash(ONLINE)}`);
    await waitFor(() => expect(queries).toHaveLength(2));
    expect(queries[1]!.filter).toEqual(ONLINE);
    expect(window.location.hash).not.toContain('filtersV2');
    follow('#filtersV2=broken');
    expect(screen.getByTestId('devices-list-v2-state-unreadable')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(queries).toHaveLength(2);
  });

  it('a filter set in the list is written to the new key only', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    renderView();
    await findRow('host-1');
    fireEvent.click(screen.getByTestId('toolbar-online'));
    await waitFor(() => expect(window.location.hash).toContain(`filters=${encodeListFilter(ONLINE)}`));
    expect(window.location.hash).not.toContain('filtersV2');
    expect(window.location.hash).not.toContain('deviceClass');
  });

  it('a list other than the two Devices lists neither adopts nor writes the old keys', async () => {
    const queries = serve(() => ({ rows: [summary(1)], total: 1 }));
    window.history.replaceState(null, '', `/devices/groups#${encodeFilterToHash(ONLINE)}`);
    renderView({ listId: 'groups.partner-members', hashPrefix: 'members-g1' });
    await findRow('host-1');
    expect(queries[0]!.filter).toBeUndefined();
    fireEvent.click(screen.getByTestId('toolbar-online'));
    await waitFor(() => expect(window.location.hash).toContain(`members-g1.filters=${encodeListFilter(ONLINE)}`));
    // The page's own old key is left as it was; none is written for this list.
    expect(window.location.hash.split('&').filter((p) => p.includes('filtersV2'))).toHaveLength(1);
    expect(window.location.hash).not.toContain('deviceClass');
  });

  it('a list fixed to groups sends them as its scope', async () => {
    const queries = serve(() => ({ rows: [summary(1)], total: 1 }));
    renderView({ scopeGroupIds: ['g1'] });
    await findRow('host-1');
    expect(queries[0]!.scope).toEqual({ groupIds: ['g1'] });
  });

  it('starts from the old page size when this account has no list settings yet', async () => {
    const queries = serve(() => ({ rows: [summary(1)], total: 1 }));
    window.localStorage.setItem('breeze.devices.pageSize', '25');
    renderView();
    await findRow('host-1');
    expect(queries[0]!.pageSize).toBe(25);
  });

  it('server list settings win over the old local ones', async () => {
    const queries = serve(() => ({ rows: [summary(1)], total: 1 }));
    window.localStorage.setItem('breeze.devices.pageSize', '25');
    useAuthStore.setState({
      user: {
        id: 'u1',
        email: 'u@example.test',
        name: 'U',
        permissions: [{ resource: '*', action: '*' }],
        preferences: { lists: { devices: { v: 1, columns: [{ id: 'hostname', visible: true }], pageSize: 100 } } },
      },
    } as never);
    renderView();
    await findRow('host-1');
    expect(queries[0]!.pageSize).toBe(100);
    // Nothing was seeded locally over the server settings.
    expect(window.localStorage.getItem('breeze.list.u1.devices')).toBeNull();
  });

  it('does not overwrite this account\'s own local list settings with the old ones', async () => {
    const queries = serve(() => ({ rows: [summary(1)], total: 1 }));
    window.localStorage.setItem('breeze.devices.pageSize', '25');
    window.localStorage.setItem(
      'breeze.list.u1.devices',
      JSON.stringify({ v: 1, columns: [{ id: 'hostname', visible: true }], pageSize: 10 }),
    );
    renderView();
    await findRow('host-1');
    expect(queries[0]!.pageSize).toBe(10);
  });
});

describe('DeviceListView: defaultColumns', () => {
  it('draws the columns a page names when the account has no saved choice', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    renderView({ defaultColumns: ['hostname', 'os'] });
    await findRow('host-1');
    expect(screen.getByTestId(`${LIST}-table-sort-os`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-table-sort-status`)).toBeNull();
  });

  it('draws the standard default columns when the page names none', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    renderView();
    await findRow('host-1');
    expect(screen.getByTestId(`${LIST}-table-sort-os`)).toBeInTheDocument();
    expect(screen.getByTestId(`${LIST}-table-sort-status`)).toBeInTheDocument();
  });

  const heads = () => screen.getAllByTestId(new RegExp(`^${LIST}-table-sort-`)).map((head) => head.dataset.testid!.replace(`${LIST}-table-sort-`, ''));

  it('shows the status before the customer, whose long name pushed it out of sight', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    renderView();
    await findRow('host-1');
    expect(heads().indexOf('status')).toBeGreaterThan(-1);
    expect(heads().indexOf('status')).toBeLessThan(heads().indexOf('organization'));
  });

  it('keeps the order a person saved', async () => {
    serve(() => ({ rows: [summary(1)], total: 1 }));
    const columns = ['hostname', 'organization', 'os', 'status'].map((id) => ({ id, visible: true }));
    window.localStorage.setItem('breeze.list.u1.devices', JSON.stringify({ v: 1, columns, pageSize: 25 }));
    renderView();
    await findRow('host-1');
    expect(heads().slice(0, 4)).toEqual(['hostname', 'organization', 'os', 'status']);
  });
});

describe('DeviceListView: ticks that come back (#15675)', () => {
  const store = (value: unknown) => ({ read: vi.fn(() => value), ref: { current: null as (() => unknown) | null }, onRestored: vi.fn(), onChanged: vi.fn() });
  const pageOf = (q: DeviceListQuery) => ({ rows: q.page === 1 ? [summary(1), summary(2)] : [summary(3)], total: 3 });
  const tick = (n: number) => fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(n)}`));

  it('an action takes restored rows that no page showed, and the page is told of them first', async () => {
    window.history.replaceState(null, '', '/devices#size=10');
    serve(pageOf);
    const first = store(null);
    const view = renderView({ handlers: { 'run-script': vi.fn() }, selectionStore: first });
    await findRow('host-1');
    tick(2);
    const kept = JSON.parse(JSON.stringify(first.ref.current!())) as { rows: Array<{ row: DeviceSummary }> };
    // As a tick on another page is kept.
    kept.rows.push({ ...kept.rows[0]!, row: summary(3) });
    view.unmount();

    const runScript = vi.fn();
    const onRowsLoaded = vi.fn();
    const again = store(kept);
    // Device 2 has another name by now: the row of the server wins.
    serve(() => ({ rows: [summary(1), summary(2, { hostname: 'renamed-2' })], total: 3 }));
    renderView({ handlers: { 'run-script': runScript }, selectionStore: again, onRowsLoaded });
    await findRow('renamed-2');
    await waitFor(() => expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('2 selected'));
    expect(onRowsLoaded.mock.calls.map(([rows]) => rows.map((r: DeviceRow) => r.hostname))).toEqual([['host-1', 'renamed-2'], ['host-3']]);
    fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-run-script`));
    await waitFor(() => expect(runScript).toHaveBeenCalledTimes(1));
    expect(runScript.mock.calls[0]![0].map((r: DeviceRow) => r.hostname)).toEqual(['renamed-2', 'host-3']);
    expect(showToast).not.toHaveBeenCalled();
  });
});
