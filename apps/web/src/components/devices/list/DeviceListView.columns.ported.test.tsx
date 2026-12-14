/**
 * List-level behaviour of the old Devices list's columnChooser, emptyState,
 * groupMembership, attention, customFieldColumns, ptBR and polish tests, on the
 * mounted DeviceListView (the column-level ports are in deviceColumns.ported.test.tsx).
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery, DeviceSummary, FilterConditionGroup } from '@breeze/shared';

import { applyLocale } from '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useCustomFieldDefinitionsStore } from '../../../stores/customFieldDefinitions';
import { useOrgStore } from '../../../stores/orgStore';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const granted = vi.hoisted(() => ({ only: null as Set<string> | null }));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({
    permissions: [],
    can: (resource: string, action: string) => granted.only === null || granted.only.has(`${resource}:${action}`),
  }),
}));
vi.mock('../DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({
    listFilters,
    onListFiltersChange,
  }: {
    value: FilterConditionGroup | null;
    onChange: (next: FilterConditionGroup | null) => void;
    listFilters: { search: string };
    onListFiltersChange: (next: { search: string }) => void;
  }) => (
    <div data-testid="toolbar-stub" data-search={listFilters.search}>
      <button type="button" data-testid="toolbar-search" onClick={() => onListFiltersChange({ search: 'zzz-no-such-host' })}>
        search
      </button>
    </div>
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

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

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const zero = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };

/** Answers `/devices/query` with `rowsFor(query)`, custom fields and attention counts too. */
function serve(
  rowsFor: (q: DeviceListQuery) => DeviceSummary[],
  extra: { customDefs?: unknown[]; attention?: () => Response } = {},
) {
  const queries: DeviceListQuery[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/devices/query') {
      const query = JSON.parse(String(init?.body)) as DeviceListQuery;
      queries.push(query);
      const rows = rowsFor(query);
      return json({
        data: rows,
        pagination: { page: query.page, pageSize: query.pageSize, total: rows.length },
        appliedSort: query.sort ?? null,
        evaluatedAt: new Date(0).toISOString(),
      });
    }
    if (url === '/custom-fields') return json({ data: extra.customDefs ?? [], total: (extra.customDefs ?? []).length });
    if (url.startsWith('/devices/attention-counts')) {
      return extra.attention ? extra.attention() : json({ counts: {} });
    }
    return json({ error: 'not found' }, 404);
  });
  return queries;
}

function renderView(overrides: Partial<DeviceListViewProps> = {}) {
  const props: DeviceListViewProps = { context: { scope: 'all' }, handlers: {}, messagingEnabled: false, ...overrides };
  return render(<DeviceListView {...props} />);
}

const LIST = 'devices-list-v2';
const table = () => screen.getByTestId(`${LIST}-table`);
const findRow = async (hostname: string) => {
  await screen.findByTestId(`${LIST}-table`);
  return within(table()).findByText(hostname);
};
const headers = () => within(table()).getAllByRole('columnheader').map((th) => th.textContent?.trim()).filter(Boolean);
const attentionCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/devices/attention-counts'));

beforeEach(() => {
  fetchMock.mockReset();
  granted.only = null;
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle' });
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('column chooser (old columnChooser)', () => {
  it('hides a column from the table when unticked', async () => {
    serve(() => [summary(1)]);
    renderView();
    await findRow('host-1');
    expect(headers()).toContain('Site');
    fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
    fireEvent.click(within(screen.getByTestId(`${LIST}-columns-option-site`)).getByRole('checkbox'));
    expect(headers()).not.toContain('Site');
  });

  it('cannot hide the Device column', async () => {
    serve(() => [summary(1)]);
    renderView();
    await findRow('host-1');
    fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
    const box = within(screen.getByTestId(`${LIST}-columns-option-hostname`)).getByRole('checkbox');
    expect(box).toBeDisabled();
    fireEvent.click(box);
    expect(headers()).toContain('Device');
  });

  it('moves a column so the swap is visible in the header', async () => {
    serve(() => [summary(1)]);
    renderView();
    await findRow('host-1');
    expect(headers().slice(0, 3)).toEqual(['Device', 'Class', 'Organization']);
    fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
    fireEvent.click(screen.getByTestId(`${LIST}-columns-move-up-organization`));
    expect(headers().slice(0, 3)).toEqual(['Device', 'Organization', 'Class']);
  });

  it('lists the Organization column as unavailable, with its reason, and does not draw it when one organization is selected', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never);
    serve(() => [summary(1)]);
    renderView({ context: { scope: 'org', orgId: 'org-1' } });
    await findRow('host-1');
    expect(headers()).not.toContain('Organization');
    fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
    const option = screen.getByTestId(`${LIST}-columns-option-organization`);
    expect(within(option).getByRole('checkbox')).toBeDisabled();
    expect(within(option).getByRole('checkbox')).not.toBeChecked();
    expect(option.textContent).toContain('Hidden because one organization is selected');
  });

  const CUSTOM_DEF = {
    id: 'cf-1', orgId: 'org-1', partnerId: null, name: 'Windows activation', fieldKey: 'bdr_windows_activation',
    type: 'text', options: null, required: false, defaultValue: null, deviceTypes: null,
  };
  const withCustomValue = () => [{ ...summary(1), customFields: { bdr_windows_activation: 'Notification' } } as DeviceSummary];

  it('lists a custom field in the picker, hidden until ticked', async () => {
    serve(withCustomValue, { customDefs: [CUSTOM_DEF] });
    renderView();
    await findRow('host-1');
    fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
    const option = await screen.findByTestId(`${LIST}-columns-option-custom.bdr_windows_activation`);
    expect(within(option).getByRole('checkbox')).not.toBeChecked();
    expect(screen.queryByTestId(`device-${uuid(1)}-custom-bdr_windows_activation`)).toBeNull();
  });

  // BUG (reported, not fixed): same root cause. normalize() drops a stored column id the
  // registry does not know at mount, and the custom definitions load after mount, so a
  // saved choice to show a custom field never comes back after a reload.
  it.fails('draws the value of a custom field the account has already opted into', async () => {
    window.localStorage.setItem(
      'breeze.list.u1.devices',
      JSON.stringify({ v: 1, pageSize: 25, columns: [{ id: 'hostname', visible: true }, { id: 'custom.bdr_windows_activation', visible: true }] }),
    );
    serve(withCustomValue, { customDefs: [CUSTOM_DEF] });
    renderView();
    await findRow('host-1');
    expect((await screen.findByTestId(`device-${uuid(1)}-custom-bdr_windows_activation`)).textContent).toBe('Notification');
  });

  // BUG (reported, not fixed): useListPreferences seeds its column list once from the
  // registry at mount, and toggleColumn maps over that list, so a custom column whose
  // definitions arrive after the first render needs a second click. it.fails flips red
  // when that is fixed, which is the cue to make this a plain `it`.
  it.fails('ticking a custom field in the picker shows its column on the first click', async () => {
    serve(withCustomValue, { customDefs: [CUSTOM_DEF] });
    renderView();
    await findRow('host-1');
    fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
    fireEvent.click(within(await screen.findByTestId(`${LIST}-columns-option-custom.bdr_windows_activation`)).getByRole('checkbox'));
    expect(await screen.findByTestId(`device-${uuid(1)}-custom-bdr_windows_activation`, {}, { timeout: 500 })).toBeTruthy();
  });

  it('ticking a custom field a second time does show its column (the first click is lost, see above)', async () => {
    serve(withCustomValue, { customDefs: [CUSTOM_DEF] });
    renderView();
    await findRow('host-1');
    fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
    const box = () => within(screen.getByTestId(`${LIST}-columns-option-custom.bdr_windows_activation`)).getByRole('checkbox');
    await screen.findByTestId(`${LIST}-columns-option-custom.bdr_windows_activation`);
    fireEvent.click(box());
    fireEvent.click(box());
    expect((await screen.findByTestId(`device-${uuid(1)}-custom-bdr_windows_activation`)).textContent).toBe('Notification');
  });
});

describe('no-match state (old emptyState)', () => {
  it('says the filters matched nothing and Clear filters clears them', async () => {
    serve((q) => (q.search ? [] : [summary(1)]));
    renderView();
    await findRow('host-1');
    fireEvent.click(screen.getByTestId('toolbar-search'));
    const state = await screen.findByTestId(`${LIST}-state-no-match`, {}, { timeout: 3000 });
    expect(state).toHaveTextContent('No results match');
    expect(screen.getByTestId('toolbar-stub')).toHaveAttribute('data-search', 'zzz-no-such-host');
    fireEvent.click(screen.getByTestId(`${LIST}-state-clear-filters`));
    expect(await findRow('host-1')).toBeInTheDocument();
    expect(screen.getByTestId('toolbar-stub')).toHaveAttribute('data-search', '');
  });
});

describe('bulk group membership (old groupMembership)', () => {
  const pick = (...ns: number[]) => {
    for (const n of ns) fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(n)}`));
  };

  it.each(['add-to-group', 'remove-from-group'] as const)('%s is enabled for a one-organization selection and hands the page the ticked rows', async (id) => {
    serve(() => [summary(1), summary(2, { siteId: 'site-2', siteName: 'Lab' })]);
    const handler = vi.fn();
    renderView({ handlers: { [id]: handler } });
    await findRow('host-1');
    pick(1, 2);
    const item = screen.getByTestId(`${LIST}-bulk-action-${id}`);
    expect(item).not.toHaveAttribute('aria-disabled');
    fireEvent.click(item);
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(handler.mock.calls[0]![0].map((r: DeviceSummary) => r.id)).toEqual([uuid(1), uuid(2)]);
  });

  it.each(['add-to-group', 'remove-from-group'] as const)('%s is disabled with the mixed-organization reason when the agents span two organizations', async (id) => {
    serve(() => [summary(1), summary(2, { orgId: 'org-2', orgName: 'Org Two' })]);
    const handler = vi.fn();
    renderView({ handlers: { 'add-to-group': handler, 'remove-from-group': handler } });
    await findRow('host-1');
    pick(1);
    expect(screen.getByTestId(`${LIST}-bulk-action-${id}`)).not.toHaveAttribute('aria-disabled');
    pick(2);
    const item = screen.getByTestId(`${LIST}-bulk-action-${id}`);
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item.getAttribute('title')).toBe('The selection spans more than one organization.');
    fireEvent.click(item);
    expect(handler).not.toHaveBeenCalled();
  });

  it('is left out without devices:write', async () => {
    granted.only = new Set(['devices:read']);
    serve(() => [summary(1)]);
    renderView({ handlers: { 'add-to-group': vi.fn(), 'remove-from-group': vi.fn(), compare: vi.fn() } });
    await findRow('host-1');
    pick(1);
    const bar = screen.getByTestId(`${LIST}-bulk`);
    expect(within(bar).queryByTestId(`${LIST}-bulk-action-add-to-group`)).toBeNull();
    expect(within(bar).queryByTestId(`${LIST}-bulk-action-remove-from-group`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-bulk-more`)).toBeNull();
  });
});

describe('Attention column requests (old attention)', () => {
  it('reads the counts of the rows on the page in one request and draws the pills', async () => {
    const id1 = uuid(1);
    serve(() => [summary(1), summary(2)], {
      attention: () => json({ counts: { [id1]: { alerts: { ...zero, critical: 2, high: 4 }, tickets: 3 } } }),
    });
    renderView();
    await findRow('host-1');
    const pill = (await within(table()).findAllByTestId(`device-${id1}-attention-alerts`))[0]!;
    expect(pill.textContent).toBe('2 critical');
    expect(within(table()).getByTestId(`device-${uuid(2)}-attention-none`)).toBeTruthy();
    expect(attentionCalls()).toHaveLength(1);
    const ids = new URL(String(attentionCalls()[0]![0]), 'http://x').searchParams.get('ids')!.split(',');
    expect(ids.sort()).toEqual([uuid(1), uuid(2)].sort());
  });

  it('only asks for the rows of the current page', async () => {
    serve((q) => Array.from({ length: 12 }, (_, i) => summary(i + 1)).slice(0, q.pageSize));
    window.history.replaceState(null, '', '/devices#size=10');
    renderView();
    await findRow('host-1');
    await waitFor(() => expect(attentionCalls().length).toBeGreaterThan(0));
    const ids = new URL(String(attentionCalls()[0]![0]), 'http://x').searchParams.get('ids')!.split(',');
    expect(ids.length).toBeLessThanOrEqual(10);
  });

  it('does not request counts when the Attention column is hidden', async () => {
    let page = 1;
    serve(() => (page === 1 ? [summary(1)] : [summary(3)]));
    const props: DeviceListViewProps = { context: { scope: 'all' }, handlers: {}, messagingEnabled: false };
    const { rerender } = render(<DeviceListView {...props} />);
    await findRow('host-1');
    // The first page shows the column; let its debounced request go out, or it can
    // land after the mockClear below on a slow runner.
    await waitFor(() => expect(attentionCalls()).toHaveLength(1));
    fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
    fireEvent.click(within(screen.getByTestId(`${LIST}-columns-option-attention`)).getByRole('checkbox'));
    expect(headers()).not.toContain('Attention');
    fetchMock.mockClear();
    page = 2;
    // Rows with ids the hook has not seen, read while the column is hidden.
    rerender(<DeviceListView {...props} refreshKey={1} />);
    await findRow('host-3');
    await new Promise((r) => setTimeout(r, 400));
    expect(attentionCalls()).toHaveLength(0);
  });
});

describe('pt-BR list (old ptBR)', () => {
  beforeEach(async () => {
    await applyLocale('pt-BR');
  });
  afterEach(async () => {
    await applyLocale('en');
  });

  it('translates the table headers and the row checkbox name', async () => {
    serve(() => [summary(1)]);
    renderView();
    await findRow('host-1');
    const h = headers();
    for (const label of ['Dispositivo', 'Organização', 'Local', 'SO', 'Função', 'Status']) expect(h).toContain(label);
    expect(within(table()).getByLabelText('Selecionar host-1')).toBeInTheDocument();
    for (const english of ['Device', 'Organization', 'Site', 'Role']) expect(h).not.toContain(english);
  });
});

describe('table chrome (old polish)', () => {
  it('names each row checkbox after its device, and the page checkbox for the page', async () => {
    serve(() => [summary(1, { displayName: 'Front desk' })]);
    renderView();
    await findRow('Front desk');
    expect(within(table()).getByLabelText('Select Front desk')).toBeInTheDocument();
    expect(screen.getByTestId(`${LIST}-table-select-page`)).toBeInTheDocument();
  });

  it('draws the whole page of rows with the table and the phone cards from one read', async () => {
    const queries = serve(() => [summary(1), summary(2)]);
    renderView();
    await findRow('host-1');
    expect(within(table()).getAllByRole('row')).toHaveLength(3);
    expect(queries.filter((q) => q.page === 1).length).toBeGreaterThan(0);
  });
});
