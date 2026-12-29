import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_STANDARD_BULK_ACTION_IDS, type DeviceFactsAnswer, type DeviceListOneDriveProjection, type DeviceListQuery, type DeviceSummary, type FilterCondition } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { formatRelativeTime } from '@/lib/utils';
import { forgetDeviceFacts } from '../devices/facts/useDeviceFacts';
import { decodeListFilter, encodeListFilter } from '../shared/list/listFilterCodec';
import { listPreferencesStorageKey } from '../shared/list/useListPreferences';

// The OneDrive page on the shared device list (#13868, W6b item 4).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import { OneDriveFleetPage } from './OneDriveFleetPage';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'onedrive-list';
const ORG_A = 'org-a';
const REPORTED_AT = '2026-12-10T08:00:00.000Z';
const STATS = { total: 5, signedIn: 4, kfmProtected: 2, withDrift: 1 };
const TILES_URL = '/devices/query/counts';

const REPORTED_PRESET = { field: 'onedrive.reported', operator: 'equals', value: true };

function onedrive(over: Partial<DeviceListOneDriveProjection> = {}): DeviceListOneDriveProjection {
  return {
    reported: true,
    signedIn: true,
    filesOnDemandOn: true,
    oneDriveVersion: '24.126.0625.0002',
    kfmFolders: 3,
    kfmRedirected: 3,
    kfmProtected: true,
    mountedCount: 2,
    entitledCount: 2,
    driftCount: 0,
    lastReportedAt: REPORTED_AT,
    ...over,
  };
}

const device = (n: number, p: Partial<DeviceListOneDriveProjection>, over: Partial<DeviceSummary> = {}) =>
  summary(n, { orgId: ORG_A, orgName: 'Alpha Org', projections: { onedrive: onedrive(p) }, ...over });

const ROWS = () => [
  // Fully protected, signed in, no drift.
  device(1, {}),
  // A KFM gap, Files On-Demand off, one drift entry.
  device(2, { filesOnDemandOn: false, kfmFolders: 2, kfmRedirected: 1, kfmProtected: false, mountedCount: 1, driftCount: 1 }),
  // Not signed in, no folders reported.
  device(3, { signedIn: false, filesOnDemandOn: false, kfmFolders: 0, kfmRedirected: 0, kfmProtected: false, mountedCount: 0, entitledCount: 0 }),
  // Every count the server stored as unknown, and the booleans blank.
  device(4, {
    signedIn: null, filesOnDemandOn: null, kfmFolders: null, kfmRedirected: null, kfmProtected: null,
    mountedCount: null, entitledCount: null, driftCount: null, lastReportedAt: null,
  }),
];

type Answer = (url: string, body: unknown) => Response | undefined | Promise<Response | undefined>;

function serve(opts: { rows?: DeviceSummary[]; list?: Response; other?: Answer } = {}) {
  const rows = opts.rows ?? ROWS();
  return serveDeviceList(fetchMock, () => opts.list ?? { rows, total: rows.length }, async (url, body) => {
    const own = await opts.other?.(url, body);
    if (own) return own;
    if (url === TILES_URL) return json({ counts: STATS, evaluatedAt: REPORTED_AT });
    return json({ data: [] });
  });
}

const table = () => screen.findByTestId(`${LIST}-table`);
const lastQuery = (server: ReturnType<typeof serve>): DeviceListQuery => server.queries[server.queries.length - 1]!;
const tileButton = (tile: string) => screen.getByTestId(`onedrive-stat-${tile}`).closest('button')!;
const rowOf = (t: HTMLElement, n: number) => within(within(t).getByText(`host-${n}`).closest('tr')!);

beforeEach(() => {
  fetchMock.mockReset();
  forgetDeviceFacts();
  window.history.replaceState(null, '', '/onedrive');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: ORG_A, name: 'Alpha Org' }] } as never);
});

describe('OneDriveFleetPage on the shared device list', () => {
  it('reads the onedrive projection, locked to devices that reported a state', async () => {
    const server = serve();
    render(<OneDriveFleetPage />);
    await table();
    expect(server.queries[0]).toMatchObject({
      scope: {},
      class: 'agent',
      include: [{ name: 'onedrive', args: {} }],
      filter: { operator: 'AND', conditions: [REPORTED_PRESET] },
    });
    expect(screen.getByTestId(`${LIST}-preset`)).toBeInTheDocument();
    // This server does not say that the Devices page takes the filter: no link carries it there.
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
  });

  it("draws every column the old table had; the device opens the device's OneDrive tab", async () => {
    serve();
    render(<OneDriveFleetPage />);
    const t = await table();
    const headers = within(t).getAllByRole('columnheader').map((h) => h.textContent?.trim() ?? '');
    for (const name of ['Device', 'OneDrive sign-in', 'Files On-Demand', 'Folder backup', 'Mounted libraries', 'Entitled libraries', 'Library drift', 'OneDrive last report']) {
      expect(headers.some((h) => h.startsWith(name)), name).toBe(true);
    }
    expect(within(t).getByText('host-1').closest('a')).toHaveAttribute('href', `/devices/${uuid(1)}#onedrive`);

    const one = rowOf(t, 1);
    expect(one.getByTestId(`onedrive-signed-in-${uuid(1)}`)).toHaveTextContent('Signed in');
    expect(one.getByTestId(`onedrive-fod-${uuid(1)}`)).toHaveTextContent('On');
    expect(one.getByTestId(`onedrive-kfm-${uuid(1)}`)).toHaveTextContent('3/3 redirected');
    expect(one.getByTestId(`onedrive-mounted-${uuid(1)}`)).toHaveTextContent(/^2$/);
    expect(one.getByTestId(`onedrive-entitled-${uuid(1)}`)).toHaveTextContent(/^2$/);
    expect(one.getByTestId(`onedrive-drift-${uuid(1)}`)).toHaveTextContent(/^0$/);
    expect(one.getByTestId(`onedrive-reported-${uuid(1)}`)).toHaveTextContent(formatRelativeTime(new Date(REPORTED_AT)));

    const two = rowOf(t, 2);
    expect(two.getByTestId(`onedrive-fod-${uuid(2)}`)).toHaveTextContent('Off');
    expect(two.getByTestId(`onedrive-kfm-${uuid(2)}`)).toHaveTextContent('1/2 redirected');
    const drift = two.getByTestId(`onedrive-drift-${uuid(2)}`);
    expect(drift).toHaveTextContent(/^1$/);
    expect(drift.className).toMatch(/text-warning-ink/);

    const three = rowOf(t, 3);
    expect(three.getByTestId(`onedrive-signed-in-${uuid(3)}`)).toHaveTextContent('Not signed in');
    // No folders reported is not the same as an unknown count: it says so.
    expect(three.getByTestId(`onedrive-kfm-${uuid(3)}`)).toHaveTextContent('No folders');
    expect(three.getByTestId(`onedrive-mounted-${uuid(3)}`)).toHaveTextContent(/^0$/);
  });

  it('a count stored as unknown, and a blank boolean, read as "Unknown", never 0 or "No"', async () => {
    serve();
    render(<OneDriveFleetPage />);
    const four = rowOf(await table(), 4);
    for (const cell of ['signed-in', 'fod', 'kfm', 'mounted', 'entitled', 'drift', 'reported']) {
      expect(four.getByTestId(`onedrive-${cell}-${uuid(4)}`), cell).toHaveTextContent(/^Unknown$/);
    }
  });

  it.each([
    ['OneDrive sign-in', 'onedrive.signedIn'],
    ['Files On-Demand', 'onedrive.filesOnDemandOn'],
    ['Folder backup', 'onedrive.kfmShare'],
    ['Mounted libraries', 'onedrive.mountedCount'],
    ['Entitled libraries', 'onedrive.entitledCount'],
    ['Library drift', 'onedrive.driftCount'],
    ['OneDrive last report', 'onedrive.lastReportedAt'],
  ])('the %s column sorts on the server by %s', async (name, key) => {
    const server = serve();
    render(<OneDriveFleetPage />);
    const header = within(await table()).getByRole('columnheader', { name: new RegExp(`^${name}`) });
    fireEvent.click(within(header).getByRole('button'));
    await waitFor(() => expect(lastQuery(server).sort?.key).toBe(key));
  });

  it('a link that sorts by the number of folders still sorts by it', async () => {
    window.location.hash = '#sort=onedrive.kfmRedirected.desc';
    const server = serve();
    render(<OneDriveFleetPage />);
    await table();
    expect(lastQuery(server).sort).toEqual({ key: 'onedrive.kfmRedirected', dir: 'desc' });
  });

  it.each([
    ['Signed in', { field: 'onedrive.signedIn', operator: 'equals', value: true }],
    ['Not signed in', { field: 'onedrive.signedIn', operator: 'equals', value: false }],
    ['Known Folder Move: protected', { field: 'onedrive.kfmProtected', operator: 'equals', value: true }],
    ['Known Folder Move: not protected', { field: 'onedrive.kfmProtected', operator: 'equals', value: false }],
    ['Has drift', { field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 }],
  ])('the %s quick filter asks the server for the matching devices, the preset kept', async (label, condition) => {
    const server = serve();
    render(<OneDriveFleetPage />);
    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
    await waitFor(() => expect(JSON.stringify(lastQuery(server).filter)).toContain(JSON.stringify(condition)));
    expect(JSON.stringify(lastQuery(server).filter)).toContain(JSON.stringify(REPORTED_PRESET));
  });

  it('reads the four tiles as counts over the list\'s own query; the list filters do not narrow them', async () => {
    const server = serve();
    render(<OneDriveFleetPage />);
    await waitFor(() => expect(screen.getByTestId('onedrive-stat-total')).toHaveTextContent('5'));
    expect(screen.getByTestId('onedrive-stat-signed-in')).toHaveTextContent('4');
    expect(screen.getByTestId('onedrive-stat-signed-in')).toHaveTextContent('of 5 reporting');
    expect(screen.getByTestId('onedrive-stat-kfm')).toHaveTextContent('2');
    // The KFM denominator is every listed device, not the signed-in ones (#2336).
    expect(screen.getByTestId('onedrive-stat-kfm')).toHaveTextContent('of 5 reporting');
    expect(screen.getByTestId('onedrive-stat-drift')).toHaveTextContent('1');

    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: 'Has drift' }));
    await waitFor(() => expect(JSON.stringify(lastQuery(server).filter)).toContain('onedrive.driftCount'));
    expect(screen.getByTestId('onedrive-stat-total')).toHaveTextContent('5');
    expect(server.calls.filter((c) => c.url === TILES_URL)).toHaveLength(1);
    // Never every device's full state.
    expect(server.calls.some((c) => c.url.startsWith('/onedrive/state'))).toBe(false);
  });

  it('the tiles ask for the list\'s query for the scope, and each tile for the list under its quick filter', async () => {
    const server = serve();
    render(<OneDriveFleetPage />);
    await waitFor(() => expect(screen.getByTestId('onedrive-stat-total')).toHaveTextContent('5'));
    const request = server.calls.find((c) => c.url === TILES_URL)!.body as { query: DeviceListQuery; counts: Array<{ key: string; filter?: { conditions: unknown[] } }> };
    // The list's own query: its scope, class, projection and locked preset, no user filter.
    const list = server.queries[0]!;
    expect(request.query).toMatchObject({ scope: list.scope, class: list.class, include: list.include, filter: list.filter });
    expect(request.query.search).toBeUndefined();
    expect(request.counts.map((c) => c.key)).toEqual(['total', 'signedIn', 'kfmProtected', 'withDrift']);
    expect(request.counts[0]!.filter).toBeUndefined();

    // Each tile's condition is exactly what its quick filter adds to the list's query.
    const tileFor: Record<string, string> = { signedIn: 'Signed in', kfmProtected: 'Known Folder Move: protected', withDrift: 'Has drift' };
    await table();
    for (const count of request.counts.slice(1)) {
      fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: tileFor[count.key] }));
      await waitFor(() => expect(lastQuery(server).filter?.conditions).toEqual([REPORTED_PRESET, ...count.filter!.conditions]));
      fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: tileFor[count.key] }));
      await waitFor(() => expect(lastQuery(server).filter?.conditions).toEqual([REPORTED_PRESET]));
    }
  });

  it('switching organization asks for that organization\'s counts', async () => {
    const server = serve();
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    render(<OneDriveFleetPage />);
    await waitFor(() => expect(screen.getByTestId('onedrive-stat-total')).toHaveTextContent('5'));
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    await waitFor(() => expect(server.calls.filter((c) => c.url === TILES_URL)).toHaveLength(2));
    const scopes = server.calls.filter((c) => c.url === TILES_URL).map((c) => (c.body as { query: DeviceListQuery }).query.scope);
    expect(scopes).toEqual([{ orgIds: [ORG_A] }, { orgIds: ['org-b'] }]);
  });

  it('a failed tiles read says so with a retry, shows dashes and no stale counts; the list stays up', async () => {
    let fail = true;
    const server = serve({ other: (url) => (url === TILES_URL && fail ? json({ error: 'x' }, 500) : undefined) });
    render(<OneDriveFleetPage />);
    await table();
    const error = await screen.findByTestId('onedrive-summary-error');
    for (const tile of ['total', 'signed-in', 'kfm', 'drift']) {
      expect(screen.getByTestId(`onedrive-stat-${tile}`), tile).toHaveTextContent('—');
    }
    fail = false;
    fireEvent.click(within(error).getByTestId('onedrive-summary-retry'));
    await waitFor(() => expect(screen.getByTestId('onedrive-stat-total')).toHaveTextContent('5'));
    expect(screen.queryByTestId('onedrive-summary-error')).toBeNull();
    expect(server.calls.filter((c) => c.url === TILES_URL)).toHaveLength(2);
  });

  it("tiles that loaded, then fail for another organization, show dashes and the error, never the last counts", async () => {
    serve({ other: (url) => (url === TILES_URL && useOrgStore.getState().currentOrgId === 'org-b' ? json({ error: 'x' }, 500) : undefined) });
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    render(<OneDriveFleetPage />);
    await waitFor(() => expect(screen.getByTestId('onedrive-stat-total')).toHaveTextContent('5'));
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    expect(await screen.findByTestId('onedrive-summary-error')).toBeInTheDocument();
    for (const tile of ['total', 'signed-in', 'kfm', 'drift']) {
      expect(screen.getByTestId(`onedrive-stat-${tile}`), tile).toHaveTextContent('—');
    }
  });

  it('an answer without every count is a failure, not an empty fleet', async () => {
    serve({ other: (url) => (url === TILES_URL ? json({ counts: { total: 5 }, evaluatedAt: REPORTED_AT }) : undefined) });
    render(<OneDriveFleetPage />);
    expect(await screen.findByTestId('onedrive-summary-error')).toBeInTheDocument();
    expect(screen.getByTestId('onedrive-stat-total')).toHaveTextContent('—');
  });

  it('an empty scope shows how devices start reporting', async () => {
    serve({ rows: [] });
    render(<OneDriveFleetPage />);
    expect(await screen.findByTestId('onedrive-empty')).toHaveTextContent(/OneDrive Helper/);
  });

  it('a list the user may not read is the access-denied state, with no tiles', async () => {
    serve({ list: json({ error: 'Forbidden' }, 403) });
    render(<OneDriveFleetPage />);
    expect(await screen.findByTestId('onedrive-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('onedrive-stat-total')).toBeNull();
  });

  it('a tiles read the user may not make is the access-denied state', async () => {
    serve({ other: (url) => (url === TILES_URL ? json({ error: 'Forbidden' }, 403) : undefined) });
    render(<OneDriveFleetPage />);
    expect(await screen.findByTestId('onedrive-denied')).toBeInTheDocument();
  });

  it('a denial is for one organization: switching to another reads the list again', async () => {
    const server = serveDeviceList(
      fetchMock,
      (q) => (q.scope.orgIds?.[0] === 'org-b' ? { rows: ROWS(), total: 4 } : json({ error: 'Forbidden' }, 403)),
      (url) => (url === TILES_URL ? json({ counts: STATS, evaluatedAt: REPORTED_AT }) : json({ data: [] })),
    );
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    render(<OneDriveFleetPage />);
    expect(await screen.findByTestId('onedrive-denied')).toBeInTheDocument();
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    await table();
    expect(screen.queryByTestId('onedrive-denied')).toBeNull();
    expect(lastQuery(server).scope).toEqual({ orgIds: ['org-b'] });
  });

  it("switching organization clears the last organization's tiles until the new ones load", async () => {
    let answer: (r: Response) => void = () => {};
    serveDeviceList(fetchMock, () => ({ rows: ROWS(), total: 4 }), (url) => {
      if (url !== TILES_URL) return json({ data: [] });
      if (useOrgStore.getState().currentOrgId === 'org-b') return new Promise<Response>((resolve) => { answer = resolve; });
      return json({ counts: STATS, evaluatedAt: REPORTED_AT });
    });
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    render(<OneDriveFleetPage />);
    await waitFor(() => expect(screen.getByTestId('onedrive-stat-total')).toHaveTextContent('5'));
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    await waitFor(() => expect(screen.getByTestId('onedrive-stat-total')).toHaveTextContent('—'));
    await act(async () => answer(json({ counts: { ...STATS, total: 7 }, evaluatedAt: REPORTED_AT })));
    await waitFor(() => expect(screen.getByTestId('onedrive-stat-total')).toHaveTextContent('7'));
  });

  it('adds no action of its own: ticked rows get only the Devices list bulk actions (#13852)', async () => {
    serve();
    render(<OneDriveFleetPage />);
    await table();
    fireEvent.click(await screen.findByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    const bulk = await screen.findByTestId(`${LIST}-bulk`);
    const offered = within(bulk)
      .queryAllByTestId(new RegExp(`^${LIST}-bulk-action-`))
      .map((el) => el.getAttribute('data-testid')!.slice(`${LIST}-bulk-action-`.length));
    expect(offered.length).toBeGreaterThan(0);
    for (const id of offered) expect(DEVICE_STANDARD_BULK_ACTION_IDS as readonly string[], id).toContain(id);
  });

  it('has its own translated heading, also where the list is denied', async () => {
    serve({ list: json({ error: 'Forbidden' }, 403) });
    render(<OneDriveFleetPage />);
    await screen.findByTestId('onedrive-denied');
    expect(screen.getByRole('heading', { level: 1, name: 'OneDrive' })).toBeInTheDocument();
    expect(screen.getByText(/Known Folder Move protection/)).toBeInTheDocument();
  });

  it('with all organizations selected, each row says whose device it is; within one organization it does not', async () => {
    serve();
    const page = render(<OneDriveFleetPage />);
    expect(rowOf(await table(), 1).getByText('Alpha Org')).toBeInTheDocument();
    page.unmount();
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    render(<OneDriveFleetPage />);
    expect(within(await table()).queryByText('Alpha Org')).toBeNull();
  });

  it.each([
    ['signed-in', 'Signed in', { field: 'onedrive.signedIn', operator: 'equals', value: true }],
    ['kfm', 'Known Folder Move: protected', { field: 'onedrive.kfmProtected', operator: 'equals', value: true }],
    ['drift', 'Drift', { field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 }],
  ])('the %s tile lists exactly the devices it counts, and a second click lists all again', async (tile, name, condition) => {
    const server = serve();
    // A search and another filter would leave fewer rows than the tile counts.
    window.history.replaceState(null, '', '/onedrive#q=host&class=network&sort=hostname.desc');
    render(<OneDriveFleetPage />);
    await table();
    const button = tileButton(tile);
    expect(button).toHaveAccessibleName(new RegExp(`^${name}`));
    expect(button).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(button);
    await waitFor(() => expect(lastQuery(server).filter?.conditions).toEqual([REPORTED_PRESET, condition]));
    expect(lastQuery(server).search).toBeUndefined();
    expect(window.location.hash).not.toContain('class=');
    // How the list is sorted stays the user's.
    expect(lastQuery(server).sort).toEqual({ key: 'hostname', dir: 'desc' });
    expect(button).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(button);
    await waitFor(() => expect(lastQuery(server).filter?.conditions).toEqual([REPORTED_PRESET]));
    expect(button).toHaveAttribute('aria-pressed', 'false');
  });

  it('the total tile takes every filter off the list', async () => {
    const server = serve();
    render(<OneDriveFleetPage />);
    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: 'Has drift' }));
    await waitFor(() => expect(lastQuery(server).filter?.conditions).toHaveLength(2));
    // The quick filter chosen in the list is the tile's own set.
    expect(tileButton('drift')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(tileButton('total'));
    await waitFor(() => expect(lastQuery(server).filter?.conditions).toEqual([REPORTED_PRESET]));
  });

  it('the empty page links to the configuration policies it names', async () => {
    serve({ rows: [] });
    render(<OneDriveFleetPage />);
    const empty = await screen.findByTestId('onedrive-empty');
    expect(within(empty).getByRole('link', { name: 'Open configuration policies' })).toHaveAttribute('href', '/configuration-policies');
  });
});

const and = (...conditions: unknown[]) => ({ operator: 'AND' as const, conditions: conditions as FilterCondition[] });
const linkWith = (...conditions: unknown[]) => `#filters=${encodeListFilter(and(...conditions))}`;
const NAMED = (group: boolean): DeviceFactsAnswer => ({
  families: { onedrive: { list: true, group } }, searchAlso: [], limits: { projections: 3, exportProjectionColumns: 24, classAllSort: false },
});
const FACTS_URL = '/devices/query/fields';
const SERVERS: Array<[string, () => Response]> = [
  ['a server without the endpoint', () => json({ error: 'not found' }, 404)],
  ['a server that names the family', () => json(NAMED(false))],
];
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });

describe.each(SERVERS)('the page asks what it asked before the facts were shared (#15690): %s', (_name, answer) => {
  const serveFacts = () => serve({ other: (url) => (url === FACTS_URL ? answer() : undefined) });
  const DRIFT = { field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 };
  const WINDOWS = { field: 'osType', operator: 'equals', value: 'windows' };

  // The request as this page sent it on the release before: every part of it, not a match of some.
  it.each<[string, string, Partial<DeviceListQuery>, unknown[]]>([
    ['no link', '', {}, []],
    ['a search and a sort', '#q=host&sort=hostname.desc', { search: 'host', sort: { key: 'hostname', dir: 'desc' } }, []],
    ['the number of folders as the sort', '#sort=onedrive.kfmRedirected.desc', { sort: { key: 'onedrive.kfmRedirected', dir: 'desc' } }, []],
    ['the share of folders as the sort', '#sort=onedrive.kfmShare.asc', { sort: { key: 'onedrive.kfmShare', dir: 'asc' } }, []],
    ['a filter on a fact and one on the device', linkWith(DRIFT, WINDOWS), {}, [DRIFT, WINDOWS]],
    ['folders not all protected', linkWith({ field: 'onedrive.kfmProtected', operator: 'notEquals', value: true }), {}, [{ field: 'onedrive.kfmProtected', operator: 'notEquals', value: true }]],
    ['the last report', linkWith({ field: 'onedrive.lastReportedAt', operator: 'notWithinLast', value: { amount: 7, unit: 'days' } }), {}, [{ field: 'onedrive.lastReportedAt', operator: 'notWithinLast', value: { amount: 7, unit: 'days' } }]],
  ])('an old link gives the same request: %s', async (_link, hash, part, conditions) => {
    window.history.replaceState(null, '', `/onedrive${hash}`);
    const server = serveFacts();
    render(<OneDriveFleetPage />);
    await table();
    await settle();
    // One read, before and after the server's word on the facts.
    expect(server.queries).toEqual([{
      scope: {}, class: 'agent', page: 1, pageSize: 50, include: [{ name: 'onedrive', args: {} }],
      filter: and(REPORTED_PRESET, ...conditions), ...part,
    }]);
  });

  it('saved columns, their order and the saved sort survive', async () => {
    const key = listPreferencesStorageKey('u1', 'onedrive.fleet');
    const order = ['hostname', 'onedriveLastReported', 'onedriveDrift', 'onedriveKfm', 'onedriveSignedIn'];
    const stored = JSON.stringify({
      v: 1, pageSize: 50, sort: { key: 'onedrive.driftCount', dir: 'desc' },
      columns: [...order.map((id) => ({ id, visible: id !== 'onedriveKfm' })), ...['organization', 'onedriveFilesOnDemand', 'onedriveMounted', 'onedriveEntitled'].map((id) => ({ id, visible: false }))],
    });
    window.localStorage.setItem(key, stored);
    const server = serveFacts();
    render(<OneDriveFleetPage />);
    const headers = within(await table()).getAllByRole('columnheader').map((h) => h.textContent?.trim() ?? '').filter((name) => name !== '');
    expect(headers.filter((name) => /OneDrive|Library|Folder|Files/.test(name))).toEqual([expect.stringMatching(/^OneDrive last report/), expect.stringMatching(/^Library drift/), expect.stringMatching(/^OneDrive sign-in/)]);
    await settle();
    expect(server.queries).toHaveLength(1);
    expect(lastQuery(server).sort).toEqual({ key: 'onedrive.driftCount', dir: 'desc' });
    expect(window.localStorage.getItem(key)).toBe(stored);
  });

  it("each tile's number is the list's total", async () => {
    // Above one page, so the list says its total. The fake server counts alike for a tile and for a list with the same filter.
    const totalOf = (filter: unknown) => ({
      [JSON.stringify(and(REPORTED_PRESET))]: 500,
      [JSON.stringify(and(REPORTED_PRESET, { field: 'onedrive.signedIn', operator: 'equals', value: true }))]: 400,
      [JSON.stringify(and(REPORTED_PRESET, { field: 'onedrive.kfmProtected', operator: 'equals', value: true }))]: 200,
      [JSON.stringify(and(REPORTED_PRESET, DRIFT))]: 100,
    })[JSON.stringify(filter)] ?? 999;
    serveDeviceList(fetchMock, (query) => ({ rows: ROWS().slice(0, 1), total: totalOf(query.filter) }), (url, body) => {
      if (url === FACTS_URL) return answer();
      if (url !== TILES_URL) return json({ data: [] });
      const { query, counts } = body as { query: DeviceListQuery; counts: Array<{ key: string; filter?: { conditions: unknown[] } }> };
      return json({ counts: Object.fromEntries(counts.map((c) => [c.key, totalOf(and(...query.filter!.conditions, ...(c.filter?.conditions ?? [])))])), evaluatedAt: REPORTED_AT });
    });
    render(<OneDriveFleetPage />);
    await table();
    const footer = () => screen.getByTestId(`${LIST}-pager-range`).textContent;
    for (const [tile, total] of [['total', '500'], ['signed-in', '400'], ['kfm', '200'], ['drift', '100']] as const) {
      await waitFor(() => expect(screen.getByTestId(`onedrive-stat-${tile}`)).toHaveTextContent(total));
      fireEvent.click(tileButton(tile));
      await waitFor(() => expect(footer()).toMatch(new RegExp(`of ${total}\\b`)));
    }
  });
});

describe('what the server\'s word on the facts adds to the page (#15690)', () => {
  const open = async (answer: Response, hash = '') => {
    window.history.replaceState(null, '', `/onedrive${hash}`);
    const server = serve({ other: (url) => (url === FACTS_URL ? answer : undefined) });
    render(<OneDriveFleetPage />);
    await table();
    await settle();
    return server;
  };
  const DRIFT = { field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 };
  const saveButton = async () => {
    if (!screen.queryByTestId('device-group-menu')) fireEvent.click(screen.getByTestId('device-group-menu-button'));
    return screen.findByTestId('device-group-menu-save-as-group');
  };

  it('Open in Devices keeps "has reported" and gives the same number', async () => {
    const server = await open(json(NAMED(false)), `${linkWith(DRIFT)}&q=host`);
    const href = screen.getByTestId(`${LIST}-open-in-devices`).getAttribute('href')!;
    expect(href.split('#')[0]).toBe('/devices');
    const hash = new URLSearchParams(href.split('#')[1]);
    expect([hash.get('class'), hash.get('show'), hash.get('q')]).toEqual(['agent', 'onedrive', 'host']);
    // The very filter this list sends: the same devices.
    expect(decodeListFilter(hash.get('filters')!)).toEqual(lastQuery(server).filter);
    expect(lastQuery(server).filter).toEqual(and(REPORTED_PRESET, DRIFT));
  });

  it('without the answer the page still works, with no link to the Devices page', async () => {
    await open(json({ error: 'not found' }, 404));
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
    for (const name of ['OneDrive sign-in', 'Library drift']) expect(within(await table()).getByRole('columnheader', { name: new RegExp(`^${name}`) })).toBeInTheDocument();
    expect(screen.getByTestId('onedrive-stat-total')).toHaveTextContent('5');
  });

  it('a group saved here says that OneDrive has reported, once groups take the facts', async () => {
    await open(json(NAMED(true)), linkWith(DRIFT));
    expect(await saveButton()).toBeEnabled();
    fireEvent.click(await saveButton());
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByTestId('condition-field-button').map((button) => button.textContent)).toEqual(['OneDrive report', 'Library drift']);
  });

  it('until then saving is off and names the page\'s own filter', async () => {
    await open(json(NAMED(false)), linkWith({ field: 'osType', operator: 'equals', value: 'windows' }));
    expect(await saveButton()).toBeDisabled();
    expect(await saveButton()).toHaveAttribute('title', expect.stringContaining('Reporting OneDrive state'));
  });
});
