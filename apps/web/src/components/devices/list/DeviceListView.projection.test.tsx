import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterFieldDefinition } from '@breeze/shared';

import '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { decodeListFilter } from '../../shared/list/useListHashState';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';
import { json, serveDeviceList, summary, uuid } from './deviceListTestKit';

// What a page that reads a projection adds to the list: a default order, its
// own quick filters and filter fields, and a column in a standard one's place.

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'projection-list';

const FIELDS: FilterFieldDefinition[] = [
  { key: 'patch.failed', label: 'Failed patch installs', category: 'patches', type: 'number', operators: ['greaterThan', 'equals'] },
  { key: 'patch.compliant', label: 'Patch compliant', category: 'patches', type: 'boolean', operators: ['equals', 'notEquals'] },
];
const QUICK = [
  { id: 'failed', label: 'Failed installs', count: 3, condition: { field: 'patch.failed', operator: 'greaterThan' as const, value: 0 } },
  { id: 'compliant', label: 'Compliant', condition: { field: 'patch.compliant', operator: 'equals' as const, value: true } },
  { id: 'needs', label: 'Needs patches', condition: { field: 'patch.compliant', operator: 'equals' as const, value: false } },
];

const ringInclude = (ringId?: string) => [{ name: 'patch', args: ringId ? { ringId } : {} }];

const BASE: DeviceListViewProps = {
  listId: 'projection.test',
  hashPrefix: 'devices',
  context: { scope: 'all' },
  include: ringInclude(),
  handlers: { reboot: vi.fn() },
  onMatchingTargets: vi.fn(),
  messagingEnabled: false,
  defaultSort: { key: 'patch.attention', dir: 'desc' },
  filterFields: FIELDS,
  quickFilters: QUICK,
  testId: LIST,
};

function serve(total = 3) {
  return serveDeviceList(
    fetchMock,
    () => ({ rows: Array.from({ length: 3 }, (_, i) => summary(i + 1, { pendingReboot: true, status: 'offline' })), total }),
    (url, body) => {
      if (url === '/devices/query/targets') {
        return (body as { countOnly?: boolean }).countOnly
          ? json({ counts: { reboot: { eligible: total, overCap: false, blockReason: null } } })
          : json({
              eligibleIds: [uuid(1)], eligibleCount: 1, maxTargets: 500, overCap: false, blockReason: null, skipped: {},
              deviceReportedFields: ['patch.failed'],
            });
      }
      return json({ data: [] });
    },
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/patches');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
});

const loaded = () => screen.findByTestId(`${LIST}-table`);

describe('DeviceListView default order', () => {
  it('asks for the default order until the user chooses one, and a link carries it', async () => {
    const server = serve();
    render(<DeviceListView {...BASE} />);
    await loaded();
    expect(server.queries[0].sort).toEqual({ key: 'patch.attention', dir: 'desc' });
    await waitFor(() => expect(window.location.hash).toContain('devices.sort=patch.attention.desc'));
  });

  it('a refused saved or linked sort falls back to the default order, and a refused default shows the error without a loop', async () => {
    window.history.replaceState(null, '', '/patches#devices.sort=hostname.asc');
    const refused = () => json({ error: 'bad sort', code: 'INVALID_LIST_QUERY', details: { path: ['sort', 'key'] } }, 400);
    const server = serveDeviceList(fetchMock, (q) => (q.sort?.key === 'hostname' ? refused() : { rows: [summary(1)], total: 1 }), () => json({ data: [] }));
    const first = render(<DeviceListView {...BASE} />);
    await loaded();
    expect(server.queries.map((q) => q.sort?.key)).toEqual(['hostname', 'patch.attention']);
    first.unmount();

    window.history.replaceState(null, '', '/patches');
    const always = serveDeviceList(fetchMock, refused, () => json({ data: [] }));
    render(<DeviceListView {...BASE} />);
    expect(await screen.findByText('bad sort')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(always.queries.length).toBeLessThanOrEqual(2);
  });

  it('a sort in the URL wins over the default', async () => {
    window.history.replaceState(null, '', '/patches#devices.sort=hostname.asc');
    const server = serve();
    render(<DeviceListView {...BASE} />);
    await loaded();
    expect(server.queries[0].sort).toEqual({ key: 'hostname', dir: 'asc' });
  });
});

describe('DeviceListView when the projection arguments change', () => {
  it('drops the selection and goes back to page 1', async () => {
    window.history.replaceState(null, '', '/patches#devices.page=2');
    const server = serve(300);
    const { rerender } = render(<DeviceListView {...BASE} />);
    await loaded();
    expect(server.queries[0].page).toBe(2);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    expect(await screen.findByTestId(`${LIST}-bulk`)).toBeInTheDocument();

    const before = server.queries.length;
    rerender(<DeviceListView {...BASE} include={ringInclude('ring-1')} />);
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull());
    await waitFor(() => expect(server.queries.length).toBeGreaterThan(before));
    const last = server.queries[server.queries.length - 1];
    expect(last.include).toEqual(ringInclude('ring-1'));
    expect(last.page).toBe(1);
  });

  it('drops an "all matching" answer still on its way: it is of the other set', async () => {
    let answer: (res: Response) => void = () => {};
    serveDeviceList(fetchMock, () => ({ rows: [summary(1), summary(2)], total: 300 }), (url, body) => {
      if (url !== '/devices/query/targets') return json({ data: [] });
      return (body as { countOnly?: boolean }).countOnly
        ? json({ counts: { reboot: { eligible: 300, overCap: false, blockReason: null } } })
        : new Promise<Response>((resolve) => { answer = resolve; });
    });
    const { rerender } = render(<DeviceListView {...BASE} />);
    await loaded();
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    const reboot = await screen.findByTestId(`${LIST}-bulk-action-reboot`);
    await waitFor(() => expect(reboot).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(reboot);
    rerender(<DeviceListView {...BASE} include={ringInclude('ring-1')} />);
    await act(async () => answer(json({
      eligibleIds: [uuid(1)], eligibleCount: 1, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [],
    })));
    expect(screen.queryByTestId(`${LIST}-matching-confirm`)).toBeNull();
  });

  it('keeps the selection when the page passes an equal include in a new object', async () => {
    serve();
    const { rerender } = render(<DeviceListView {...BASE} />);
    await loaded();
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    rerender(<DeviceListView {...BASE} include={ringInclude()} />);
    expect(await screen.findByTestId(`${LIST}-bulk`)).toBeInTheDocument();
  });
});

describe('DeviceListView columns', () => {
  it('a page column with a standard id takes the standard one’s place', async () => {
    serve();
    render(
      <DeviceListView
        {...BASE}
        defaultColumns={['hostname', 'pendingReboot']}
        extraColumns={[{ id: 'pendingReboot', label: 'Reboot', sortKey: 'pendingReboot', cell: () => 'page cell' }]}
      />,
    );
    const table = await loaded();
    expect(within(table).getAllByRole('columnheader', { name: /reboot/i })).toHaveLength(1);
    expect(within(table).getAllByText('page cell')).toHaveLength(3);
  });

  it('the Columns menu offers the page column, not the standard one, while it is hidden', async () => {
    serve();
    render(
      <DeviceListView
        {...BASE}
        defaultColumns={['hostname']}
        extraColumns={[{ id: 'pendingReboot', label: 'Page reboot', sortKey: 'pendingReboot', cell: () => 'page cell' }]}
      />,
    );
    await loaded();
    fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
    expect(screen.getByTestId(`${LIST}-columns-option-pendingReboot`).closest('li, label, div')).toHaveTextContent('Page reboot');
  });
});

describe('DeviceListView page filter fields', () => {
  const lastFilter = () => {
    const raw = new URLSearchParams(window.location.hash.slice(1)).get('devices.filters');
    return raw ? decodeListFilter(raw) : null;
  };

  it('draws the page quick filters in place of the standard ones, and a click filters on the server', async () => {
    const server = serve();
    render(<DeviceListView {...BASE} />);
    await loaded();
    const chips = screen.getByTestId('quick-add-chips');
    expect(within(chips).getAllByRole('button').map((b) => b.textContent)).toEqual(['Failed installs (3)', 'Compliant', 'Needs patches']);
    fireEvent.click(screen.getByTestId('quick-add-failed'));
    await waitFor(() =>
      expect(server.queries[server.queries.length - 1].filter).toEqual({
        operator: 'AND',
        conditions: [{ field: 'patch.failed', operator: 'greaterThan', value: 0 }],
      }),
    );
    expect(screen.getByTestId('quick-add-failed')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('filter-chip-patch.failed')).toHaveTextContent('Failed patch installs > 0');
  });

  it('two quick filters of one field switch, and never combine', async () => {
    serve();
    render(<DeviceListView {...BASE} />);
    await loaded();
    fireEvent.click(screen.getByTestId('quick-add-compliant'));
    fireEvent.click(screen.getByTestId('quick-add-needs'));
    expect(lastFilter()).toEqual({ operator: 'AND', conditions: [{ field: 'patch.compliant', operator: 'equals', value: false }] });
    expect(screen.getByTestId('filter-chip-patch.compliant')).toHaveTextContent('Patch compliant is No');
  });

  it('offers the page fields in Add filter; a yes/no field starts at Yes', async () => {
    serve();
    render(<DeviceListView {...BASE} />);
    await loaded();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId('filter-add-field-patch.compliant'));
    expect(lastFilter()).toEqual({ operator: 'AND', conditions: [{ field: 'patch.compliant', operator: 'equals', value: true }] });
  });

  it('a page field is never previewed or saved as a group: only this list can read it', async () => {
    const server = serve();
    render(<DeviceListView {...BASE} />);
    await loaded();
    fireEvent.click(screen.getByTestId('quick-add-failed'));
    fireEvent.click(screen.getByTestId('filter-chip-patch.failed'));
    // Past the list's own debounce and reload, then the preview's debounce.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(server.calls.some((c) => c.url === '/filters/preview')).toBe(false);
    // Control: a catalog field's chip is previewed here.
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId('filter-add-field-daysSinceLastSeen'));
    // The first chip's editor is still open: the new one is the last.
    fireEvent.change(screen.getAllByTestId('value-number-input').at(-1)!, { target: { value: '7' } });
    await waitFor(() => expect(server.calls.some((c) => c.url === '/filters/preview')).toBe(true), { timeout: 4_000 });
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    const save = await screen.findByTestId('device-group-menu-save-as-group');
    expect(save).toBeDisabled();
    expect(save).toHaveAttribute('title', 'This filter uses fields that only this list can read, so it cannot be a device group');
  });

  it('the "all matching" confirmation names the page fields in words', async () => {
    serve(300);
    render(<DeviceListView {...BASE} />);
    await loaded();
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    const reboot = await screen.findByTestId(`${LIST}-bulk-action-reboot`);
    await waitFor(() => expect(reboot).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(reboot);
    expect(await screen.findByTestId(`${LIST}-matching-device-reported`)).toHaveTextContent('Failed patch installs');
  });

  it('two conditions on one page field stay two: the server takes no "any of" for it', async () => {
    serve();
    render(<DeviceListView {...BASE} />);
    await loaded();
    fireEvent.click(screen.getByTestId('quick-add-compliant'));
    fireEvent.click(screen.getByTestId('filter-advanced-toggle'));
    fireEvent.click(within(await screen.findByTestId('device-filter-advanced-panel')).getByRole('button', { name: 'Condition' }));
    fireEvent.click(screen.getAllByTestId('condition-field-button')[1]!);
    fireEvent.click(screen.getByTestId('condition-field-patch.compliant'));
    await waitFor(() => expect(lastFilter()?.conditions).toHaveLength(2));
    expect(lastFilter()?.conditions.map((c) => (c as { operator: string }).operator)).toEqual(['equals', 'equals']);
  });

  it('a list without page fields keeps the standard quick filters and fields', async () => {
    serve();
    render(<DeviceListView {...BASE} filterFields={undefined} quickFilters={undefined} />);
    await loaded();
    expect(screen.getByTestId('quick-add-online')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(screen.queryByTestId('filter-add-field-patch.failed')).toBeNull();
  });
});
