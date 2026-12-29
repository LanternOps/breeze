import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FilterConditionGroup, NetworkAssetListRow } from '@breeze/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { navigateTo } from '@/lib/navigation';
import { useOrgStore } from '@/stores/orgStore';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import MonitoringAssetsDashboard from './MonitoringAssetsDashboard';
import { answerNetworkAssets, asset, BRANCH, FLEET, HQ, ORG } from './networkAssetTestServer';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));

const fetchMock = vi.mocked(fetchWithAuth);
const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

let rows: NetworkAssetListRow[];
/** A path that answers otherwise than the contract says. */
let broken: Record<string, () => Promise<Response>>;
const reads = (path: string) =>
  fetchMock.mock.calls.filter(([url, init]) => !init?.method && String(url).split('?')[0] === path).map(([url]) => new URLSearchParams(String(url).split('?')[1]));
const listReads = () => reads('/network/assets');
const summaryReads = () => reads('/network/assets/summary');
const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method);
const sent = (params: URLSearchParams | undefined) => (params?.has('filter') ? (JSON.parse(params.get('filter')!) as FilterConditionGroup).conditions : null);

const permit = (...grants: string[]) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: grants.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } } as never);
const show = (hash = '#assets', props: Parameters<typeof MonitoringAssetsDashboard>[0] = {}) => {
  window.history.replaceState(null, '', `/monitoring${hash}`);
  return render(<MonitoringAssetsDashboard {...props} />);
};
const table = () => screen.findByTestId('network-assets-table');
const rowIds = () => screen.queryAllByTestId(/^network-assets-table-row-/).map((tr) => tr.getAttribute('data-focus-row'));
const shows = (...ids: string[]) => waitFor(() => expect(rowIds().sort()).toEqual([...ids].sort()));
const MONITORED = ['ok', 'cut', 'tpl', 'agent', 'off'];
const tile = (id: string) => screen.getByTestId(`network-assets-tile-${id}`);
const press = (testId: string) => fireEvent.click(screen.getByTestId(testId));
/** Past the wait of the filter bar and the search box, so that a second read would have been sent. */
const settled = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 400); }));
const hashFilter = () => parseListHash(window.location.hash).filter?.conditions ?? null;

beforeEach(() => {
  window.localStorage.clear();
  permit('*:*');
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: ORG, name: 'Contoso' }] } as never);
  rows = FLEET;
  broken = {};
  vi.mocked(navigateTo).mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, init) => {
    if (init?.method) return res({ success: true });
    const own = broken[String(url).split('?')[0]!];
    if (own) return own();
    const answer = answerNetworkAssets(rows, String(url));
    return answer ? res(answer.body, answer.status) : res({});
  });
});

describe('the list', () => {
  it('starts with the monitored assets of the organization, last seen first, in one read of each kind', async () => {
    rows = [asset('older', { lastSeenAt: '2026-12-01T00:00:00Z' }), asset('newer'), ...FLEET.slice(5)];
    show();
    await waitFor(() => expect(rowIds()).toEqual(['newer', 'older']));
    expect(listReads()).toHaveLength(1);
    expect(Object.fromEntries(listReads()[0]!)).toEqual({ orgId: ORG, monitored: 'true' });
    expect(summaryReads().map((p) => Object.fromEntries(p))).toEqual([{ orgId: ORG }]);
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/monitoring/assets'))).toBe(false);
  });

  it('has the columns of Monitoring, names the site, and takes no ticks: it has nothing to do with them', async () => {
    show();
    const list = within(await table());
    for (const name of ['Name', 'Site', 'Type', 'IP address', 'Monitoring', 'Collection', 'SNMP', 'Network checks']) {
      expect(list.getByRole('columnheader', { name: new RegExp(`^${name}`) })).toBeInTheDocument();
    }
    expect(list.queryByRole('columnheader', { name: /Organization/ })).toBeNull();
    expect(list.getByRole('link', { name: 'Branch' })).toHaveAttribute('href', expect.stringContaining(BRANCH));
    expect(list.queryAllByRole('checkbox')).toHaveLength(0);
  });

  it.each([
    ['site', ['HQ', 'Branch']],
    ['profile', ['Office scan']],
    ['network', ['192.0.2.0/24']],
  ])('offers what the summary names to filter by: %s', async (field, names) => {
    show();
    await waitFor(() => expect(tile('configured')).toHaveTextContent('5'));
    press('network-assets-filter-add');
    press(`network-assets-filter-field-${field}`);
    for (const name of names) expect(await screen.findByRole('checkbox', { name: new RegExp(name) })).toBeInTheDocument();
  });

  it('sends the site it is given to both reads', async () => {
    show('#assets', { siteId: BRANCH });
    await shows('agent');
    expect(listReads()[0]!.get('siteId')).toBe(BRANCH);
    expect(summaryReads()[0]!.get('siteId')).toBe(BRANCH);
    expect(tile('configured')).toHaveTextContent('1');
  });

  // All organizations: MonitoringPage.allOrgs.test.tsx.
  it('asks a person without any organization for one, and reads nothing', () => {
    useOrgStore.setState({ currentOrgId: null, organizations: [] } as never);
    show();
    expect(screen.getByText('Network monitoring assets are scoped to a single organization.')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Monitored or all discovered', () => {
  it('reads what the switch says, from page 1, and keeps the filter', async () => {
    rows = Array.from({ length: 60 }, (_, i) => asset(`r${i}`, { type: 'router', monitoring: i < 55 ? 'active' : 'none' }));
    show(`#assets&page=2&filters=${encodeListFilter({ operator: 'AND', conditions: [{ field: 'type', operator: 'equals', value: 'router' }] })}`);
    await waitFor(() => expect(rowIds()).toHaveLength(5));
    expect(listReads()[0]!.get('page')).toBe('2');
    expect(screen.getByTestId('monitoring-assets-show-monitored')).toHaveAttribute('aria-pressed', 'true');

    press('monitoring-assets-show-all');
    await waitFor(() => expect(rowIds()).toHaveLength(50));
    expect(listReads()).toHaveLength(2);
    expect(listReads()[1]!.has('monitored')).toBe(false);
    expect(listReads()[1]!.has('page')).toBe(false);
    expect(sent(listReads()[1])).toEqual([{ field: 'type', operator: 'equals', value: 'router' }]);
    expect(window.location.hash).toMatch(/^#assets&/);
    expect(window.location.hash).toContain('all=1');
    expect(window.location.hash).not.toContain('page=');
    expect(screen.getByTestId('monitoring-assets-show-all')).toHaveAttribute('aria-pressed', 'true');

    press('monitoring-assets-show-monitored');
    await waitFor(() => expect(listReads().at(-1)!.get('monitored')).toBe('true'));
    expect(window.location.hash).not.toContain('all=');
  });

  it('is read from the address before the first read', async () => {
    show('#assets&all=1');
    await shows(...MONITORED, 'found');
    expect(listReads()).toHaveLength(1);
  });
});

describe('the four tiles', () => {
  it.each([
    ['configured', MONITORED],
    ['active', ['ok', 'cut', 'tpl', 'agent']],
    ['paused', ['off']],
    ['attention', ['cut', 'tpl', 'agent']],
  ])('%s: its number is the list a press opens, also over a type and a search', async (id, expected) => {
    show('#assets&all=1&type=router&q=nothing-like-it');
    await screen.findByTestId('network-assets-state-no-match');
    await waitFor(() => expect(tile(id)).toHaveTextContent(String(expected.length)));
    press(`network-assets-tile-${id}`);
    await shows(...expected);
    expect(tile(id)).toHaveAttribute('aria-pressed', 'true');
    expect(window.location.hash).not.toContain('q=');

    press(`network-assets-tile-${id}`);
    await shows(...MONITORED, 'found');
  });

  it('are Monitored, Active, Paused and Collection needs attention', async () => {
    show();
    await table();
    expect(within(screen.getByTestId('network-assets-tiles')).getAllByRole('button').map((b) => b.textContent?.replace(/\d+/, '')))
      .toEqual(['Monitored', 'Active', 'Paused', 'Collection needs attention']);
  });

  it('do not call a number unknown while it is read, and do when it could not be; the list works', async () => {
    let fail!: (r: Response) => void;
    broken['/network/assets/summary'] = () => new Promise((resolve) => { fail = resolve; });
    show();
    await shows(...MONITORED);
    expect(tile('active')).toHaveTextContent('Loading');
    await act(async () => fail(res({}, 500)));
    expect(tile('active')).not.toHaveTextContent(/Loading|\d/);
    press('network-assets-tile-paused');
    await shows('off');
  });

  it('show no old number after a re-read that failed', async () => {
    show();
    await waitFor(() => expect(tile('active')).toHaveTextContent('4'));
    broken['/network/assets/summary'] = async () => res({}, 500);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(tile('active')).not.toHaveTextContent('4'));
  });

  it('are asked for once by a Refresh after a failure, also when the list answers first', async () => {
    show();
    await waitFor(() => expect(tile('active')).toHaveTextContent('4'));
    broken['/network/assets/summary'] = async () => res({}, 500);
    press('monitoring-assets-refresh');
    await waitFor(() => expect(tile('active')).toHaveTextContent('Unknown'));
    await shows(...MONITORED);
    await settled();
    const before = summaryReads().length;
    broken['/network/assets/summary'] = () => new Promise(() => undefined);
    press('monitoring-assets-refresh');
    await waitFor(() => expect(listReads()).toHaveLength(3));
    await shows(...MONITORED);
    await settled();
    expect(summaryReads()).toHaveLength(before + 1);
  });
});

describe('old addresses', () => {
  it.each([
    ['state=active', [{ field: 'monitoring', operator: 'equals', value: 'active' }], 'active'],
    ['state=paused', [{ field: 'monitoring', operator: 'equals', value: 'paused' }], 'paused'],
    ['state=configured', [{ field: 'monitoring', operator: 'in', value: ['active', 'paused'] }], 'configured'],
    ['state=attention', [{ field: 'collection', operator: 'in', value: ['failing', 'no_agent', 'no_template', 'partial'] }], 'attention'],
    ['state=unconfigured&all=1', [{ field: 'monitoring', operator: 'equals', value: 'none' }], null],
    ['type=router', [{ field: 'type', operator: 'equals', value: 'router' }], null],
  ])('%s: the first read carries it, and the tile that means it is pressed', async (old, conditions, pressed) => {
    show(`#assets&${old}`);
    await table();
    await settled();
    expect(listReads()).toHaveLength(1);
    expect(sent(listReads()[0])).toEqual(conditions);
    expect(hashFilter()).toEqual(conditions);
    expect(window.location.hash).not.toMatch(/[&#](state|type)=/);
    for (const id of ['configured', 'active', 'paused', 'attention']) {
      expect(tile(id)).toHaveAttribute('aria-pressed', String(id === pressed));
    }
  });

  it.each([['asset', 'name', 'asc'], ['-ip', 'ip', 'desc'], ['type', 'type', 'asc'], ['-overall', 'monitoring', 'desc'], ['collection', 'collection', 'asc']])(
    'sort=%s with a search and a type, in one read',
    async (old, key, dir) => {
      rows = [asset('edge-1', { type: 'router' })];
      show(`#assets&type=router&q=edge&sort=${old}`);
      await shows('edge-1');
      await settled();
      expect(listReads()).toHaveLength(1);
      expect(listReads()[0]!.get('sortBy')).toBe(key);
      expect(listReads()[0]!.get('sortDir') ?? 'desc').toBe(dir);
      expect(listReads()[0]!.get('search')).toBe('edge');
      expect(window.location.hash).toContain(`sort=${key}.${dir}`);
    },
  );

  it.each(['state=nonsense', 'type=toaster'])('%s holds the list until Clear', async (old) => {
    show(`#assets&${old}`);
    await screen.findByTestId('network-assets-state-unreadable');
    expect(listReads()).toHaveLength(0);
    press('network-assets-state-clear-filters');
    await shows(...MONITORED);
  });
});

describe('what a row offers', () => {
  const openMenu = async (id: string) => fireEvent.click(within(await table()).getByTestId(`network-row-menu-${id}`));

  it('pauses SNMP, then reads the list and the numbers again', async () => {
    show();
    await openMenu('ok');
    press('network-row-pause-ok');
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]![0]).toBe('/monitoring/assets/ok/snmp');
    expect(JSON.parse(String(writes()[0]![1]!.body))).toEqual({ isActive: false });
    await waitFor(() => expect([listReads().length, summaryReads().length]).toEqual([2, 2]));
  });

  it('opens the settings of the asset', async () => {
    show();
    await openMenu('ok');
    expect(screen.getByTestId('network-row-settings-ok')).toHaveAttribute('href', '/devices/network/ok#overview/settings/monitoring');
  });

  it('a person who may only read gets no change in it', async () => {
    permit('devices:read');
    show();
    await openMenu('ok');
    expect(screen.getByTestId('network-row-settings-ok')).toBeInTheDocument();
    for (const id of ['pause', 'disable', 'approve', 'dismiss']) expect(screen.queryByTestId(`network-row-${id}-ok`)).toBeNull();
  });

  // #14512
  it('a change that ends after the site is gone reads the list of now', async () => {
    let finish!: (r: Response) => void;
    const { rerender } = show('#assets', { siteId: HQ });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) => (init?.method ? new Promise((resolve) => { finish = resolve; }) : answer(url, init)));
    await openMenu('ok');
    press('network-row-pause-ok');
    await waitFor(() => expect(writes()).toHaveLength(1));
    rerender(<MonitoringAssetsDashboard />);
    await shows(...MONITORED);
    const before = listReads().length;
    await act(async () => finish(res({ success: true })));
    await waitFor(() => expect(listReads().length).toBeGreaterThan(before));
    for (const read of listReads().slice(before)) expect(read.has('siteId')).toBe(false);
  });
});

describe('the ?assetId= link', () => {
  it('goes to the settings of the asset', async () => {
    show('#assets', { initialAssetId: 'asset-9' });
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/devices/network/asset-9#overview/settings/monitoring', { replace: true }));
  });
});

describe('nothing to show', () => {
  it('says that nothing is monitored, or that nothing was found', async () => {
    rows = [];
    show();
    expect(await screen.findByText('No monitored network assets')).toBeInTheDocument();
    press('monitoring-assets-show-all');
    expect(await screen.findByText('No network assets yet')).toBeInTheDocument();
  });

  it('at a site, says so and offers the way out', async () => {
    rows = [];
    const onClearSite = vi.fn();
    show('#assets', { siteId: HQ, onClearSite });
    fireEvent.click(within(await screen.findByTestId('monitoring-assets-site-empty')).getByRole('button'));
    expect(onClearSite).toHaveBeenCalled();
  });
});

describe('a read that failed', () => {
  it('a server without the route: an error with Retry, tiles without numbers, and never "none"', async () => {
    broken = { '/network/assets': async () => res({}, 404), '/network/assets/summary': async () => res({}, 404) };
    show();
    await screen.findByTestId('network-assets-state-error');
    await waitFor(() => expect(tile('configured')).not.toHaveTextContent(/Loading|\d/));
    expect(screen.queryByText('No monitored network assets')).toBeNull();
    broken = {};
    press('network-assets-state-retry');
    await shows(...MONITORED);
    // Retry of the list brings the numbers back too.
    await waitFor(() => expect(tile('configured')).toHaveTextContent('5'));
  });

  it('Refresh reads the page shown again, and says so when that fails', async () => {
    rows = Array.from({ length: 60 }, (_, i) => asset(`r${i}`));
    show('#assets&page=2');
    await waitFor(() => expect(rowIds()).toHaveLength(10));
    const refresh = () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    refresh();
    await waitFor(() => expect(listReads()).toHaveLength(2));
    expect(listReads()[1]!.get('page')).toBe('2');
    expect(summaryReads()).toHaveLength(2);
    await waitFor(() => expect(rowIds()).toHaveLength(10));
    broken['/network/assets'] = async () => res({}, 500);
    refresh();
    await screen.findByTestId('network-assets-state-error');
    expect(rowIds()).toEqual([]);
    broken = {};
    refresh();
    await waitFor(() => expect(rowIds()).toHaveLength(10));
  });
});
