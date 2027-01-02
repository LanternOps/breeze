import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery, FilterConditionGroup } from '@breeze/shared';

import '../../../lib/i18n';
import { downloadBlob } from '../../../lib/downloadBlob';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { showToast } from '../../shared/Toast';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';
import { serveDeviceList, summary, uuid } from './deviceListTestKit';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../../lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('../DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({
    value,
    onChange,
    onListFiltersChange,
  }: {
    value: FilterConditionGroup | null;
    onChange?: (next: FilterConditionGroup | null) => void;
    onListFiltersChange?: (next: { search: string }) => void;
  }) => (
    <div data-testid="toolbar-stub" data-filter={JSON.stringify(value)}>
      <button
        type="button"
        data-testid="toolbar-stub-filter"
        onClick={() => onChange?.({ operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] })}
      />
      <button type="button" data-testid="toolbar-stub-search" onClick={() => onListFiltersChange?.({ search: 'host-9' })} />
      <button type="button" data-testid="toolbar-stub-search-short" onClick={() => onListFiltersChange?.({ search: 'h' })} />
    </div>
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'devices-list-v2';

type ExportBody = { query: DeviceListQuery; columns: string[]; projectionColumns?: unknown[]; rowIds?: string[] };

function csv(status = 200, body = 'Device\r\nhost-1\r\n') {
  return new Response(status === 200 ? body : JSON.stringify({ error: 'Too many rows', code: 'EXPORT_TOO_LARGE' }), {
    status,
    headers:
      status === 200
        ? { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="devices-2026-12-13.csv"' }
        : { 'Content-Type': 'application/json' },
  });
}

function serve(total: number, exportStatus = 200) {
  const rows = [summary(1), summary(2), summary(3)];
  return serveDeviceList(fetchMock, () => ({ rows, total }), (url) => (url === '/devices/query/export' ? csv(exportStatus) : undefined));
}

const exportBodies = (server: ReturnType<typeof serve>) =>
  server.calls.filter((c) => c.url === '/devices/query/export').map((c) => c.body as ExportBody);

function renderView(overrides: Partial<DeviceListViewProps> = {}) {
  const props: DeviceListViewProps = { context: { scope: 'all' }, handlers: { reboot: vi.fn() }, messagingEnabled: false, ...overrides };
  return render(<DeviceListView {...props} />);
}

async function openExport() {
  await screen.findByTestId(`${LIST}-table`);
  fireEvent.click(screen.getByTestId(`${LIST}-export`));
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(downloadBlob).mockReset();
  vi.mocked(showToast).mockReset();
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

describe('DeviceListView: CSV export', () => {
  it('exports this page through the server export, for the page rows and the visible columns', async () => {
    const server = serve(3);
    renderView();
    await openExport();
    fireEvent.click(await screen.findByTestId(`${LIST}-export-page`));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    const [body] = exportBodies(server);
    expect(body!.rowIds).toEqual([`agent:${uuid(1)}`, `agent:${uuid(2)}`, `agent:${uuid(3)}`]);
    expect(body!.query).toEqual(server.queries.at(-1));
    // The visible default columns, Attention among them (the server reads its counts, #14049).
    expect(body!.columns).toContain('hostname');
    expect(body!.columns).toContain('status');
    expect(body!.columns).toContain('attention');
    expect(body!.columns).not.toContain('diskUsage');
    expect(vi.mocked(downloadBlob).mock.calls[0]![1]).toMatch(/devices-\d{4}-\d{2}-\d{2}\.csv$/);
  });

  it('sends the page\'s own columns, and says which it could not export (#14311)', async () => {
    const server = serve(3);
    const extraColumns = [
      { id: 'pageSignIn', label: 'Sign-in', cell: () => null, defaultVisible: true, exportProjection: { projection: 'onedrive', field: 'signedIn' } },
      { id: 'pageOnly', label: 'Page only', cell: () => null, defaultVisible: true },
    ];
    renderView({
      extraColumns,
      defaultColumns: ['hostname', 'pageSignIn', 'pageOnly'],
      include: [{ name: 'onedrive', args: {} }],
    });
    await openExport();
    fireEvent.click(await screen.findByTestId(`${LIST}-export-page`));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    const [body] = exportBodies(server);
    expect(body!.columns).toEqual(['hostname']);
    expect(body!.projectionColumns).toEqual([{ header: 'Sign-in', projection: 'onedrive', field: 'signedIn' }]);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('Page only') }));
  });

  it('exports the ticked rows by id', async () => {
    const server = serve(3);
    renderView();
    await screen.findByTestId(`${LIST}-table`);
    const table = screen.getByTestId(`${LIST}-table`);
    fireEvent.click(within(table).getByTestId(`${LIST}-table-select-agent:${uuid(2)}`));
    fireEvent.click(within(table).getByTestId(`${LIST}-table-select-agent:${uuid(3)}`));
    await openExport();
    fireEvent.click(await screen.findByTestId(`${LIST}-export-selection`));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(exportBodies(server)[0]!.rowIds).toEqual([`agent:${uuid(2)}`, `agent:${uuid(3)}`]);
  });

  it('with nothing ticked the selection item is disabled and says why', async () => {
    serve(3);
    renderView();
    await openExport();
    const item = await screen.findByTestId(`${LIST}-export-selection`);
    expect(item).toHaveAttribute('aria-disabled', 'true');
  });

  it('exports everything matching the filter without row ids', async () => {
    const server = serve(3214);
    renderView();
    await openExport();
    fireEvent.click(await screen.findByTestId(`${LIST}-export-matching`));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(exportBodies(server)[0]!.rowIds).toBeUndefined();
  });

  it('over 10,000 matching rows the all-matching item is disabled with the reason', async () => {
    const server = serve(12_000);
    renderView();
    await openExport();
    const item = await screen.findByTestId(`${LIST}-export-matching`);
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent(/10,000/);
    fireEvent.click(item);
    expect(exportBodies(server)).toHaveLength(0);
  });

  it('a refused export says why and downloads nothing', async () => {
    serve(3, 422);
    renderView();
    await openExport();
    fireEvent.click(await screen.findByTestId(`${LIST}-export-page`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Too many rows' })));
    expect(downloadBlob).not.toHaveBeenCalled();
  });
});

describe('DeviceListView: CSV export guards', () => {
  it('with nothing matching, the all-matching item is disabled', async () => {
    const server = serveDeviceList(fetchMock, () => ({ rows: [], total: 0 }));
    renderView({ emptyState: <p>empty</p> });
    await screen.findByText('empty');
    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    const item = await screen.findByTestId(`${LIST}-export-matching`);
    expect(item).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(item);
    expect(server.calls.filter((c) => c.url === '/devices/query/export')).toHaveLength(0);
  });

  it('a second export while one downloads sends nothing', async () => {
    let release: (r: Response) => void = () => {};
    const server = serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1 }), (url) =>
      url === '/devices/query/export' ? new Promise<Response>((r) => (release = r)) : undefined,
    );
    renderView();
    await openExport();
    fireEvent.click(await screen.findByTestId(`${LIST}-export-page`));
    await waitFor(() => expect(server.calls.filter((c) => c.url === '/devices/query/export')).toHaveLength(1));
    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    fireEvent.click(await screen.findByTestId(`${LIST}-export-page`));
    expect(server.calls.filter((c) => c.url === '/devices/query/export')).toHaveLength(1);
    release(csv());
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
  });
});

describe('DeviceListView: CSV export of an all-matching selection', () => {
  async function selectAllMatching() {
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
  }

  it('exports the matching set as a query, without row ids', async () => {
    const server = serve(3214);
    renderView();
    await selectAllMatching();
    await openExport();
    fireEvent.click(await screen.findByTestId(`${LIST}-export-selection`));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(exportBodies(server)[0]!.rowIds).toBeUndefined();
  });

  it('with a row unticked since, the selection item is disabled and posts nothing', async () => {
    const server = serve(3214);
    renderView();
    await selectAllMatching();
    fireEvent.click(within(screen.getByTestId(`${LIST}-table`)).getByTestId(`${LIST}-table-select-agent:${uuid(2)}`));
    await openExport();
    const item = await screen.findByTestId(`${LIST}-export-selection`);
    expect(item).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(item);
    expect(exportBodies(server)).toHaveLength(0);
  });
});

describe('DeviceListView: CSV export network failure', () => {
  it('a network failure says the export failed, not the browser\'s raw message', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1 }), (url) => {
      if (url === '/devices/query/export') throw new TypeError('Failed to fetch');
      return undefined;
    });
    renderView();
    await openExport();
    fireEvent.click(await screen.findByTestId(`${LIST}-export-page`));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The export failed. Try again.' })),
    );
    expect(downloadBlob).not.toHaveBeenCalled();
  });
});

describe('DeviceListView: grid view', () => {
  it('draws the same page as cards from the same source, with the pager', async () => {
    const server = serve(120);
    renderView({
      gridCard: (row) => (
        <div key={row.rowId} data-testid={`card-${row.hostname}`}>
          {row.hostname}
        </div>
      ),
    });
    expect(await screen.findByTestId('card-host-1')).toBeInTheDocument();
    expect(screen.getByTestId('card-host-3')).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-table`)).toBeNull();
    expect(screen.getByTestId(`${LIST}-pager-range`)).toHaveTextContent(/120/);
    expect(server.queries).toHaveLength(1);
    expect(server.queries[0]).toMatchObject({ page: 1, class: 'agent' });
  });

  it('ticks a card into the bulk bar, and does not open the device', async () => {
    serve(120);
    const open = vi.fn();
    renderView({ gridCard: (row) => <div key={row.rowId} onClick={open} data-testid={`card-${row.hostname}`}>{row.hostname}</div> });
    await screen.findByTestId('card-host-1');
    const box = within(screen.getByTestId(`${LIST}-grid`)).getByRole('checkbox', { name: 'Select host-1' });
    const marked = (host: string) => screen.getByTestId(`card-${host}`).closest('.ring-2');
    expect(marked('host-1')).toBeNull();
    fireEvent.click(box);
    expect(box).toBeChecked();
    // The mark of a ticked phone card, on this card alone.
    expect(marked('host-1')).toHaveClass('ring-primary/40');
    expect(marked('host-2')).toBeNull();
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('1 selected');
    expect(open).not.toHaveBeenCalled();
  });
});

/** A list server whose answer to each list read the test decides (the nth read, from 1). */
function serveReads(answer: (query: DeviceListQuery, n: number) => Response | Promise<Response>) {
  const exports: ExportBody[] = [];
  const queries: DeviceListQuery[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const body = init?.body !== undefined ? JSON.parse(String(init.body)) : undefined;
    if (url === '/devices/query') {
      queries.push(body as DeviceListQuery);
      return answer(body as DeviceListQuery, queries.length);
    }
    if (url === '/devices/query/export') {
      exports.push(body as ExportBody);
      return csv();
    }
    return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
  });
  return { exports, queries };
}

function listPage(query: DeviceListQuery, rows: ReturnType<typeof summary>[], total: number | null, classCounts?: Record<string, number>) {
  return new Response(
    JSON.stringify({
      data: rows,
      pagination: { page: query.page, pageSize: query.pageSize, total },
      ...(classCounts ? { classCounts } : {}),
      appliedSort: null,
      evaluatedAt: new Date(0).toISOString(),
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('DeviceListView: CSV export while the source changes', () => {
  const props: DeviceListViewProps = { context: { scope: 'all' }, handlers: { reboot: vi.fn() }, messagingEnabled: false };

  it.each<[string, Partial<DeviceListViewProps>]>([
    ['another source', { include: [{ name: 'onedrive', args: {} }] }],
    ['another organization', { context: { scope: 'org', orgId: 'org-2' } }],
  ])('while %s loads, the menu offers nothing of the previous page and sends no query of it (#14506)', async (_name, change) => {
    const server = serveReads((query, n) =>
      // The second read's answer never comes during the test.
      n > 1 ? new Promise<Response>(() => {}) : listPage(query, [summary(1), summary(2), summary(3)], 7, { agent: 5, network: 0, manual: 2 }),
    );
    const { rerender } = render(<DeviceListView {...props} />);
    await openExport();
    expect(await screen.findByTestId(`${LIST}-export-matching`)).toHaveTextContent('All matching (7)');
    expect(screen.getByTestId('device-class-segment')).toBeInTheDocument();

    // The menu is still open when the list changes.
    rerender(<DeviceListView {...props} {...change} />);
    await waitFor(() => expect(server.queries).toHaveLength(2));

    expect(screen.queryByText('All matching (7)')).toBeNull();
    // Whatever is still on screen, choosing it sends nothing of the first page.
    for (const item of ['page', 'matching']) {
      const stale = screen.queryByTestId(`${LIST}-export-${item}`);
      if (stale) fireEvent.click(stale);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(server.exports).toEqual([]);
    // No page of the new list yet: as before the first page, no menu and no counts.
    expect(screen.queryByTestId(`${LIST}-export`)).toBeNull();
    expect(screen.queryByTestId('device-class-segment')).toBeNull();
  });

  it('a page turn that reuses the total keeps it, and exports the new page', async () => {
    const server = serveReads((query) =>
      listPage(query, [summary(query.page)], query.includeTotal === false ? null : 120),
    );
    render(<DeviceListView {...props} />);
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(screen.getByTestId(`${LIST}-pager-next`));
    await within(screen.getByTestId(`${LIST}-table`)).findByText('host-2');
    expect(server.queries.at(-1)!.includeTotal).toBe(false);
    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    expect(await screen.findByTestId(`${LIST}-export-matching`)).toHaveTextContent('All matching (120)');
    fireEvent.click(screen.getByTestId(`${LIST}-export-page`));
    await waitFor(() => expect(server.exports).toHaveLength(1));
    expect(server.exports[0]!.rowIds).toEqual([`agent:${uuid(2)}`]);
    expect(server.exports[0]!.query.page).toBe(2);
  });
});

describe('DeviceListView: CSV export while the rows change within the list', () => {
  const props: DeviceListViewProps = { context: { scope: 'all' }, handlers: { reboot: vi.fn() }, messagingEnabled: false };

  it.each<[string, () => void]>([
    ['another class', () => fireEvent.click(screen.getByTestId('device-class-segment-manual'))],
    ['another filter', () => fireEvent.click(screen.getByTestId('toolbar-stub-filter'))],
    ['another search', () => fireEvent.click(screen.getByTestId('toolbar-stub-search'))],
  ])('while %s loads, the menu offers nothing of the shown rows and sends no query of them (#14506)', async (_name, change) => {
    const server = serveReads((query, n) =>
      // The second read's answer never comes during the test.
      n > 1 ? new Promise<Response>(() => {}) : listPage(query, [summary(1), summary(2), summary(3)], 7, { agent: 5, network: 0, manual: 2 }),
    );
    render(<DeviceListView {...props} />);
    await openExport();
    expect(await screen.findByTestId(`${LIST}-export-matching`)).toHaveTextContent('All matching (7)');

    change();
    await waitFor(() => expect(server.queries).toHaveLength(2));
    expect(server.queries[1]).not.toEqual(server.queries[0]);

    expect(screen.queryByText('All matching (7)')).toBeNull();
    // Whatever is still on screen, choosing it sends nothing of the shown rows.
    const trigger = screen.queryByTestId(`${LIST}-export`);
    if (trigger && !screen.queryByTestId(`${LIST}-export-matching`)) fireEvent.click(trigger);
    for (const item of ['page', 'matching']) {
      const stale = screen.queryByTestId(`${LIST}-export-${item}`);
      if (stale) fireEvent.click(stale);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(server.exports).toEqual([]);
    // As during a change of organization or source: no menu until the new rows load.
    expect(screen.queryByTestId(`${LIST}-export`)).toBeNull();
  });

  it.each<[string, () => void]>([
    ['a sort', () => fireEvent.click(screen.getByTestId(`${LIST}-table-sort-hostname`))],
    ['a page turn', () => fireEvent.click(screen.getByTestId(`${LIST}-pager-next`))],
  ])('while %s loads, All matching stays with the same total, and This page exports the rows still drawn', async (_name, change) => {
    const server = serveReads((query, n) =>
      n > 1 ? new Promise<Response>(() => {}) : listPage(query, [summary(1), summary(2), summary(3)], 120),
    );
    render(<DeviceListView {...props} />);
    await screen.findByTestId(`${LIST}-table`);

    change();
    await waitFor(() => expect(server.queries).toHaveLength(2));
    // The first page is still the one drawn while the next one loads.
    expect(within(screen.getByTestId(`${LIST}-table`)).getByText('host-1')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    const matching = await screen.findByTestId(`${LIST}-export-matching`);
    expect(matching).toHaveTextContent('All matching (120)');
    expect(matching).not.toHaveAttribute('aria-disabled', 'true');
    expect(matching).not.toBeDisabled();
    fireEvent.click(screen.getByTestId(`${LIST}-export-page`));
    await waitFor(() => expect(server.exports).toHaveLength(1));
    expect(server.exports[0]!.rowIds).toEqual([`agent:${uuid(1)}`, `agent:${uuid(2)}`, `agent:${uuid(3)}`]);

    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    fireEvent.click(await screen.findByTestId(`${LIST}-export-matching`));
    await waitFor(() => expect(server.exports).toHaveLength(2));
    expect(server.exports[1]!.rowIds).toBeUndefined();
    expect(server.exports[1]!.query).toMatchObject({ class: 'agent', page: 1 });
  });

  it('a search too short to send keeps the menu: the rows asked for are the rows shown', async () => {
    const server = serveReads((query) => listPage(query, [summary(1), summary(2), summary(3)], 7));
    render(<DeviceListView {...props} />);
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(screen.getByTestId('toolbar-stub-search-short'));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(server.queries.every((q) => q.search === undefined)).toBe(true);
    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    expect(await screen.findByTestId(`${LIST}-export-matching`)).toHaveTextContent('All matching (7)');
  });
});
