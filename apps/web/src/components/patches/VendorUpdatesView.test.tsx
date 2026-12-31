import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListOemUpdateProjection, DeviceSummary } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { decodeListFilter, encodeListFilter } from '../shared/list/useListHashState';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';

// The Vendor updates tab on the shared device list (#13868): the `oemUpdate`
// projection, with `GET /oem-updates/fleet` kept as the refresh trigger and the
// source of the state counts.

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import VendorUpdatesView from './VendorUpdatesView';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'vendor-updates-list';
const ORG_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ORG_B = 'bbbbbbbb-0000-4000-8000-000000000001';

const COUNTS = { up_to_date: 12, overdue: 3, failing: 2, not_supported: 4, not_managed: 40, waiting_for_reboot: 5, reboot_overdue: 1 };

const oem = (over: Partial<DeviceListOemUpdateProjection> = {}): DeviceListOemUpdateProjection => ({
  state: 'overdue', lane: 'dell', lastOutcome: 'failed', lastAttemptAt: '2027-02-20T02:00:00.000Z', lastSuccessAt: null,
  rebootPendingSince: null, scheduleNotHandedBack: false, pendingRefresh: false, ...over,
});
const device = (n: number, p: Partial<DeviceListOemUpdateProjection> = {}, over: Partial<DeviceSummary> = {}) =>
  summary(n, { orgId: ORG_A, orgName: 'Alpha Org', siteName: 'Main', projections: { oemUpdate: oem(p) }, ...over });

type Answer = (url: string) => Response | Promise<Response> | undefined;
type Fleet = { counts?: Record<string, number>; pendingRefresh?: number };

function serve(opts: { rows?: () => DeviceSummary[]; fleet?: Answer; total?: number } = {}) {
  const rows = opts.rows ?? (() => [device(1)]);
  return serveDeviceList(fetchMock, () => {
    const page = rows();
    return { rows: page, total: opts.total ?? page.length };
  }, (url, body) => {
    if (url === '/devices/query/targets') {
      const b = body as { countOnly?: boolean; actions?: string[] };
      if (b.countOnly) return json({ counts: Object.fromEntries((b.actions ?? []).map((id) => [id, { eligible: 2, overCap: false, blockReason: null }])) });
      return json({ eligibleIds: [uuid(1), uuid(2)], eligibleCount: 2, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
    }
    if (url.startsWith('/oem-updates/fleet')) return opts.fleet?.(url) ?? json(fleetBody());
    return json({ data: [] });
  });
}
const fleetBody = (over: Fleet = {}) => ({ counts: over.counts ?? COUNTS, total: 1, devices: [], ...(over.pendingRefresh ? { pendingRefresh: over.pendingRefresh } : {}) });

/** A trigger answer the test releases by hand. */
function deferred() {
  let release!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => { release = resolve; });
  return { promise, release };
}

/** Holds the list's reads until `open()`: the trigger then answers before the first page. */
function holdListReads() {
  const served = fetchMock.getMockImplementation()!;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/devices/query') await gate;
    return served(url, init);
  });
  return { open };
}

const fleetCalls = (server: ReturnType<typeof serve>) => server.calls.filter((c) => c.url.startsWith('/oem-updates/fleet'));
const table = () => screen.findByTestId(`${LIST}-table`);
const lastQuery = (server: ReturnType<typeof serve>) => server.queries[server.queries.length - 1];
const hashFilter = () => {
  const raw = new URLSearchParams(window.location.hash.slice(1)).get('vendor.filters');
  return raw ? decodeListFilter(raw) : null;
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(showToast).mockReset();
  vi.mocked(navigateTo).mockReset();
  window.history.replaceState(null, '', '/patches#vendor-updates');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({
    currentOrgId: null, allOrgs: true,
    organizations: [{ id: ORG_A, name: 'Alpha Org' }, { id: ORG_B, name: 'Beta Org' }],
  } as never);
});

describe('VendorUpdatesView on the shared device list', () => {
  it('reads the oemUpdate projection of every organization, in the tab’s state order', async () => {
    const server = serve();
    render(<VendorUpdatesView />);
    await table();
    expect(server.queries[0]).toMatchObject({
      scope: {},
      class: 'agent',
      include: [{ name: 'oemUpdate', args: {} }],
      sort: { key: 'oemUpdate.state', dir: 'asc' },
    });
    expect(server.queries[0].filter).toBeUndefined();
  });

  it('ticking a row offers the Devices list bulk actions, never an empty bar (#13852)', async () => {
    serve();
    render(<VendorUpdatesView />);
    await table();
    fireEvent.click(screen.getAllByTestId(`${LIST}-table-select-agent:${uuid(1)}`)[0]!);
    const bar = await screen.findByTestId(`${LIST}-bulk`);
    expect(within(bar).queryAllByTestId(new RegExp(`^${LIST}-bulk-action-`)).length).toBeGreaterThan(0);
  });

  it('pins the list to the organization in the switcher', async () => {
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    const server = serve();
    render(<VendorUpdatesView />);
    await table();
    expect(server.queries[0].scope).toEqual({ orgIds: [ORG_A] });
  });

  it('draws the columns the old table had, each sorting on the server by the projection', async () => {
    const server = serve();
    render(<VendorUpdatesView />);
    const t = await table();
    const headers = within(t).getAllByRole('columnheader').map((h) => h.textContent?.trim()).join('|');
    for (const name of ['Device', 'Organization', 'Site', 'Vendor', 'State', 'Last run', 'Last success']) {
      expect(headers).toContain(name);
    }
    for (const [name, key] of [
      ['Vendor', 'oemUpdate.lane'], ['Last run', 'oemUpdate.lastAttemptAt'], ['Last success', 'oemUpdate.lastSuccessAt'],
    ]) {
      const header = within(await table()).getByRole('columnheader', { name: new RegExp(`^${name}`) });
      fireEvent.click(within(header).getByRole('button'));
      await waitFor(() => expect(lastQuery(server).sort?.key).toBe(key));
    }
    // State is the default sort: one click turns it the other way.
    const state = within(await table()).getByRole('columnheader', { name: /^State/ });
    fireEvent.click(within(state).getByRole('button'));
    await waitFor(() => expect(lastQuery(server).sort?.key).toBe('oemUpdate.state'));
  });

  it('a row shows its vendor, state, runs, and links to the device', async () => {
    serve({ rows: () => [device(1, { lastAttemptAt: null })] });
    render(<VendorUpdatesView />);
    const t = await table();
    const row = within(t).getByText('host-1').closest('tr')!;
    expect(row).toHaveTextContent('Alpha Org');
    expect(row).toHaveTextContent('Main');
    expect(within(row).getByTestId(`vendor-updates-${uuid(1)}-lane`)).toHaveTextContent('Dell');
    const state = within(row).getByTestId(`vendor-updates-${uuid(1)}-state`);
    expect(state).toHaveAttribute('data-state', 'overdue');
    expect(state).toHaveTextContent('Overdue');
    expect(within(row).getByTestId(`vendor-updates-${uuid(1)}-last-run`)).toHaveTextContent('Never');
    expect(within(row).getByTestId(`vendor-updates-${uuid(1)}-last-success`)).toHaveTextContent('Never');
    expect(within(row).getByRole('link', { name: 'host-1' })).toHaveAttribute('href', `/devices/${uuid(1)}`);
    expect(within(row).queryByTestId(`vendor-updates-${uuid(1)}-schedule-note`)).toBeNull();
  });

  it('a schedule Breeze could not hand back says so on the row', async () => {
    serve({ rows: () => [device(1, { scheduleNotHandedBack: true })] });
    render(<VendorUpdatesView />);
    await table();
    expect(screen.getAllByTestId(`vendor-updates-${uuid(1)}-schedule-note`)[0]).toHaveTextContent('could not hand');
  });

  it('a device whose policy is not worked out yet reads as being evaluated, not as not managed', async () => {
    serve({ rows: () => [device(1, { state: 'not_managed', pendingRefresh: true }), device(2, { state: 'not_managed' })] });
    render(<VendorUpdatesView />);
    await table();
    const pending = screen.getAllByTestId(`vendor-updates-${uuid(1)}-state`)[0];
    expect(pending).toHaveAttribute('data-state', 'pending');
    expect(pending).toHaveTextContent('Being evaluated');
    expect(pending).not.toHaveTextContent('Not managed');
    expect(screen.getAllByTestId(`vendor-updates-${uuid(2)}-state`)[0]).toHaveTextContent('Not managed');
  });

  it('shows nothing for a row that is not an agent device', async () => {
    serve({ rows: () => [summary(7, { class: 'network', projections: { oemUpdate: oem() } })] });
    render(<VendorUpdatesView />);
    await table();
    expect(screen.queryByTestId(`vendor-updates-${uuid(7)}-state`)).toBeNull();
  });

  it('View vendor updates, in the row menu, opens the device on its Patches tab', async () => {
    serve();
    render(<VendorUpdatesView />);
    await table();
    fireEvent.click(screen.getAllByTestId(`${LIST}-menu-agent:${uuid(1)}`)[0]);
    const item = await screen.findByTestId(`${LIST}-action-view-vendor-updates-agent:${uuid(1)}`);
    expect(item).toHaveTextContent('View vendor updates');
    fireEvent.click(item);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`/devices/${uuid(1)}#patches`));
  });

  it('keeps the row narrow: no inline action button, and the state and dates never wrap', async () => {
    serve({ rows: () => [device(1, { lastSuccessAt: '2027-02-19T02:00:00.000Z' })] });
    render(<VendorUpdatesView />);
    const t = await table();
    const row = within(t).getByText('host-1').closest('tr')!;
    // The three-word action lives in the row menu (an icon button with an accessible name), as on the Compliance tab.
    expect(within(row).queryByTestId(`${LIST}-inline-view-vendor-updates-agent:${uuid(1)}`)).toBeNull();
    expect(within(row).getByTestId(`${LIST}-menu-agent:${uuid(1)}`)).toHaveAccessibleName(/host-1/);
    for (const cell of ['state', 'last-run', 'last-success']) {
      expect(within(row).getByTestId(`vendor-updates-${uuid(1)}-${cell}`)).toHaveClass('whitespace-nowrap');
    }
  });

  it('says so when nothing matches', async () => {
    serve({ rows: () => [] });
    render(<VendorUpdatesView />);
    expect(await screen.findByText('No devices match this filter.')).toBeInTheDocument();
  });
});

describe('VendorUpdatesView refresh trigger', () => {
  it('asks the fleet route once, for one row, so it computes the pending policies', async () => {
    const server = serve();
    render(<VendorUpdatesView />);
    await table();
    await waitFor(() => expect(fleetCalls(server)).toHaveLength(1));
    const url = new URL(fleetCalls(server)[0].url, 'http://x');
    expect(url.pathname).toBe('/oem-updates/fleet');
    expect(url.searchParams.get('limit')).toBe('1');
    expect(url.searchParams.has('state')).toBe(false);
    expect(url.searchParams.has('lane')).toBe(false);
  });

  it('re-reads the list once the refresh has computed the pending devices it showed', async () => {
    const trigger = deferred();
    let pending = true;
    const server = serve({
      rows: () => [device(1, { state: 'not_managed', pendingRefresh: pending })],
      fleet: () => trigger.promise,
    });
    render(<VendorUpdatesView />);
    await table();
    expect(screen.getAllByTestId(`vendor-updates-${uuid(1)}-state`)[0]).toHaveTextContent('Being evaluated');
    expect(server.queries).toHaveLength(1);

    pending = false;
    await act(async () => trigger.release(json(fleetBody())));
    await waitFor(() => expect(server.queries).toHaveLength(2));
    await waitFor(() => expect(screen.getAllByTestId(`vendor-updates-${uuid(1)}-state`)[0]).toHaveTextContent('Not managed'));
    // One re-read per refresh, even if the device is still pending.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.queries).toHaveLength(2);
  });

  it('re-reads, once, a page that arrives pending after the refresh had already answered', async () => {
    let pending = true;
    const server = serve({ rows: () => [device(1, { state: 'not_managed', pendingRefresh: pending })] });
    const held = holdListReads();
    render(<VendorUpdatesView />);
    await waitFor(() => expect(fleetCalls(server)).toHaveLength(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    held.open();
    await table();
    await waitFor(() => expect(server.queries).toHaveLength(2));
    // Still pending after the re-read (another refresh is due): no further read.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.queries).toHaveLength(2);
    pending = false;
  });

  it('does not re-read for devices the refresh left to the worker', async () => {
    const server = serve({
      rows: () => [device(1, { state: 'not_managed', pendingRefresh: true })],
      fleet: () => json(fleetBody({ pendingRefresh: 700 })),
    });
    const held = holdListReads();
    render(<VendorUpdatesView />);
    await waitFor(() => expect(fleetCalls(server)).toHaveLength(1));
    expect(await screen.findByTestId('vendor-updates-pending-notice')).toHaveTextContent('700');
    held.open();
    await table();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.queries).toHaveLength(1);
  });

  it('re-reads at most once per refresh while the list keeps showing a pending device', async () => {
    const trigger = deferred();
    const server = serve({
      rows: () => [device(1, { state: 'not_managed', pendingRefresh: true })],
      fleet: () => trigger.promise,
    });
    render(<VendorUpdatesView />);
    await table();
    await act(async () => trigger.release(json(fleetBody())));
    await waitFor(() => expect(server.queries).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.queries).toHaveLength(2);
  });

  it('ignores the answer for the organization the user has left', async () => {
    const first = deferred();
    const second = deferred();
    let calls = 0;
    const server = serve({
      rows: () => [device(1, { state: 'not_managed', pendingRefresh: true })],
      fleet: () => (++calls === 1 ? first.promise : second.promise),
    });
    render(<VendorUpdatesView />);
    await table();
    act(() => useOrgStore.setState({ currentOrgId: ORG_B, allOrgs: false } as never));
    await waitFor(() => expect(fleetCalls(server)).toHaveLength(2));
    const readsBefore = server.queries.length;
    await act(async () => first.release(json(fleetBody({ counts: { ...COUNTS, overdue: 77 } }))));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.queries).toHaveLength(readsBefore);
    expect(screen.queryByRole('button', { name: 'Overdue (77)' })).toBeNull();
    await act(async () => second.release(json(fleetBody({ counts: { ...COUNTS, overdue: 9 } }))));
    expect(await screen.findByRole('button', { name: 'Overdue (9)' })).toBeInTheDocument();
  });

  it('a caller the route needs an organization from is told so, and Refresh still re-reads the list', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const server = serve({ fleet: () => json({ error: 'orgId is required' }, 400) });
    render(<VendorUpdatesView />);
    await table();
    expect(await screen.findByTestId('vendor-updates-pick-org')).toHaveTextContent('Select an organization');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByTestId('vendor-updates-refresh'));
    await waitFor(() => expect(server.queries).toHaveLength(2));
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does not re-read a list that showed no pending device', async () => {
    const trigger = deferred();
    const server = serve({ fleet: () => trigger.promise });
    render(<VendorUpdatesView />);
    await table();
    await act(async () => trigger.release(json(fleetBody())));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.queries).toHaveLength(1);
  });

  it('says how many devices the worker is still evaluating, and Refresh asks again and re-reads', async () => {
    let answer = fleetBody({ pendingRefresh: 700 });
    const server = serve({ fleet: () => json(answer) });
    render(<VendorUpdatesView />);
    await table();
    const notice = await screen.findByTestId('vendor-updates-pending-notice');
    expect(notice).toHaveTextContent('700');
    // No polling: the notice says how to see the rest.
    expect(notice).toHaveTextContent('Press Refresh');

    answer = fleetBody();
    fireEvent.click(screen.getByTestId('vendor-updates-refresh'));
    await waitFor(() => expect(fleetCalls(server)).toHaveLength(2));
    await waitFor(() => expect(server.queries).toHaveLength(2));
    await waitFor(() => expect(screen.queryByTestId('vendor-updates-pending-notice')).toBeNull());
  });

  describe.each([
    ['a 500', () => json({ error: 'x' }, 500)],
    ['a 403', () => json({ error: 'Forbidden' }, 403)],
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ] as const)('a failed refresh (%s)', (_name, failure) => {
    it('says the states could not be refreshed and the counts are unavailable, keeps the rows, drops the counts, and Retry restores them', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      let fail = false;
      const server = serve({ fleet: () => (fail ? failure() : json(fleetBody())) });
      render(<VendorUpdatesView />);
      await table();
      // An earlier refresh in this organization succeeded: its counts are on the chips.
      expect(await screen.findByRole('button', { name: 'Overdue (3)' })).toBeInTheDocument();

      fail = true;
      fireEvent.click(screen.getByTestId('vendor-updates-refresh'));
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Could not refresh vendor update states. The counts are unavailable.');
      expect(alert).not.toHaveTextContent('Could not load vendor updates.');
      // The rows are still there.
      expect(screen.getAllByText('host-1').length).toBeGreaterThan(0);
      // No count beside the alert, not even the earlier one.
      expect(screen.getByRole('button', { name: 'Overdue' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Overdue (3)' })).toBeNull();

      fail = false;
      fireEvent.click(screen.getByTestId('vendor-updates-retry'));
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(await screen.findByRole('button', { name: 'Overdue (3)' })).toBeInTheDocument();
      expect(fleetCalls(server)).toHaveLength(3);
      expect(error).toHaveBeenCalled();
      error.mockRestore();
    });
  });

  it('a first refresh that fails shows the same message and no counts', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    serve({ fleet: () => json({ error: 'x' }, 500) });
    render(<VendorUpdatesView />);
    await table();
    expect(await screen.findByRole('alert')).toHaveTextContent('The counts are unavailable.');
    expect(screen.getByRole('button', { name: 'Overdue' })).toBeInTheDocument();
    error.mockRestore();
  });

  it('asks again for the organization the switcher moves to, and drops the old counts', async () => {
    const second = deferred();
    let calls = 0;
    const server = serve({ fleet: () => (++calls === 1 ? json(fleetBody()) : second.promise) });
    render(<VendorUpdatesView />);
    await table();
    expect(await screen.findByRole('button', { name: 'Overdue (3)' })).toBeInTheDocument();
    act(() => useOrgStore.setState({ currentOrgId: ORG_B, allOrgs: false } as never));
    await waitFor(() => expect(fleetCalls(server)).toHaveLength(2));
    expect(await screen.findByRole('button', { name: 'Overdue' })).toBeInTheDocument();
    await act(async () => second.release(json(fleetBody({ counts: { ...COUNTS, overdue: 9 } }))));
    expect(await screen.findByRole('button', { name: 'Overdue (9)' })).toBeInTheDocument();
  });
});

describe('VendorUpdatesView filters', () => {
  it.each([
    ['up_to_date', 'Up to date (12)'],
    ['overdue', 'Overdue (3)'],
    ['failing', 'Failing (2)'],
    ['not_supported', 'Not supported (4)'],
    ['not_managed', 'Not managed (40)'],
    ['waiting_for_reboot', 'Waiting for restart (5)'],
    ['reboot_overdue', 'Restart overdue (1)'],
  ])('the %s chip carries the fleet count and filters on the projection’s state', async (state, label) => {
    const server = serve();
    render(<VendorUpdatesView />);
    await table();
    fireEvent.click(await screen.findByRole('button', { name: label }));
    const condition = { field: 'oemUpdate.state', operator: 'equals', value: state };
    await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [condition] }));
    expect(hashFilter()).toEqual({ operator: 'AND', conditions: [condition] });
    expect(window.location.search).toBe('');
  });

  it('a link with state and lane lands filtered from the first request, as the list’s own filter', async () => {
    window.history.replaceState(null, '', '/patches#vendor-updates&state=failing&lane=hp');
    const server = serve();
    render(<VendorUpdatesView />);
    await table();
    const filter = {
      operator: 'AND',
      conditions: [
        { field: 'oemUpdate.state', operator: 'equals', value: 'failing' },
        { field: 'oemUpdate.lane', operator: 'equals', value: 'hp' },
      ],
    };
    expect(server.queries[0].filter).toEqual(filter);
    expect(window.location.hash).toMatch(/^#vendor-updates&/);
    expect(window.location.hash).not.toMatch(/(^|&)(state|lane)=/);
    expect(hashFilter()).toEqual(filter);
  });

  it('shows no counts beside a narrowing they do not describe (a search)', async () => {
    window.history.replaceState(null, '', '/patches#vendor-updates&vendor.q=lap');
    serve();
    render(<VendorUpdatesView />);
    await table();
    // The counts are the whole scope's: beside the devices a search matched, they would mislead.
    expect(await screen.findByRole('button', { name: 'Overdue' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Overdue (3)' })).toBeNull();
  });

  it('keeps the counts beside a state chip', async () => {
    serve();
    render(<VendorUpdatesView />);
    await table();
    fireEvent.click(await screen.findByRole('button', { name: 'Failing (2)' }));
    await waitFor(() => expect(hashFilter()).not.toBeNull());
    expect(await screen.findByRole('button', { name: 'Overdue (3)' })).toBeInTheDocument();
  });

  it('a saved sort and page size do not narrow the list: the counts stay, the query is what the URL says', async () => {
    window.localStorage.setItem(
      'breeze.list.u1.patches.vendor-updates',
      JSON.stringify({ columns: [], pageSize: 25, sort: { key: 'oemUpdate.lastSuccessAt', dir: 'desc' } }),
    );
    const server = serve();
    render(<VendorUpdatesView />);
    await table();
    expect(server.queries[0]).toMatchObject({ class: 'agent', pageSize: 25, sort: { key: 'oemUpdate.lastSuccessAt', dir: 'desc' } });
    expect(server.queries[0].filter).toBeUndefined();
    expect(await screen.findByRole('button', { name: 'Overdue (3)' })).toBeInTheDocument();
  });

  it('adopts a link followed while the tab is open', async () => {
    const server = serve();
    render(<VendorUpdatesView />);
    await table();
    act(() => {
      window.history.replaceState(null, '', '/patches#vendor-updates&lane=lenovo');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(lastQuery(server).filter).toEqual({
      operator: 'AND', conditions: [{ field: 'oemUpdate.lane', operator: 'equals', value: 'lenovo' }],
    }));
  });

  it('adopts a followed link before the list reads the URL', async () => {
    // A listener from before the tab, as the list's own is: it runs first unless the tab's is in the capture phase.
    const read: string[] = [];
    const listen = () => read.push(window.location.hash);
    window.addEventListener('hashchange', listen);
    try {
      serve();
      render(<VendorUpdatesView />);
      await table();
      act(() => {
        window.history.replaceState(null, '', '/patches#vendor-updates&state=failing');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      expect(read).toHaveLength(1);
      expect(read[0]).toContain('vendor.filters=');
      expect(read[0]).not.toContain('state=');
    } finally {
      window.removeEventListener('hashchange', listen);
    }
  });

  it('a link value outside the vocabulary holds the list until it is cleared', async () => {
    window.history.replaceState(null, '', '/patches#vendor-updates&state=bogus');
    const server = serve();
    render(<VendorUpdatesView />);
    fireEvent.click(await screen.findByTestId(/-state-clear-filters$/));
    await table();
    expect(server.queries).toHaveLength(1);
    expect(server.queries[0].filter).toBeUndefined();
  });
});

describe('VendorUpdatesView state counts for one vendor', () => {
  const HP = { up_to_date: 6, overdue: 1, failing: 2, not_supported: 0, not_managed: 3, waiting_for_reboot: 0, reboot_overdue: 0 };
  const DELL = { up_to_date: 4, overdue: 2, failing: 0, not_supported: 1, not_managed: 5, waiting_for_reboot: 1, reboot_overdue: 1 };
  const laneOf = (url: string) => new URL(url, 'http://x').searchParams.get('lane');
  /** The route's counts for the lane the call names, or every lane's. */
  const byLane = (url: string) => {
    const lane = laneOf(url);
    return json(fleetBody({ counts: lane === 'hp' ? HP : lane === 'dell' ? DELL : COUNTS }));
  };
  const follow = (hash: string) => act(() => {
    window.history.replaceState(null, '', `/patches${hash}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  const twoLanes = `#vendor-updates&vendor.filters=${encodeListFilter({
    operator: 'AND', conditions: [{ field: 'oemUpdate.lane', operator: 'in', value: ['hp', 'dell'] }],
  } as never)}`;

  it('a list filtered to one vendor shows that vendor’s counts, from its first request', async () => {
    window.history.replaceState(null, '', '/patches#vendor-updates&lane=hp');
    const server = serve({ fleet: byLane });
    render(<VendorUpdatesView />);
    await table();
    expect(await screen.findByRole('button', { name: 'Failing (2)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Overdue (1)' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Overdue (3)' })).toBeNull();
    expect(fleetCalls(server).map((c) => laneOf(c.url))).toEqual(['hp']);
    expect(new URL(fleetCalls(server)[0].url, 'http://x').searchParams.get('limit')).toBe('1');
    // The chip with the vendor: the list the count describes.
    fireEvent.click(screen.getByRole('button', { name: 'Failing (2)' }));
    await waitFor(() => expect(lastQuery(server).filter).toEqual({
      operator: 'AND',
      conditions: [
        { field: 'oemUpdate.lane', operator: 'equals', value: 'hp' },
        { field: 'oemUpdate.state', operator: 'equals', value: 'failing' },
      ],
    }));
    expect(await screen.findByRole('button', { name: 'Failing (2)' })).toBeInTheDocument();
    expect(fleetCalls(server)).toHaveLength(1);
  });

  it('follows the vendor filter as it changes, and goes back to every vendor’s counts when it is removed', async () => {
    const server = serve({ fleet: byLane });
    render(<VendorUpdatesView />);
    await table();
    expect(await screen.findByRole('button', { name: 'Overdue (3)' })).toBeInTheDocument();

    follow('#vendor-updates&lane=dell');
    expect(await screen.findByRole('button', { name: 'Overdue (2)' })).toBeInTheDocument();
    expect(laneOf(fleetCalls(server).at(-1)!.url)).toBe('dell');

    follow('#vendor-updates&state=failing');
    expect(await screen.findByRole('button', { name: 'Overdue (3)' })).toBeInTheDocument();
    expect(laneOf(fleetCalls(server).at(-1)!.url)).toBeNull();
    expect(fleetCalls(server).map((c) => laneOf(c.url))).toEqual([null, 'dell', null]);
  });

  it('two vendors selected show every vendor’s counts', async () => {
    window.history.replaceState(null, '', `/patches${twoLanes}`);
    const server = serve({ fleet: byLane });
    render(<VendorUpdatesView />);
    await table();
    expect(server.queries[0].filter).toEqual({
      operator: 'AND', conditions: [{ field: 'oemUpdate.lane', operator: 'in', value: ['hp', 'dell'] }],
    });
    expect(await screen.findByRole('button', { name: 'Overdue (3)' })).toBeInTheDocument();
    expect(fleetCalls(server).map((c) => laneOf(c.url))).toEqual([null]);
  });

  it('drops a late answer for the vendor the filter has left', async () => {
    const hp = deferred();
    const dell = deferred();
    const server = serve({
      fleet: (url) => (laneOf(url) === 'hp' ? hp.promise : laneOf(url) === 'dell' ? dell.promise : byLane(url)),
    });
    render(<VendorUpdatesView />);
    await table();
    follow('#vendor-updates&lane=hp');
    await waitFor(() => expect(laneOf(fleetCalls(server).at(-1)!.url)).toBe('hp'));
    // While the vendor's answer is out, no count stands for it.
    expect(await screen.findByRole('button', { name: 'Overdue' })).toBeInTheDocument();
    follow('#vendor-updates&lane=dell');
    await waitFor(() => expect(laneOf(fleetCalls(server).at(-1)!.url)).toBe('dell'));

    await act(async () => hp.release(json(fleetBody({ counts: HP }))));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByRole('button', { name: 'Failing (2)' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Overdue' })).toBeInTheDocument();

    await act(async () => dell.release(json(fleetBody({ counts: DELL }))));
    expect(await screen.findByRole('button', { name: 'Overdue (2)' })).toBeInTheDocument();
  });

  it('a failed refresh for one vendor says so and clears that vendor’s counts', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    window.history.replaceState(null, '', '/patches#vendor-updates&lane=hp');
    let fail = false;
    serve({ fleet: (url) => (fail ? json({ error: 'x' }, 500) : byLane(url)) });
    render(<VendorUpdatesView />);
    await table();
    expect(await screen.findByRole('button', { name: 'Overdue (1)' })).toBeInTheDocument();
    fail = true;
    fireEvent.click(screen.getByTestId('vendor-updates-refresh'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh vendor update states. The counts are unavailable.');
    expect(screen.getByRole('button', { name: 'Overdue' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Overdue (1)' })).toBeNull();
    // A vendor change that fails too: still no count, not every vendor's either.
    follow('#vendor-updates&lane=dell');
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getByRole('button', { name: 'Overdue' })).toBeInTheDocument();
    error.mockRestore();
  });

  it('a new vendor whose first page shows devices being evaluated is re-read once its refresh has computed them', async () => {
    const dell = deferred();
    let pending = false;
    const server = serve({
      rows: () => [device(1, { state: 'not_managed', pendingRefresh: pending })],
      fleet: (url) => (laneOf(url) === 'dell' ? dell.promise : byLane(url)),
    });
    render(<VendorUpdatesView />);
    await table();
    expect(await screen.findByRole('button', { name: 'Overdue (3)' })).toBeInTheDocument();
    pending = true;
    follow('#vendor-updates&lane=dell');
    await waitFor(() => expect(laneOf(fleetCalls(server).at(-1)!.url)).toBe('dell'));
    await waitFor(() => expect(screen.getAllByTestId(`vendor-updates-${uuid(1)}-state`)[0]).toHaveTextContent('Being evaluated'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    // The first read, then the new vendor's: nothing re-reads before its refresh answers.
    expect(server.queries).toHaveLength(2);
    const readsBefore = server.queries.length;
    pending = false;
    await act(async () => dell.release(json(fleetBody({ counts: DELL }))));
    await waitFor(() => expect(server.queries).toHaveLength(readsBefore + 1));
    await waitFor(() => expect(screen.getAllByTestId(`vendor-updates-${uuid(1)}-state`)[0]).toHaveTextContent('Not managed'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.queries).toHaveLength(readsBefore + 1);
  });

  it('keeps the worker notice for a vendor’s refresh', async () => {
    window.history.replaceState(null, '', '/patches#vendor-updates&lane=hp');
    serve({ fleet: () => json(fleetBody({ counts: HP, pendingRefresh: 700 })) });
    render(<VendorUpdatesView />);
    await table();
    const notice = await screen.findByTestId('vendor-updates-pending-notice');
    expect(notice).toHaveTextContent('700');
    expect(notice).toHaveTextContent('Press Refresh');
  });
});

describe('VendorUpdatesView follows the organization switcher', () => {
  const orgs = [{ id: ORG_A, name: 'Alpha Org' }, { id: ORG_B, name: 'Beta Org' }];
  const selectOrg = (orgId: string | null) =>
    useOrgStore.setState({ currentOrgId: orgId, allOrgs: orgId === null, error: null, organizationsLoaded: true, organizations: orgs } as never);
  const targetsCalls = (server: ReturnType<typeof serve>) => server.calls.filter((c) => c.url === '/devices/query/targets');

  it('with organization A selected, the list and the "all matching" preflight carry only A', async () => {
    selectOrg(ORG_A);
    const server = serve({ total: 300 });
    render(<VendorUpdatesView />);
    await table();
    for (const q of server.queries) expect(q.scope).toEqual({ orgIds: [ORG_A] });
    fireEvent.click(await screen.findByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    await waitFor(() => expect(targetsCalls(server).length).toBeGreaterThan(0));
    for (const c of targetsCalls(server)) expect((c.body as { query: { scope: unknown } }).query.scope).toEqual({ orgIds: [ORG_A] });
  });

  it('while the switcher has not resolved, nothing is listed, ticked or requested', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, error: null, organizationsLoaded: false, organizations: [] } as never);
    const server = serve();
    render(<VendorUpdatesView />);
    expect(await screen.findByTestId('device-list-scope-loading')).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-table`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-table-select-page`)).toBeNull();
    expect(server.queries).toHaveLength(0);
    expect(targetsCalls(server)).toHaveLength(0);
    expect(fleetCalls(server)).toHaveLength(0);

    act(() => selectOrg(ORG_A));
    await table();
    for (const q of server.queries) expect(q.scope).toEqual({ orgIds: [ORG_A] });
  });

  it('a failed organization load shows the failure state and lists nothing', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, error: 'boom', organizationsLoaded: true, organizations: [] } as never);
    const server = serve();
    render(<VendorUpdatesView />);
    expect(await screen.findByTestId('org-load-failed-state')).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-table`)).toBeNull();
    expect(server.queries).toHaveLength(0);
    expect(fleetCalls(server)).toHaveLength(0);
  });

  it('a partner with no organizations sees the empty state and nothing is read', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, error: null, organizationsLoaded: true, organizations: [] } as never);
    const server = serve();
    render(<VendorUpdatesView />);
    expect(await screen.findByText(/./, { selector: '[data-testid="vendor-updates-empty-scope"]' })).toBeInTheDocument();
    expect(server.queries).toHaveLength(0);
  });

  it('explicit All organizations lists every authorized organization', async () => {
    selectOrg(null);
    const server = serve();
    render(<VendorUpdatesView />);
    await table();
    for (const q of server.queries) expect(q.scope).toEqual({});
  });

  it('switching to organization B clears the selection and lists B', async () => {
    selectOrg(ORG_A);
    const server = serve();
    render(<VendorUpdatesView />);
    fireEvent.click((await screen.findAllByTestId(`${LIST}-table-select-agent:${uuid(1)}`))[0]!);
    await screen.findByTestId(`${LIST}-bulk`);
    act(() => selectOrg(ORG_B));
    await waitFor(() => expect(lastQuery(server).scope).toEqual({ orgIds: [ORG_B] }));
    await table();
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull());
  });
});
