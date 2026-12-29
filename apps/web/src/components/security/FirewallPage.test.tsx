import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_FACTS, type DeviceListSecurityStatusProjection, type DeviceSummary, type FilterCondition } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { forgetDeviceFacts } from '../devices/facts/useDeviceFacts';
import { decodeListFilter } from '../shared/list/listFilterCodec';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// The Firewall page on the shared device list (#13868, W6b item 3).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import FirewallPage, { FIREWALL_TILES } from './FirewallPage';
import {
  COUNTS_URL, FACTS_URL, countsAnswer, countsCalls, factsNamed, factsNotFound, filterHash, listRequest, notReportedFixture, securityStatusFixture,
} from './securityTestFixtures';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'firewall-list';
const ORG_A = 'org-a';
// 9 devices: 6 enabled, 1 disabled, 1 that reported no reading (Unknown), 1 not reported → 75% of the 8 that report.
const TILES = { total: 9, enabled: 6, disabled: 1, unknown: 1, notReported: 1 };

const device = (n: number, p: Partial<DeviceListSecurityStatusProjection>, over: Partial<DeviceSummary> = {}) =>
  summary(n, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: securityStatusFixture(p) }, ...over });

const ROWS = () => [
  device(1, { firewallEnabled: true }),
  device(2, { firewallEnabled: false }),
  device(3, { firewallEnabled: null }),
];

type Answer = (url: string, body: unknown) => Response | undefined;

function serve(opts: { rows?: DeviceSummary[]; list?: Response; other?: Answer } = {}) {
  const rows = opts.rows ?? ROWS();
  return serveDeviceList(fetchMock, () => opts.list ?? { rows, total: rows.length }, (url, body) => {
    const own = opts.other?.(url, body);
    if (own) return own;
    return countsAnswer(TILES)(url, body) ?? json({ data: [] });
  });
}

const table = () => screen.findByTestId(`${LIST}-table`);
const lastQuery = (server: ReturnType<typeof serve>) => server.queries[server.queries.length - 1];

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/security/firewall');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: ORG_A, name: 'Alpha Org' }] } as never);
});

describe('FirewallPage on the shared device list', () => {
  it('reads the securityStatus projection, one row per device', async () => {
    const server = serve();
    render(<FirewallPage />);
    await table();
    expect(server.queries[0]).toMatchObject({ scope: {}, class: 'agent', include: [{ name: 'securityStatus', args: {} }] });
    expect(server.queries[0].filter).toBeUndefined();
  });

  it('draws the firewall column, sorting on the server; a report without a reading is Unknown (#14388)', async () => {
    const server = serve();
    render(<FirewallPage />);
    const t = await table();
    const headers = within(t).getAllByRole('columnheader').map((h) => h.textContent?.trim()).join('|');
    expect(headers).toContain('Firewall');
    // The profiles and rule count are not on the list.
    expect(headers).not.toContain('Rules');
    expect(within(t).getByTestId(`firewall-enabled-${uuid(1)}`)).toHaveTextContent(/^On$/);
    expect(within(t).getByTestId(`firewall-enabled-${uuid(2)}`)).toHaveTextContent(/^Off$/);
    expect(within(t).getByTestId(`firewall-enabled-${uuid(3)}`)).toHaveTextContent(/^Unknown$/);

    const header = within(t).getByRole('columnheader', { name: /^Firewall/ });
    fireEvent.click(within(header).getByRole('button'));
    await waitFor(() => expect(lastQuery(server).sort?.key).toBe('securityStatus.firewallEnabled'));
  });

  it.each([
    ['Enabled', { field: 'securityStatus.firewallEnabled', operator: 'equals', value: true }],
    ['Disabled', { field: 'securityStatus.firewallEnabled', operator: 'equals', value: false }],
    // A report without a reading; the server never matches a device with no report (#14388).
    ['Unknown', { field: 'securityStatus.firewallEnabled', operator: 'isNull', value: '' }],
    ['Windows', { field: 'osType', operator: 'equals', value: 'windows' }],
    ['macOS', { field: 'osType', operator: 'equals', value: 'macos' }],
    ['Linux', { field: 'osType', operator: 'equals', value: 'linux' }],
    ['Not reported', { field: 'securityStatus.reported', operator: 'equals', value: false }],
  ])('the %s quick filter asks the server for the matching devices', async (label, condition) => {
    const server = serve();
    render(<FirewallPage />);
    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
    await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [condition] }));
  });

  // The active chip names the reading, not the operator ("Firewall is null") (#14388).
  it('the active Unknown filter chip reads "Firewall is Unknown"', async () => {
    const server = serve();
    render(<FirewallPage />);
    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: 'Unknown' }));
    await waitFor(() => expect(lastQuery(server).filter?.conditions).toHaveLength(1));
    const chip = within(screen.getByTestId('active-filter-chips')).getByTestId('filter-chip-securityStatus.firewallEnabled');
    expect(chip).toHaveTextContent(/^Firewall is Unknown$/);
    // Another reading keeps the field's own summary.
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: 'Disabled' }));
    await waitFor(() => expect(lastQuery(server).filter?.conditions?.[0]).toMatchObject({ operator: 'equals', value: false }));
    expect(within(screen.getByTestId('active-filter-chips')).getByTestId('filter-chip-securityStatus.firewallEnabled'))
      .toHaveTextContent(/^Firewall is No$/);
  });

  // Enabled, Disabled and Unknown are one choice: lighting two would AND to no
  // device (#14388).
  it('Enabled, Disabled and Unknown replace each other', async () => {
    const server = serve();
    render(<FirewallPage />);
    await table();
    const chip = (name: string) => within(screen.getByTestId('quick-add-chips')).getByRole('button', { name });
    const only = (condition: Record<string, unknown>) => ({ operator: 'AND', conditions: [condition] });
    const UNKNOWN = { field: 'securityStatus.firewallEnabled', operator: 'isNull', value: '' };
    fireEvent.click(chip('Enabled'));
    await waitFor(() => expect(lastQuery(server).filter).toEqual(only({ field: 'securityStatus.firewallEnabled', operator: 'equals', value: true })));
    fireEvent.click(chip('Unknown'));
    await waitFor(() => expect(lastQuery(server).filter).toEqual(only(UNKNOWN)));
    expect(chip('Enabled')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(chip('Disabled'));
    await waitFor(() => expect(lastQuery(server).filter).toEqual(only({ field: 'securityStatus.firewallEnabled', operator: 'equals', value: false })));
    expect(chip('Unknown')).toHaveAttribute('aria-pressed', 'false');
    // A chip on another field stays beside it.
    fireEvent.click(chip('Windows'));
    await waitFor(() => expect(lastQuery(server).filter?.conditions).toHaveLength(2));
  });

  it('reads the tiles as counts over the list\'s own query, each the condition of its quick filter (#13852)', async () => {
    const server = serve();
    const { container } = render(<FirewallPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('firewall-stat-total')).toHaveTextContent('9'));
    expect(screen.getByTestId('firewall-stat-enabled')).toHaveTextContent('6');
    expect(screen.getByTestId('firewall-stat-disabled')).toHaveTextContent('1');
    expect(screen.getByTestId('firewall-stat-unknown')).toHaveTextContent('1');
    expect(screen.getByTestId('firewall-stat-not-reported')).toHaveTextContent('1');
    // Coverage is over the devices that report: 6 of 8.
    expect(screen.getByTestId('firewall-stat-coverage')).toHaveTextContent('75%');
    expect(container.querySelector('.bg-sky-500')).not.toBeNull();
    expect(server.calls.filter((c) => c.url.startsWith('/security/'))).toEqual([]);
    const [request, ...more] = countsCalls(server);
    expect(more).toEqual([]);
    expect(request!.query).toMatchObject({ scope: {}, class: 'agent', include: [{ name: 'securityStatus', args: {} }] });
    expect(request!.counts.map((c) => c.key)).toEqual(['total', 'enabled', 'disabled', 'unknown', 'notReported']);
    expect(request!.counts[0]!.filter).toBeUndefined();
    for (const [key, label] of [['enabled', 'Enabled'], ['disabled', 'Disabled'], ['unknown', 'Unknown'], ['notReported', 'Not reported']]) {
      fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
      const chip = request!.counts.find((c) => c.key === key)!.filter;
      await waitFor(() => expect(lastQuery(server).filter).toEqual(chip));
      fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
      await waitFor(() => expect(lastQuery(server).filter).toBeUndefined());
    }
  });

  it('a device with no security report says so, and is not Off (#13852)', async () => {
    serve({ rows: [summary(7, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: notReportedFixture() } })] });
    render(<FirewallPage />);
    const t = await table();
    expect(within(t).getByTestId(`firewall-enabled-${uuid(7)}`)).toHaveTextContent(/^Not reported$/);
  });

  it('failed tiles show dashes and no coverage bar; the list stays up', async () => {
    serve({ other: (url) => (url === COUNTS_URL ? json({ error: 'x' }, 500) : undefined) });
    const { container } = render(<FirewallPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('firewall-summary-error')).toBeInTheDocument());
    expect(screen.getByTestId('firewall-stat-coverage')).toHaveTextContent('—');
    expect(screen.getByTestId('firewall-stat-not-reported')).toHaveTextContent('—');
    expect(container.querySelector('.bg-sky-500')).toBeNull();
  });

  it('a list the user may not read is the access-denied state, with no tiles', async () => {
    serve({ list: json({ error: 'Forbidden' }, 403) });
    render(<FirewallPage />);
    expect(await screen.findByTestId('security-firewall-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('firewall-stat-total')).toBeNull();
  });
  it('a denial is for one organization: switching to another reads the list again', async () => {
    const server = serveDeviceList(fetchMock, (q) => (q.scope.orgIds?.[0] === 'org-b'
      ? { rows: ROWS(), total: 3 }
      : json({ error: 'Forbidden' }, 403)), (url, body) => countsAnswer(TILES)(url, body) ?? json({ data: [] }));
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    render(<FirewallPage />);
    expect(await screen.findByTestId('security-firewall-denied')).toBeInTheDocument();
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    await table();
    expect(screen.queryByTestId('security-firewall-denied')).toBeNull();
    expect(lastQuery(server).scope).toEqual({ orgIds: ['org-b'] });
  });

  it('switching organization clears the last organization\'s tiles until the new ones load', async () => {
    let answer: (r: Response) => void = () => {};
    const server = serveDeviceList(fetchMock, () => ({ rows: ROWS(), total: 3 }), (url, body) => {
      if (url !== COUNTS_URL) return json({ data: [] });
      if (useOrgStore.getState().currentOrgId === 'org-b') return new Promise<Response>((resolve) => { answer = resolve; });
      return countsAnswer(TILES)(url, body);
    });
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    render(<FirewallPage />);
    await waitFor(() => expect(screen.getByTestId('firewall-stat-total')).toHaveTextContent('9'));
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    await waitFor(() => expect(screen.getByTestId('firewall-stat-total')).toHaveTextContent('—'));
    expect(countsCalls(server).at(-1)!.query.scope).toEqual({ orgIds: ['org-b'] });
    await act(async () => answer(countsAnswer({ ...TILES, total: 4 })(COUNTS_URL, countsCalls(server).at(-1))!));
    await waitFor(() => expect(screen.getByTestId('firewall-stat-total')).toHaveTextContent('4'));
  });
});

describe('FirewallPage: links, "Open in Devices" and older servers (#15690)', () => {
  beforeEach(() => forgetDeviceFacts());
  const open = async (hash: string, facts = factsNotFound) => {
    window.history.replaceState(null, '', `/security/firewall${hash}`);
    const server = serve({ other: facts });
    render(<FirewallPage />);
    await table();
    return server;
  };
  const only = (...conditions: FilterCondition[]) => ({ filter: { operator: 'AND', conditions } });
  const LINKS: Array<[string, Record<string, unknown>]> = [
    ['', {}],
    ['#class=agent', {}],
    ...Object.values(FIREWALL_TILES).flatMap((tile): Array<[string, Record<string, unknown>]> => (tile ? [[filterHash(tile), only(tile)]] : [])),
    ...([
      { field: 'securityStatus.firewallEnabled', operator: 'notEquals', value: true },
      { field: 'securityStatus.firewallEnabled', operator: 'isNotNull', value: '' },
      { field: 'osType', operator: 'equals', value: 'macos' },
    ] as FilterCondition[]).map((condition): [string, Record<string, unknown>] => [filterHash(condition), only(condition)]),
    ['#q=host&sort=securityStatus.firewallEnabled.desc', { search: 'host', sort: { key: 'securityStatus.firewallEnabled', dir: 'desc' } }],
  ];

  it.each([['an older server', factsNotFound], ['a server that names the facts', factsNamed]])('an old link gives the same request: %s', async (_name, facts) => {
    for (const [hash, request] of LINKS) {
      const server = await open(hash, facts);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      // One request, and exactly this one: no other devices, order or data.
      expect(server.queries, hash).toEqual([listRequest(request)]);
      cleanup();
      forgetDeviceFacts();
    }
  }, 15_000);

  it('saved columns, order and sort survive', async () => {
    window.localStorage.setItem('breeze.list.u1.security.firewall', JSON.stringify({
      v: 1, pageSize: 100, sort: { key: 'securityStatus.firewallEnabled', dir: 'desc' },
      columns: ['firewallEnabled', 'hostname'].map((id) => ({ id, visible: true })).concat({ id: 'os', visible: false }),
    }));
    const server = await open('');
    expect(server.queries).toEqual([listRequest({ pageSize: 100, sort: { key: 'securityStatus.firewallEnabled', dir: 'desc' } })]);
    const headers = within(await table()).getAllByRole('columnheader').map((h) => h.textContent?.trim()).filter(Boolean);
    expect(headers.slice(0, -1)).toEqual(['Firewall', 'Device']);
  });

  it('Open in Devices carries filters and show=security', async () => {
    const condition: FilterCondition = { field: 'securityStatus.firewallEnabled', operator: 'isNull', value: '' };
    await open(`${filterHash(condition)}&q=web`, factsNamed);
    const link = await screen.findByTestId(`${LIST}-open-in-devices`);
    const [path, hash] = link.getAttribute('href')!.split('#');
    const params = new URLSearchParams(hash);
    expect(path).toBe('/devices');
    expect([params.get('class'), params.get('show'), params.get('q')]).toEqual(['agent', 'security', 'web']);
    expect(decodeListFilter(params.get('filters')!)).toEqual({ operator: 'AND', conditions: [condition] });
  });

  it('without the answer the page still works: its columns, filters and tiles, and no link to a list that does not know them', async () => {
    const server = await open('');
    await waitFor(() => expect(server.calls.some((c) => c.url === FACTS_URL)).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(within(await table()).getAllByTestId(/^firewall-enabled-/)).toHaveLength(3);
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    for (const fact of DEVICE_FACTS.security.fields) expect(screen.getByTestId(`filter-add-field-${fact.key}`)).toBeInTheDocument();
  });

  it('each Firewall tile opens the list it counts', async () => {
    const server = await open('');
    await waitFor(() => expect(screen.getByTestId('firewall-stat-total')).toHaveTextContent('9'));
    const counted = countsCalls(server)[0]!.counts;
    for (const [testId, key] of [
      ['firewall-stat-enabled', 'enabled'], ['firewall-stat-disabled', 'disabled'], ['firewall-stat-unknown', 'unknown'],
      ['firewall-stat-not-reported', 'notReported'], ['firewall-stat-total', 'total'],
    ] as const) {
      fireEvent.click(screen.getByTestId(testId).closest('a')!);
      const filter = counted.find((count) => count.key === key)!.filter;
      await waitFor(() => expect(lastQuery(server)).toEqual(listRequest(filter ? { filter } : {})));
    }
    // A share is no set of devices.
    expect(screen.getByTestId('firewall-stat-coverage').closest('a')).toBeNull();
  });

  it('a tile without its number leads nowhere', async () => {
    serve({ other: (url) => (url === COUNTS_URL ? json({ error: 'x' }, 500) : undefined) });
    render(<FirewallPage />);
    await table();
    await screen.findByTestId('firewall-summary-error');
    for (const key of ['total', 'enabled', 'disabled', 'unknown', 'not-reported']) expect(screen.getByTestId(`firewall-stat-${key}`).closest('a')).toBeNull();
  });
});
