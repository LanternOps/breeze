/**
 * Cases of the old list's suite (`../DeviceList.test.tsx`) that the new list
 * keeps, written against `DeviceListView`. Server-filtered, server-sorted and
 * server-paged: a test that used to sort or filter rows in the browser now
 * asserts what the list ASKS the server for. Feature #13852.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEVICE_LIST_COLUMN_IDS,
  DEVICE_LIST_SORT,
  deviceListSortKeyAllowed,
  type DeviceListQuery,
  type DeviceSummary,
  type FilterConditionGroup,
} from '@breeze/shared';

import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import {
  DECOMMISSION_BLOCKED_BULK_ACTIONS,
  INTENTIONALLY_UNGATED_BULK_ACTIONS,
  REMOVED_ONLY_BULK_ACTIONS,
} from '../bulkActionGating';
import { navigateTo } from '@/lib/navigation';
import { DEVICE_ACTION_IDS, gatingActionId, type DeviceActionId } from './deviceActions';
import { DeviceListView, type DeviceListViewProps, type DeviceRowsHandler } from './DeviceListView';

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
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
// The real toolbar is covered by its own suites; this stand-in hands the list
// a filter and a search term on demand.
vi.mock('../DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({
    onChange,
    onListFiltersChange,
  }: {
    onChange: (next: FilterConditionGroup | null) => void;
    onListFiltersChange: (next: { search: string }) => void;
  }) => (
    <div data-testid="toolbar-stub">
      <button type="button" data-testid="toolbar-online" onClick={() => onChange(ONLINE)}>
        online
      </button>
      <button type="button" data-testid="toolbar-search" onClick={() => onListFiltersChange({ search: 'reception' })}>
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

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const rid = (n: number) => `agent:${uuid(n)}`;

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

const manual = (n: number, overrides: Partial<DeviceSummary> = {}) =>
  summary(n, { class: 'manual', rowId: `manual:${uuid(n)}`, status: 'unknown', ...overrides });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Answers `/devices/query` with the rows; returns every query the list sent. */
function serve(rows: DeviceSummary[], total = rows.length) {
  const queries: DeviceListQuery[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/devices/query') {
      const query = JSON.parse(String(init?.body)) as DeviceListQuery;
      queries.push(query);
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

/** One `vi.fn()` per action id, so every action is offered. */
function allHandlers() {
  const handlers = {} as Record<DeviceActionId, ReturnType<typeof vi.fn<DeviceRowsHandler>>>;
  for (const id of DEVICE_ACTION_IDS) handlers[id] = vi.fn();
  return handlers;
}

function renderView(overrides: Partial<DeviceListViewProps> = {}) {
  return render(
    <DeviceListView context={{ scope: 'all' }} handlers={{}} messagingEnabled={false} {...overrides} />,
  );
}

const LIST = 'devices-list-v2';
const table = () => screen.getByTestId(`${LIST}-table`);
/** The table and the phone cards both render in jsdom: look in the table. */
const inTable = () => within(table());
const tbl = async () => {
  await screen.findByTestId(`${LIST}-table`);
  return within(table());
};
const ready = async () => {
  await screen.findByTestId(`${LIST}-table`);
};

/** Stores this account's list settings: hostname plus `extra` shown, the rest at their defaults. */
function seedColumns(...extra: string[]) {
  window.localStorage.setItem(
    'breeze.list.u1.devices',
    JSON.stringify({ v: 1, columns: ['hostname', ...extra].map((id) => ({ id, visible: true })), pageSize: 50 }),
  );
}

const tickRow = (n: number) => fireEvent.click(screen.getByTestId(`${LIST}-table-select-${rid(n)}`));
const tickPage = () => fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
const isDisabled = (el: HTMLElement) => el.getAttribute('aria-disabled') === 'true';

/** A bulk action's control: a button in the bar, or an item of the More menu (opened on demand). */
function bulkControl(id: string): HTMLElement | null {
  const testId = `${LIST}-bulk-action-${id}`;
  const direct = screen.queryByTestId(testId);
  if (direct) return direct;
  if (!screen.queryByRole('menu')) {
    const more = screen.queryByTestId(`${LIST}-bulk-more`);
    if (more) fireEvent.click(more);
  }
  return screen.queryByTestId(testId);
}

/** Every bulk action control the bar offers, inline and in the More menu. */
function bulkActionIds(): string[] {
  const more = screen.queryByTestId(`${LIST}-bulk-more`);
  if (more && !screen.queryByRole('menu')) fireEvent.click(more);
  const prefix = `${LIST}-bulk-action-`;
  return Array.from(document.querySelectorAll(`[data-testid^="${prefix}"]`)).map((el) =>
    el.getAttribute('data-testid')!.slice(prefix.length),
  );
}

function openRowMenu(n: number) {
  fireEvent.click(inTable().getByTestId(`${LIST}-menu-${rid(n)}`));
}
const rowItem = (action: string, n: number) => screen.getByTestId(`${LIST}-action-${action}-${rid(n)}`);
const inlineAction = (action: string, n: number) => inTable().getByTestId(`${LIST}-inline-${action}-${rid(n)}`);

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.x` },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ported: OS version display', () => {
  it('shows macOS instead of the Darwin kernel name in the OS Version column', async () => {
    seedColumns('osVersion');
    serve([summary(1, { os: 'macos', osVersion: 'darwin 26.5.1' })]);
    renderView();
    await ready();
    expect(await (await tbl()).findByText('macOS 26.5.1')).toBeInTheDocument();
    expect(inTable().queryByText('darwin 26.5.1')).toBeNull();
  });

  it('capitalizes Linux distro names in the OS Version column', async () => {
    seedColumns('osVersion');
    serve([summary(1, { os: 'linux', osVersion: 'raspbian 13.5' })]);
    renderView();
    await ready();
    expect(await (await tbl()).findByText('Raspbian 13.5')).toBeInTheDocument();
    expect(inTable().queryByText('raspbian 13.5')).toBeNull();
  });
});

describe('ported: Power column (#2142)', () => {
  const power = async (n: number) => (await tbl()).findByTestId(`device-${uuid(n)}-power`);
  const reportedAt = new Date().toISOString();

  it('shows battery percentage for devices with a battery', async () => {
    seedColumns('power');
    serve([summary(1, { batteryStatus: { present: true, percent: 85, chargingState: 'discharging', pluggedIn: false, reportedAt } })]);
    renderView();
    expect(await power(1)).toHaveTextContent('85%');
  });

  it('renders a dash for a no-battery desktop', async () => {
    seedColumns('power');
    serve([summary(1, { batteryStatus: { present: false, pluggedIn: true, reportedAt } })]);
    renderView();
    const cell = await power(1);
    expect(cell).toHaveTextContent('—');
    expect(cell).not.toHaveTextContent('%');
  });

  it('renders a dash when no battery data has been reported', async () => {
    seedColumns('power');
    serve([summary(1)]);
    renderView();
    expect(await power(1)).toHaveTextContent('—');
  });

  it('flags a low, discharging battery with a destructive style and a detail tooltip', async () => {
    seedColumns('power');
    serve([
      summary(1, {
        batteryStatus: { present: true, percent: 15, chargingState: 'discharging', pluggedIn: false, timeRemainingMinutes: 42, reportedAt },
      }),
    ]);
    renderView();
    const cell = await power(1);
    expect(cell).toHaveTextContent('15%');
    expect(cell.querySelector('.text-destructive')).not.toBeNull();
    const title = cell.getAttribute('title') ?? '';
    expect(title).toContain('On battery');
    expect(title).toContain('remaining');
  });

  it('does NOT flag a charging battery as low even at a low charge', async () => {
    seedColumns('power');
    serve([
      summary(1, {
        batteryStatus: { present: true, percent: 15, chargingState: 'charging', pluggedIn: true, timeToFullMinutes: 90, reportedAt },
      }),
    ]);
    renderView();
    const cell = await power(1);
    expect(cell).toHaveTextContent('15%');
    expect(cell.querySelector('.text-destructive')).toBeNull();
    expect(cell.querySelector('.text-success')).not.toBeNull();
    expect(cell.getAttribute('title') ?? '').toContain('Charging');
  });

  it('falls back to the charging-state label when percent is unavailable', async () => {
    seedColumns('power');
    serve([summary(1, { batteryStatus: { present: true, chargingState: 'charging', pluggedIn: true, reportedAt } })]);
    renderView();
    const cell = await power(1);
    expect(cell).toHaveTextContent('Charging');
    expect(cell).not.toHaveTextContent('%');
  });
});

describe('ported: Device column display names and search', () => {
  it('shows display name as the primary device label and hostname as secondary text', async () => {
    serve([summary(1, { displayName: 'Reception Laptop', hostname: 'host-alpha' })]);
    renderView();
    await ready();
    expect(screen.getByTestId(`${LIST}-table-sort-hostname`)).toHaveTextContent('Device');
    expect(await (await tbl()).findByText('Reception Laptop')).toBeInTheDocument();
    expect(inTable().getByText('host-alpha')).toBeInTheDocument();
  });

  it('falls back to hostname when display name is not set', async () => {
    serve([summary(1, { displayName: null, hostname: 'host-alpha' })]);
    renderView();
    expect(await (await tbl()).findByText('host-alpha')).toBeInTheDocument();
    expect(inTable().getAllByText('host-alpha')).toHaveLength(1);
  });

  it('sends the quick search to the server (it matches display name there), not a browser filter', async () => {
    const queries = serve([summary(1, { hostname: 'host-alpha', displayName: 'Reception Laptop' }), summary(2, { hostname: 'host-beta' })]);
    renderView();
    await ready();
    expect(queries[0]!.search).toBeUndefined();
    fireEvent.click(screen.getByTestId('toolbar-search'));
    await waitFor(() => expect(queries[queries.length - 1]!.search).toBe('reception'));
    // The list draws whatever the server returned: nothing is filtered locally.
    expect(inTable().getByText('host-beta')).toBeInTheDocument();
  });
});

describe('ported: row action menu (#1013 clipping fix)', () => {
  it('renders the action menu in a portal outside the overflow-x-auto table wrapper so it is not clipped', async () => {
    serve([summary(1)]);
    renderView({ handlers: { reboot: vi.fn() } });
    await ready();
    await (await tbl()).findByText('host-1');
    openRowMenu(1);
    const menuItem = rowItem('reboot', 1);
    const wrapper = table().closest('.overflow-x-auto');
    expect(wrapper).not.toBeNull();
    expect(wrapper!.contains(menuItem)).toBe(false);
    expect(menuItem.closest('[role="menu"]')!.parentElement).toBe(document.body);
  });
});

describe('ported: a failed read never shows an unfiltered list (#4732, RMM-QA-153)', () => {
  it('shows the error state with zero rows, and Retry reads again', async () => {
    let calls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url !== '/devices/query') return json({ error: 'not found' }, 404);
      calls += 1;
      return calls === 1
        ? json({ error: 'boom' }, 500)
        : json({ data: [summary(1)], pagination: { page: 1, pageSize: 50, total: 1 }, appliedSort: null, evaluatedAt: new Date(0).toISOString() });
    });
    renderView();
    const retry = await screen.findByTestId(`${LIST}-state-retry`);
    expect(screen.queryByTestId(`${LIST}-table`)).toBeNull();
    fireEvent.click(retry);
    expect(await (await tbl()).findByText('host-1')).toBeInTheDocument();
    expect(calls).toBe(2);
  });

  it('a changed filter clears the ticked rows, so no action can reach rows the new filter dropped', async () => {
    serve([summary(1), summary(2)]);
    const reboot = vi.fn();
    renderView({ handlers: { reboot } });
    await (await tbl()).findByText('host-1');
    tickPage();
    expect(screen.getByTestId(`${LIST}-bulk`)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('toolbar-online'));
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull());
    expect(reboot).not.toHaveBeenCalled();
  });
});

describe('ported: sortable columns (the header asks the server to sort)', () => {
  const lastSort = (queries: DeviceListQuery[]) => queries[queries.length - 1]!.sort;

  it('sorts a column by its key on a header click and flips the direction on the second click', async () => {
    const queries = serve([summary(1), summary(2)]);
    renderView();
    await ready();
    expect(lastSort(queries)).toBeUndefined();

    fireEvent.click(screen.getByTestId(`${LIST}-table-sort-organization`));
    await waitFor(() => expect(lastSort(queries)).toEqual({ key: 'organization', dir: 'asc' }));
    fireEvent.click(screen.getByTestId(`${LIST}-table-sort-organization`));
    await waitFor(() => expect(lastSort(queries)).toEqual({ key: 'organization', dir: 'desc' }));
  });

  it('sorts by the device column too, and a different column starts ascending again', async () => {
    const queries = serve([summary(1)]);
    renderView();
    await ready();
    fireEvent.click(screen.getByTestId(`${LIST}-table-sort-hostname`));
    await waitFor(() => expect(lastSort(queries)).toEqual({ key: 'hostname', dir: 'asc' }));
    fireEvent.click(screen.getByTestId(`${LIST}-table-sort-hostname`));
    await waitFor(() => expect(lastSort(queries)).toEqual({ key: 'hostname', dir: 'desc' }));
    fireEvent.click(screen.getByTestId(`${LIST}-table-sort-status`));
    await waitFor(() => expect(lastSort(queries)).toEqual({ key: 'status', dir: 'asc' }));
  });

  it('every column an agent page can sort is a sort button that sends its own key; the lost-sort and asset-only ones are not', async () => {
    window.localStorage.setItem(
      'breeze.list.u1.devices',
      JSON.stringify({ v: 1, columns: DEVICE_LIST_COLUMN_IDS.map((id) => ({ id, visible: true })), pageSize: 50 }),
    );
    const queries = serve([summary(1)]);
    renderView({ handlers: { reboot: vi.fn() } });
    await ready();

    const headers = Array.from(table().querySelectorAll('thead th'));
    // select-page checkbox + one per catalog column + the row-actions column
    expect(headers).toHaveLength(DEVICE_LIST_COLUMN_IDS.length + 2);

    for (const id of DEVICE_LIST_COLUMN_IDS) {
      const rule = DEVICE_LIST_SORT[id];
      const button = screen.queryByTestId(`${LIST}-table-sort-${id}`);
      if ('lostSort' in rule) {
        expect(button, `${id} is not sortable`).toBeNull();
        continue;
      }
      if (!deviceListSortKeyAllowed('agent', rule.key)) {
        // An asset-only column (Type, Asset tag, Location, Source): the agent page refuses its key (#14049).
        expect(button, `${id} is not sortable on agents`).toBeNull();
        expect(screen.getByTestId(`${LIST}-table-sort-disabled-${id}`)).toBeInTheDocument();
        continue;
      }
      expect(button, `${id} sorts`).not.toBeNull();
      expect(button!.getAttribute('aria-label')).toMatch(/^Sort by /);
      expect(button!.closest('th')!.getAttribute('aria-sort')).toBe('none');
      fireEvent.click(button!);
      await waitFor(() => expect(lastSort(queries)).toEqual({ key: rule.key, dir: 'asc' }));
    }
    // The three the server cannot order by stay proper column headers without a button.
    const attention = headers.find((th) => th.textContent === 'Attention')!;
    expect(attention.getAttribute('scope')).toBe('col');
    expect(attention.querySelector('button')).toBeNull();
  });

  it('reflects sort state via aria-sort on the active header', async () => {
    serve([summary(1), summary(2)]);
    renderView();
    await ready();
    const host = screen.getByTestId(`${LIST}-table-sort-hostname`).closest('th')!;
    const os = screen.getByTestId(`${LIST}-table-sort-os`).closest('th')!;
    expect(host.getAttribute('aria-sort')).toBe('none');
    expect(os.getAttribute('aria-sort')).toBe('none');

    fireEvent.click(screen.getByTestId(`${LIST}-table-sort-hostname`));
    await waitFor(() => expect(host.getAttribute('aria-sort')).toBe('ascending'));
    expect(os.getAttribute('aria-sort')).toBe('none');

    fireEvent.click(screen.getByTestId(`${LIST}-table-sort-hostname`));
    await waitFor(() => expect(host.getAttribute('aria-sort')).toBe('descending'));
  });

  it('hides the Organization column in single-org scope (it would repeat the header org)', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never);
    serve([summary(1)]);
    renderView({ context: { scope: 'org', orgId: 'org-1' } });
    await ready();
    expect(screen.queryByTestId(`${LIST}-table-sort-organization`)).toBeNull();
    expect(inTable().queryByText('Org One')).toBeNull();
  });

  it('shows the Organization column in fleet scope', async () => {
    serve([summary(1)]);
    renderView();
    await ready();
    expect(screen.getByTestId(`${LIST}-table-sort-organization`)).toBeInTheDocument();
    expect(await (await tbl()).findByText('Org One')).toBeInTheDocument();
  });

  // Pins that `context.scope: 'org'` removes the Organization column whatever the switcher says.
  it('hides the Organization column on an org-scoped list even while the switcher is on All organizations (#5075 W02)', async () => {
    // The organization record's Devices tab passes `context: { scope: 'org' }`
    // whatever the switcher points at; the old list's `forceSingleOrg`.
    serve([summary(1)]);
    renderView({ context: { scope: 'org', orgId: 'org-1' } });
    await ready();
    expect(screen.queryByTestId(`${LIST}-table-sort-organization`)).toBeNull();
  });
});

describe('ported: version, tag, uptime and reliability cells', () => {
  it('renders watchdog version as an opt-in column and shows Not reported for missing reports', async () => {
    seedColumns('watchdogVersion');
    serve([summary(1, { watchdogVersion: '0.70.1' }), summary(2, { watchdogVersion: null })]);
    renderView();
    const reported = (await (await tbl()).findByText('0.70.1')).closest('td')!;
    const nextRow = reported.closest('tr')!.nextElementSibling as HTMLTableRowElement;
    expect(nextRow.cells[reported.cellIndex]).toHaveTextContent('Not reported');
    expect(inTable().queryByText('N/A')).toBeNull();
  });

  it('renders helper version as an opt-in column with Not reported for a missing report (#6751)', async () => {
    seedColumns('helperVersion');
    serve([summary(1, { helperVersion: '0.9.0' }), summary(2, { helperVersion: null })]);
    renderView();
    expect(await (await tbl()).findByTestId(`device-${uuid(1)}-helper-version`)).toHaveTextContent('0.9.0');
    expect(inTable().getByTestId(`device-${uuid(2)}-helper-version`)).toHaveTextContent('Not reported');
  });

  it('keeps the watchdog, Assist version, tags, uptime and pending-reboot columns sortable by key', async () => {
    seedColumns('watchdogVersion', 'helperVersion', 'tags', 'uptime', 'pendingReboot', 'reliability');
    const queries = serve([summary(1)]);
    renderView();
    await ready();
    for (const id of ['watchdogVersion', 'helperVersion', 'tags', 'uptime', 'pendingReboot', 'reliability']) {
      fireEvent.click(screen.getByTestId(`${LIST}-table-sort-${id}`));
      await waitFor(() => expect(queries[queries.length - 1]!.sort).toEqual({ key: id, dir: 'asc' }));
    }
  });

  it('renders the reliability score as a badge; devices with no score show a dash (#1720)', async () => {
    seedColumns('reliability');
    serve([summary(1, { reliabilityScore: 73 }), summary(2, { reliabilityScore: null })]);
    renderView();
    const scored = await (await tbl()).findByTestId(`device-${uuid(1)}-reliability`);
    expect(scored.textContent).toContain('73');
    // Asserted exactly so a `score ?? 0` regression (a bare "0") fails here.
    const unscored = inTable().getByTestId(`device-${uuid(2)}-reliability`);
    expect(unscored.textContent).toContain('—');
    expect(unscored.textContent).not.toContain('0');
  });

  // Pins the band-color ladder to DeviceReliabilityPanel.tsx scoreClass; the
  // boundary values are the ones a threshold typo would flip.
  it.each([
    [50, 'text-destructive'],
    [51, 'text-warning'],
    [70, 'text-warning'],
    [71, 'text-info'],
    [85, 'text-info'],
    [86, 'text-success'],
  ])('renders the %i reliability score in the %s band', async (score, expectedClass) => {
    seedColumns('reliability');
    serve([summary(1, { reliabilityScore: score })]);
    renderView();
    const badge = (await (await tbl()).findByTestId(`device-${uuid(1)}-reliability`)).querySelector('span');
    expect(badge?.className).toContain(expectedClass);
  });

  it('renders the Server column with the hostname of agentServerUrl (#2288)', async () => {
    seedColumns('serverUrl');
    serve([summary(1, { agentServerUrl: 'https://old.example.com:8443' })]);
    renderView();
    const cell = await (await tbl()).findByTestId(`device-${uuid(1)}-server-url`);
    expect(cell).toHaveTextContent('old.example.com');
    expect(cell).toHaveAttribute('title', 'https://old.example.com:8443');
  });

  it('renders a dash in the Server column when agentServerUrl is missing or malformed (#2288)', async () => {
    seedColumns('serverUrl');
    serve([summary(1, { agentServerUrl: null }), summary(2, { agentServerUrl: 'not a url' })]);
    renderView();
    expect((await (await tbl()).findByTestId(`device-${uuid(1)}-server-url`)).textContent).toContain('—');
    expect(inTable().getByTestId(`device-${uuid(2)}-server-url`).textContent).toContain('—');
  });
});

describe('ported: pending reboot badge', () => {
  const badge = (n: number) => inTable().queryByTestId(`device-${uuid(n)}-pending-reboot-badge`);

  it('renders the amber badge when pendingReboot is true', async () => {
    serve([summary(1, { pendingReboot: true })]);
    renderView();
    await (await tbl()).findByText('host-1');
    expect(badge(1)).toHaveAttribute('aria-label', 'Reboot pending');
  });

  it('renders no badge when pendingReboot is false or absent', async () => {
    serve([summary(1, { pendingReboot: false }), summary(2, { pendingReboot: null })]);
    renderView();
    await (await tbl()).findByText('host-1');
    expect(badge(1)).toBeNull();
    expect(badge(2)).toBeNull();
  });

  it('suppresses the dot on an offline device even when pendingReboot is true (stale/unactionable)', async () => {
    serve([summary(1, { status: 'offline', pendingReboot: true }), summary(2, { pendingReboot: true })]);
    renderView();
    await (await tbl()).findByText('host-1');
    expect(badge(1)).toBeNull();
    // The control: an online device with the same flag does draw it.
    expect(badge(2)).not.toBeNull();
  });
});

describe('ported: row-menu action gating (#2426)', () => {
  const rows = (status: DeviceSummary['status']) => [summary(1, { status })];

  it('disables Run Script for a decommissioned device, with the reason beside it', async () => {
    const handler = vi.fn();
    serve(rows('decommissioned'));
    renderView({ handlers: { 'run-script': handler }, includeDecommissioned: true });
    await (await tbl()).findByText('host-1');
    openRowMenu(1);
    const item = rowItem('run-script', 1);
    expect(isDisabled(item)).toBe(true);
    expect(item).toHaveTextContent('Device is removed');
    fireEvent.click(item);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each(['online', 'offline', 'maintenance', 'quarantined', 'updating', 'pending'] as const)(
    'keeps Run Script enabled for a %s device (queued command) and hands the page that row',
    async (status) => {
      const handler = vi.fn();
      serve(rows(status));
      renderView({ handlers: { 'run-script': handler } });
      await (await tbl()).findByText('host-1');
      openRowMenu(1);
      const item = rowItem('run-script', 1);
      expect(isDisabled(item)).toBe(false);
      fireEvent.click(item);
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
      expect(handler.mock.calls[0]![0].map((r: DeviceSummary) => r.id)).toEqual([uuid(1)]);
    },
  );

  it.each([
    ['offline', 'Device is offline'],
    ['maintenance', 'Device is in maintenance mode'],
    ['decommissioned', 'Device is removed'],
    ['quarantined', 'Device is quarantined'],
    ['updating', 'Device is updating'],
    ['pending', 'Device is pending enrollment'],
  ] as const)('disables Connect for a %s device with the status-accurate reason', async (status, reason) => {
    const handler = vi.fn();
    serve(rows(status));
    renderView({ handlers: { connect: handler }, includeDecommissioned: true });
    await (await tbl()).findByText('host-1');
    const button = inlineAction('connect', 1);
    expect(isDisabled(button)).toBe(true);
    expect(button).toHaveAttribute('title', reason);
    fireEvent.click(button);
    expect(handler).not.toHaveBeenCalled();
  });

  it('keeps Connect enabled and dispatching for an online device', async () => {
    const handler = vi.fn();
    serve(rows('online'));
    renderView({ handlers: { connect: handler } });
    await (await tbl()).findByText('host-1');
    const button = inlineAction('connect', 1);
    expect(isDisabled(button)).toBe(false);
    expect(button).not.toHaveAttribute('title');
    fireEvent.click(button);
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(handler.mock.calls[0]![0][0].id).toBe(uuid(1));
  });

  it.each(['offline', 'maintenance', 'quarantined', 'updating', 'pending'] as const)(
    'keeps Reboot enabled for a %s device and dispatches (runs on reconnect)',
    async (status) => {
      const handler = vi.fn();
      serve(rows(status));
      renderView({ handlers: { reboot: handler } });
      await (await tbl()).findByText('host-1');
      openRowMenu(1);
      const item = rowItem('reboot', 1);
      expect(isDisabled(item)).toBe(false);
      fireEvent.click(item);
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    },
  );

  it('disables Reboot only for a decommissioned device, and it does not dispatch', async () => {
    const handler = vi.fn();
    serve(rows('decommissioned'));
    renderView({ handlers: { reboot: handler }, includeDecommissioned: true });
    await (await tbl()).findByText('host-1');
    openRowMenu(1);
    const item = rowItem('reboot', 1);
    expect(isDisabled(item)).toBe(true);
    expect(item).toHaveTextContent('Device is removed');
    fireEvent.click(item);
    expect(handler).not.toHaveBeenCalled();
  });

  it('shows the gate reason as visible text next to the disabled item, and none on enabled ones', async () => {
    serve(rows('offline'));
    renderView({ handlers: { connect: vi.fn(), reboot: vi.fn() } });
    await (await tbl()).findByText('host-1');
    // Connect is gated (offline); its reason is the title and not hover-only text.
    expect(inlineAction('connect', 1)).toHaveAttribute('title', 'Device is offline');
    openRowMenu(1);
    // Reboot stays enabled on offline, so it must not claim a disabled reason.
    expect(isDisabled(rowItem('reboot', 1))).toBe(false);
    expect(rowItem('reboot', 1).querySelector('span')).toBeNull();
  });

  it('decommissioned device: shows Restore + permanent delete, not the remove action', async () => {
    serve(rows('decommissioned'));
    renderView({
      handlers: { restore: vi.fn(), 'permanent-delete': vi.fn(), decommission: vi.fn() },
      includeDecommissioned: true,
    });
    await (await tbl()).findByText('host-1');
    openRowMenu(1);
    expect(rowItem('restore', 1)).toBeInTheDocument();
    expect(rowItem('permanent-delete', 1)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-action-decommission-${rid(1)}`)).toBeNull();
  });

  it('non-decommissioned device: shows the remove action, not Restore/permanent-delete', async () => {
    serve(rows('online'));
    renderView({ handlers: { restore: vi.fn(), 'permanent-delete': vi.fn(), decommission: vi.fn() } });
    await (await tbl()).findByText('host-1');
    openRowMenu(1);
    expect(rowItem('decommission', 1)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-action-restore-${rid(1)}`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-action-permanent-delete-${rid(1)}`)).toBeNull();
  });
});

// #14905: the menu of one device names Reboot as the device page does; the bulk bar is about several.
describe('Reboot in the row menu of a device that waits', () => {
  it.each([
    ['online', {}, 'Reboot'],
    ['offline', { status: 'offline' }, 'Reboot when online'],
    ['quarantined', { status: 'quarantined' }, 'Reboot when online'],
    ['connected, in maintenance', { status: 'maintenance', lastSeenAt: new Date().toISOString() }, 'Reboot'],
    ['silent, in maintenance', { status: 'maintenance', lastSeenAt: '2026-01-01T00:00:00.000Z' }, 'Reboot when online'],
  ] as Array<[string, Partial<DeviceSummary>, string]>)('for a device that is %s', async (_state, change, label) => {
    serve([summary(1, change)]);
    renderView({ handlers: { reboot: vi.fn() } });
    await (await tbl()).findByText('host-1');
    openRowMenu(1);
    expect(rowItem('reboot', 1)).toHaveTextContent(new RegExp(`^${label}$`));
  });

  it('the bulk bar keeps Reboot, also with one waiting device ticked', async () => {
    serve([summary(1, { status: 'offline' })]);
    renderView({ handlers: { reboot: vi.fn() } });
    await (await tbl()).findByText('host-1');
    tickRow(1);
    expect(bulkControl('reboot')).toHaveTextContent(/^Reboot$/);
  });
});

describe('ported: row-menu maintenance mode (#4936)', () => {
  it('offers Start maintenance on an online device and dispatches for that one device', async () => {
    const on = vi.fn();
    const off = vi.fn();
    serve([summary(1)]);
    renderView({ handlers: { 'maintenance-on': on, 'maintenance-off': off } });
    await (await tbl()).findByText('host-1');
    openRowMenu(1);
    expect(screen.queryByTestId(`${LIST}-action-maintenance-off-${rid(1)}`)).toBeNull();
    const item = rowItem('maintenance-on', 1);
    expect(isDisabled(item)).toBe(false);
    expect(item).toHaveTextContent('Start maintenance');
    fireEvent.click(item);
    await waitFor(() => expect(on).toHaveBeenCalledTimes(1));
    expect(on.mock.calls[0]![0].map((r: DeviceSummary) => r.id)).toEqual([uuid(1)]);
    expect(off).not.toHaveBeenCalled();
  });

  it('flips to End maintenance for a device already in maintenance', async () => {
    const on = vi.fn();
    const off = vi.fn();
    serve([summary(1, { status: 'maintenance' })]);
    renderView({ handlers: { 'maintenance-on': on, 'maintenance-off': off } });
    await (await tbl()).findByText('host-1');
    openRowMenu(1);
    expect(screen.queryByTestId(`${LIST}-action-maintenance-on-${rid(1)}`)).toBeNull();
    const item = rowItem('maintenance-off', 1);
    expect(item).toHaveTextContent('End maintenance');
    fireEvent.click(item);
    await waitFor(() => expect(off).toHaveBeenCalledTimes(1));
    expect(on).not.toHaveBeenCalled();
  });

  // REGRESSION GUARD: maintenance is a DB flag, not an agent command. Gating it
  // on `online` would remove the ability to suppress monitoring on a box that
  // has already gone dark.
  it.each(['offline', 'quarantined', 'updating', 'pending'] as const)(
    'keeps maintenance ENABLED for a %s device (DB flag, not a live session)',
    async (status) => {
      const on = vi.fn();
      serve([summary(1, { status })]);
      renderView({ handlers: { 'maintenance-on': on } });
      await (await tbl()).findByText('host-1');
      openRowMenu(1);
      const item = rowItem('maintenance-on', 1);
      expect(isDisabled(item)).toBe(false);
      fireEvent.click(item);
      await waitFor(() => expect(on).toHaveBeenCalledTimes(1));
    },
  );

  it('does not offer maintenance on a removed device at all (the old list showed it disabled)', async () => {
    serve([summary(1, { status: 'decommissioned' })]);
    renderView({
      handlers: { 'maintenance-on': vi.fn(), 'maintenance-off': vi.fn(), restore: vi.fn() },
      includeDecommissioned: true,
    });
    await (await tbl()).findByText('host-1');
    openRowMenu(1);
    expect(rowItem('restore', 1)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-action-maintenance-on-${rid(1)}`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-action-maintenance-off-${rid(1)}`)).toBeNull();
  });

  it('targets only the row it was opened from when several devices are listed', async () => {
    const on = vi.fn();
    serve([summary(1), summary(2)]);
    renderView({ handlers: { 'maintenance-on': on } });
    await (await tbl()).findByText('host-2');
    openRowMenu(2);
    fireEvent.click(rowItem('maintenance-on', 2));
    await waitFor(() => expect(on).toHaveBeenCalledTimes(1));
    expect(on.mock.calls[0]![0].map((r: DeviceSummary) => r.id)).toEqual([uuid(2)]);
  });
});

describe('ported: bulk actions are all classified by the status gate (#2465)', () => {
  /** Ticks the page, then clicks every enabled bulk control and returns the ids whose handler fired, plus the disabled ones. */
  async function driveBulkBar(handlers: ReturnType<typeof allHandlers>) {
    await (await tbl()).findByText('host-1');
    tickPage();
    const ids = bulkActionIds();
    expect(ids.length).toBeGreaterThan(0);
    const enabled: string[] = [];
    const disabled: string[] = [];
    for (const id of ids) {
      const control = bulkControl(id)!;
      if (isDisabled(control)) {
        disabled.push(id);
        continue;
      }
      fireEvent.click(control);
      if (id === 'deploy-software') {
        // The registry hands the selection to the deploy wizard itself (#13852 W3a3).
        await waitFor(() => expect(vi.mocked(navigateTo)).toHaveBeenCalledWith(expect.stringMatching(/^\/software#deploy=@[0-9a-f]{32}$/)));
        vi.mocked(navigateTo).mockClear();
      } else {
        await waitFor(() => expect(handlers[id as DeviceActionId]).toHaveBeenCalledTimes(1));
      }
      enabled.push(id);
    }
    return { enabled, disabled };
  }

  const active = () => [summary(1), summary(2)];
  const removed = () => [summary(1, { status: 'decommissioned' }), summary(2, { status: 'decommissioned' })];

  it('an all-removed selection enables the removed-only actions and no agent-command action', async () => {
    const handlers = allHandlers();
    serve(removed());
    renderView({ handlers, messagingEnabled: true, includeDecommissioned: true });
    const { enabled, disabled } = await driveBulkBar(handlers);
    expect(enabled).toEqual(expect.arrayContaining(['restore', 'permanent-delete', 'compare']));
    for (const id of enabled) {
      expect(DECOMMISSION_BLOCKED_BULK_ACTIONS.has(gatingActionId(id as never)), `${id} must not be enabled`).toBe(false);
    }
    // Every action the API refuses for a removed device is offered, disabled.
    for (const id of DECOMMISSION_BLOCKED_BULK_ACTIONS) {
      const ui = id === 'reboot_safe_mode' ? 'reboot-safe-mode' : id;
      expect(disabled, `${id} is gated`).toContain(ui);
    }
  });

  it('an active selection never enables a removed-only action', async () => {
    const handlers = allHandlers();
    serve(active());
    renderView({ handlers, messagingEnabled: true });
    const { enabled, disabled } = await driveBulkBar(handlers);
    expect(enabled.filter((id) => REMOVED_ONLY_BULK_ACTIONS.has(id))).toEqual([]);
    expect(disabled).toEqual(expect.arrayContaining([...REMOVED_ONLY_BULK_ACTIONS]));
    expect(enabled).toEqual(expect.arrayContaining(['reboot', 'run-script']));
  });

  it('classifies every emitted action, in BOTH selection states, into exactly one set', async () => {
    const emitted = new Set<string>();
    for (const rowsFor of [active, removed]) {
      document.body.innerHTML = '';
      fetchMock.mockReset();
      const handlers = allHandlers();
      serve(rowsFor());
      const view = renderView({ handlers, messagingEnabled: true, includeDecommissioned: true });
      const { enabled } = await driveBulkBar(handlers);
      for (const id of enabled) emitted.add(id);
      view.unmount();
    }
    const problems: string[] = [];
    for (const id of emitted) {
      const gid = gatingActionId(id as never);
      const n = [DECOMMISSION_BLOCKED_BULK_ACTIONS, INTENTIONALLY_UNGATED_BULK_ACTIONS, REMOVED_ONLY_BULK_ACTIONS].filter((s) => s.has(gid)).length;
      if (n !== 1) problems.push(`${id} is in ${n} of the three sets`);
    }
    expect(problems).toEqual([]);
    // Sanity: the two actions #2465 is about were seen, so an empty bar cannot pass vacuously.
    expect(emitted).toContain('reboot');
    expect(emitted).toContain('run-script');
  });

  it('gates wake on removed only: it is enabled for an offline device', async () => {
    const wake = vi.fn();
    serve([summary(1, { status: 'offline' }), summary(2, { status: 'offline' })]);
    renderView({ handlers: { wake } });
    await (await tbl()).findByText('host-1');
    tickPage();
    const control = bulkControl('wake')!;
    expect(isDisabled(control)).toBe(false);
    fireEvent.click(control);
    await waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
    expect(DECOMMISSION_BLOCKED_BULK_ACTIONS.has('wake')).toBe(true);
  });

  it('never classifies an action as both gated and exempt, and the three policy sets are pairwise disjoint', () => {
    const sets: Array<[string, ReadonlySet<string>]> = [
      ['DECOMMISSION_BLOCKED_BULK_ACTIONS', DECOMMISSION_BLOCKED_BULK_ACTIONS],
      ['INTENTIONALLY_UNGATED_BULK_ACTIONS', INTENTIONALLY_UNGATED_BULK_ACTIONS],
      ['REMOVED_ONLY_BULK_ACTIONS', REMOVED_ONLY_BULK_ACTIONS],
    ];
    const overlaps: string[] = [];
    for (let i = 0; i < sets.length; i++) {
      for (let j = i + 1; j < sets.length; j++) {
        for (const action of sets[i]![1]) {
          if (sets[j]![1].has(action)) overlaps.push(`${action} is in both ${sets[i]![0]} and ${sets[j]![0]}`);
        }
      }
    }
    expect(overlaps).toEqual([]);
    expect(sets.every(([, s]) => s.size > 0)).toBe(true);
  });

  it('REMOVED_ONLY_BULK_ACTIONS names the two actions only a removed device accepts', () => {
    expect([...REMOVED_ONLY_BULK_ACTIONS].sort()).toEqual(['permanent-delete', 'restore']);
  });
});

describe('ported: manual asset bulk delete + row actions (#4622 W04)', () => {
  it('offers Edit and Delete (not View) on a manual row, wired to the page handlers', async () => {
    const edit = vi.fn();
    const del = vi.fn();
    const view = vi.fn();
    serve([manual(1, { hostname: 'spare-laptop' })]);
    renderView({ handlers: { edit, 'delete-manual': del, view } });
    await (await tbl()).findByText('spare-laptop');
    const manualRid = `manual:${uuid(1)}`;

    fireEvent.click(inTable().getByTestId(`${LIST}-inline-edit-${manualRid}`));
    await waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
    expect(edit.mock.calls[0]![0][0].id).toBe(uuid(1));

    fireEvent.click(inTable().getByTestId(`${LIST}-menu-${manualRid}`));
    fireEvent.click(screen.getByTestId(`${LIST}-action-delete-manual-${manualRid}`));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    expect(view).not.toHaveBeenCalled();
    expect(inTable().queryByTestId(`${LIST}-inline-view-${manualRid}`)).toBeNull();
  });

  it('bulk delete-manual is enabled for a mixed selection and the hint reports the split honestly', async () => {
    serve([summary(1), manual(2)]);
    renderView({ handlers: { 'delete-manual': vi.fn() } });
    await (await tbl()).findByText('host-1');
    tickPage();
    const control = bulkControl('delete-manual')!;
    expect(isDisabled(control)).toBe(false);
    expect(control.getAttribute('title') ?? control.textContent).toMatch(/1 of 2/);
  });

  it('bulk delete-manual stays disabled for an agent-only selection', async () => {
    const del = vi.fn();
    serve([summary(1), summary(2)]);
    renderView({ handlers: { 'delete-manual': del } });
    await (await tbl()).findByText('host-1');
    tickPage();
    const control = bulkControl('delete-manual')!;
    expect(isDisabled(control)).toBe(true);
    fireEvent.click(control);
    expect(del).not.toHaveBeenCalled();
  });

  it('fires the delete-manual handler with the ticked rows for a manual-only selection', async () => {
    const del = vi.fn();
    serve([manual(1), manual(2, { hostname: 'desk-phone' })]);
    renderView({ handlers: { 'delete-manual': del } });
    await (await tbl()).findByText('desk-phone');
    tickPage();
    fireEvent.click(bulkControl('delete-manual')!);
    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    expect(del.mock.calls[0]![0].map((r: DeviceSummary) => r.id).sort()).toEqual([uuid(1), uuid(2)]);
  });
});

describe('ported: Compare bulk action gating', () => {
  const fleet = (count: number, over: Partial<DeviceSummary> = {}) =>
    Array.from({ length: count }, (_, i) => summary(i + 1, over));

  it("hands the page the selected devices for a 2-device selection", async () => {
    const compare = vi.fn();
    serve(fleet(2));
    renderView({ handlers: { compare } });
    await (await tbl()).findByText('host-1');
    tickPage();
    fireEvent.click(bulkControl('compare')!);
    await waitFor(() => expect(compare).toHaveBeenCalledTimes(1));
    expect(compare.mock.calls[0]![0]).toHaveLength(2);
  });

  it('offers Compare at exactly 4 devices (the documented maximum)', async () => {
    const compare = vi.fn();
    serve(fleet(4));
    renderView({ handlers: { compare } });
    await (await tbl()).findByText('host-4');
    tickPage();
    const control = bulkControl('compare')!;
    expect(isDisabled(control)).toBe(false);
    fireEvent.click(control);
    await waitFor(() => expect(compare).toHaveBeenCalledTimes(1));
    expect(compare.mock.calls[0]![0]).toHaveLength(4);
  });

  it('has no Compare action while the page passes no handler (device_compare hidden)', async () => {
    serve(fleet(2));
    renderView({ handlers: { reboot: vi.fn() } });
    await (await tbl()).findByText('host-1');
    tickPage();
    expect(bulkControl('compare')).toBeNull();
    expect(bulkControl('reboot')).not.toBeNull();
  });

  it('keeps Compare disabled (with the minimum named) for a single-device selection', async () => {
    const compare = vi.fn();
    serve(fleet(2));
    renderView({ handlers: { compare } });
    await (await tbl()).findByText('host-1');
    tickRow(1);
    const control = bulkControl('compare')!;
    expect(isDisabled(control)).toBe(true);
    expect(control.getAttribute('title') ?? control.textContent).toContain('at least 2');
    fireEvent.click(control);
    expect(compare).not.toHaveBeenCalled();
  });

  // #5023 paper cut: Compare used to vanish silently at 5+ selected.
  it('keeps Compare in the bar but disabled above the 4-device limit, with the cap spelled out', async () => {
    const compare = vi.fn();
    serve(fleet(5));
    renderView({ handlers: { compare, 'link-multiboot': vi.fn() } });
    await (await tbl()).findByText('host-5');
    tickPage();
    const control = bulkControl('compare')!;
    expect(isDisabled(control)).toBe(true);
    expect(control.getAttribute('title') ?? control.textContent).toContain('takes up to 4');
    fireEvent.click(control);
    expect(compare).not.toHaveBeenCalled();
    // The uncapped 2+ action is still enabled on the same selection.
    expect(isDisabled(bulkControl('link-multiboot')!)).toBe(false);
  });

  it('keeps Compare disabled above the cap for an all-removed selection too', async () => {
    const compare = vi.fn();
    serve(fleet(5, { status: 'decommissioned' }));
    renderView({ handlers: { compare, restore: vi.fn() }, includeDecommissioned: true });
    await (await tbl()).findByText('host-5');
    tickPage();
    expect(isDisabled(bulkControl('compare')!)).toBe(true);
    expect(isDisabled(bulkControl('restore')!)).toBe(false);
  });
});

describe('ported: link as VM host bulk action', () => {
  it('offers "Link as VM host + guests" when 2+ devices are selected and hands the page both rows', async () => {
    const link = vi.fn();
    serve([summary(1), summary(2)]);
    renderView({ handlers: { 'link-vm-host': link } });
    await (await tbl()).findByText('host-1');
    tickPage();
    const control = bulkControl('link-vm-host')!;
    expect(isDisabled(control)).toBe(false);
    fireEvent.click(control);
    await waitFor(() => expect(link).toHaveBeenCalledTimes(1));
    expect(link.mock.calls[0]![0].map((r: DeviceSummary) => r.id).sort()).toEqual([uuid(1), uuid(2)]);
  });

  it('disables it for a single selected device', async () => {
    const link = vi.fn();
    serve([summary(1), summary(2)]);
    renderView({ handlers: { 'link-vm-host': link } });
    await (await tbl()).findByText('host-1');
    tickRow(1);
    expect(isDisabled(bulkControl('link-vm-host')!)).toBe(true);
  });
});

describe('ported: entity links (ui-flow W03)', () => {
  it('links the organization and site cells to their records', async () => {
    serve([summary(1)]);
    renderView();
    expect(await (await tbl()).findByTestId('org-record-link')).toHaveAttribute('href', '/organizations/org-1');
    expect(inTable().getByTestId('site-record-link')).toHaveAttribute('href', '/sites/site-1');
  });

  it('links the hostname to the device page', async () => {
    serve([summary(1)]);
    renderView();
    const link = await (await tbl()).findByTestId('device-record-link');
    expect(link).toHaveAttribute('href', `/devices/${uuid(1)}`);
  });

  it('prints a manual asset hostname as text (no detail page)', async () => {
    serve([manual(1, { hostname: 'spare-laptop' })]);
    renderView();
    expect(await (await tbl()).findByText('spare-laptop')).toBeInTheDocument();
    expect(inTable().queryByTestId('device-record-link')).toBeNull();
  });

  it('prints the placeholder, not a link, when the device has no site', async () => {
    serve([summary(1, { siteId: null, siteName: null })]);
    renderView();
    await (await tbl()).findByText('host-1');
    expect(inTable().queryByTestId('site-record-link')).toBeNull();
  });
});

describe('ported: the hidden-decommissioned switch reaches the server', () => {
  it('asks for removed devices only when includeDecommissioned is set', async () => {
    const hidden = serve([summary(1)]);
    const first = renderView();
    await ready();
    expect(hidden[0]!.includeDecommissioned).toBeUndefined();
    first.unmount();

    const shown = serve([summary(1), summary(2, { status: 'decommissioned' })]);
    renderView({ includeDecommissioned: true });
    await ready();
    expect(shown[0]!.includeDecommissioned).toBe(true);
    expect(await (await tbl()).findByText('host-2')).toBeInTheDocument();
  });
});

describe('removed devices beside active ones', () => {
  it('Restore and Delete permanently hand the page only the ticked removed rows', async () => {
    const restore = vi.fn();
    const purge = vi.fn();
    serve([summary(1), summary(2, { status: 'decommissioned' }), summary(3, { status: 'decommissioned' })]);
    renderView({ handlers: { restore, 'permanent-delete': purge }, includeDecommissioned: true });
    await (await tbl()).findByText('host-3');
    tickPage();
    fireEvent.click(bulkControl('restore')!);
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
    expect(restore.mock.calls[0]![0].map((r: DeviceSummary) => r.id)).toEqual([uuid(2), uuid(3)]);
    fireEvent.click(bulkControl('permanent-delete')!);
    await waitFor(() => expect(purge).toHaveBeenCalledTimes(1));
    expect(purge.mock.calls[0]![0].map((r: DeviceSummary) => r.id)).toEqual([uuid(2), uuid(3)]);
  });

  it('hiding them again reads the list again and unticks the rows', async () => {
    const queries = serve([summary(1), summary(2, { status: 'decommissioned' })]);
    const view = renderView({ handlers: { restore: vi.fn() }, includeDecommissioned: true });
    await (await tbl()).findByText('host-2');
    tickPage();
    expect(bulkControl('restore')).not.toBeNull();
    view.rerender(<DeviceListView context={{ scope: 'all' }} handlers={{ restore: vi.fn() }} messagingEnabled={false} includeDecommissioned={false} />);
    await waitFor(() => expect(queries.at(-1)!.includeDecommissioned).toBeUndefined());
    expect(bulkControl('restore')).toBeNull();
  });
});
