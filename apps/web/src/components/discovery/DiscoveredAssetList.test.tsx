import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { NetworkAssetListRow } from '@breeze/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { decodeListFilter, encodeListFilter } from '../shared/list/useListHashState';
import { showToast } from '../shared/Toast';
import DiscoveredAssetList from './DiscoveredAssetList';
import { assetPage, assetRow, assetSummary, ORG, OTHER_PROFILE, PROFILE, reply, SITE } from './discoveryAssetFixtures';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

const onViewDetails = vi.fn();
let rows: NetworkAssetListRow[];
let answers: { list?: () => Response; summary?: () => Response; write?: (ids: string[]) => Response | Promise<Response> };
const urls = () => fetchMock.mock.calls.map(([url]) => String(url));
const isSummary = (url: string) => url.startsWith('/network/assets/summary');
const listReads = () => urls().filter((url) => url.startsWith('/network/assets') && !isSummary(url));
const summaryReads = () => urls().filter(isSummary);
const writes = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method !== undefined);
const paramsOf = (url: string | undefined) => new URLSearchParams(url?.split('?')[1] ?? '');
const filterOf = (url: string | undefined) => JSON.parse(paramsOf(url).get('filter') ?? 'null');
const hashFilter = () => {
  const raw = /assets\.filters=([^&]*)/.exec(window.location.hash)?.[1];
  return raw ? decodeListFilter(decodeURIComponent(raw)) : null;
};
const permit = (...grants: string[]) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: grants.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } } as never);

const show = (hash = '#assets', props: Partial<Parameters<typeof DiscoveredAssetList>[0]> = {}) => {
  window.history.replaceState(null, '', `/discovery${hash}`);
  return render(<DiscoveredAssetList onViewDetails={onViewDetails} {...props} />);
};
const table = () => screen.findByTestId('network-assets-table');
const tile = (id: string) => screen.getByTestId(`network-assets-tile-${id}`);
const tick = (id: string) => fireEvent.click(screen.getByTestId(`network-assets-table-select-${id}`));
const and = (...conditions: Array<[string, string, unknown]>) =>
  ({ operator: 'AND', conditions: conditions.map(([field, operator, value]) => ({ field, operator, value })) });

beforeEach(() => {
  window.localStorage.clear();
  vi.clearAllMocks();
  permit('*:*');
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: ORG, name: 'Contoso' }] } as never);
  rows = Array.from({ length: 30 }, (_, i) => assetRow(i + 1));
  answers = {};
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method) {
      const ids = JSON.parse(String(init.body ?? '{}')).assetIds ?? [];
      return answers.write?.(ids) ?? reply({ approvedCount: ids.length, dismissedCount: ids.length });
    }
    if (isSummary(url)) return answers.summary?.() ?? reply({ data: assetSummary() });
    if (url.startsWith('/network/assets')) return answers.list?.() ?? assetPage(url, rows);
    return reply({ data: [] });
  });
});

describe('the list', () => {
  it('reads the assets of the organization and the site, newest first, and the numbers once', async () => {
    show(`#assets/site/${SITE}`, { siteId: SITE });
    await table();
    expect(listReads()).toEqual([`/network/assets?orgId=${ORG}&siteId=${SITE}`]);
    expect(summaryReads()).toEqual([`/network/assets/summary?orgId=${ORG}&siteId=${SITE}`]);
    expect(urls().some((url) => url.startsWith('/discovery/assets'))).toBe(false);
    // The order and the size join the address; the tab and the site stay in front.
    expect(window.location.hash).toMatch(new RegExp(`^#assets/site/${SITE}&.*assets\\.sort=lastSeen\\.desc`));
  });

  it('starts another site at page 1, with nothing ticked', async () => {
    const view = show(`#assets/site/${SITE}&assets.size=25&assets.page=2`, { siteId: SITE });
    await screen.findByTestId('network-assets-table-row-a30');
    tick('a30');
    view.rerender(<DiscoveredAssetList onViewDetails={onViewDetails} />);
    await waitFor(() => expect(listReads()).toHaveLength(2));
    expect(listReads()[1]).toBe(`/network/assets?orgId=${ORG}&limit=25`);
    await screen.findByTestId('network-assets-table-row-a1');
    expect(screen.queryByTestId('network-assets-bulk')).toBeNull();
  });

  it('without a single asset says so and leads to the profiles, on the same site', async () => {
    rows = [];
    show(`#assets/site/${SITE}`, { siteId: SITE });
    expect(await screen.findByText('No network assets yet')).toBeInTheDocument();
    expect(screen.getByTestId('discovery-assets-empty-profiles')).toHaveAttribute('href', `#profiles/site/${SITE}`);
  });

  it('a filter that finds nothing is not "no assets yet"', async () => {
    rows = [];
    show('#assets&assets.q=nothing');
    expect(await screen.findByTestId('network-assets-state-no-match')).toBeInTheDocument();
    expect(screen.queryByText('No network assets yet')).toBeNull();
  });

  it('hands the row to the quick view', async () => {
    show('#assets&assets.size=25&assets.page=2');
    await screen.findByTestId('network-assets-table-row-a30');
    fireEvent.click(within(screen.getByTestId('network-assets-table-row-a30')).getByTestId('network-row-menu-a30'));
    fireEvent.click(screen.getByTestId('network-row-details-a30'));
    expect(onViewDetails).toHaveBeenCalledWith('a30');
  });
});

describe('old links', () => {
  it('status, type, profile, subnet, search and sort are in the first request, and there is one', async () => {
    show(`#assets/site/${SITE}&assets.status=pending&assets.type=printer&assets.profile=${PROFILE}&assets.subnet=10.0.0.0%2F24&assets.q=lobby&assets.sort=-host`, { siteId: SITE });
    await table();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(listReads()).toHaveLength(1);
    const asked = paramsOf(listReads()[0]);
    expect(Object.fromEntries(['orgId', 'siteId', 'search', 'sortBy', 'sortDir'].map((key) => [key, asked.get(key)])))
      .toEqual({ orgId: ORG, siteId: SITE, search: 'lobby', sortBy: 'name', sortDir: null });
    expect(filterOf(listReads()[0])).toEqual(and(['approval', 'equals', 'pending'], ['type', 'equals', 'printer'], ['profile', 'equals', PROFILE], ['network', 'equals', '10.0.0.0/24']));
    // The networks to choose from are those of the profile; that is known before the first read too.
    expect(summaryReads()).toEqual([`/network/assets/summary?orgId=${ORG}&siteId=${SITE}&profileId=${PROFILE}`]);
    expect(window.location.hash).not.toMatch(/assets\.(status|type|profile|subnet)=/);
    expect(window.location.hash.startsWith(`#assets/site/${SITE}&`)).toBe(true);
  });

  it.each(['status', 'type', 'profile', 'subnet'])('an unknown %s reads no list and offers nothing to tick until it is cleared', async (key) => {
    show(`#assets&assets.${key}=toString`);
    const clear = await screen.findByTestId('network-assets-state-clear-filters');
    expect(listReads()).toEqual([]);
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    fireEvent.click(clear);
    await table();
    expect(listReads()).toEqual([`/network/assets?orgId=${ORG}`]);
  });
});

describe('the tiles', () => {
  const tiles = () => within(screen.getByTestId('network-assets-tiles')).getAllByTestId(/^network-assets-tile-/).map((el) => el.dataset.testid!.replace('network-assets-tile-', ''));

  it('are Pending, each pending type, Approved and Dismissed, with their numbers', async () => {
    show();
    await waitFor(() => expect(tile('pending')).toHaveTextContent('7'));
    expect(tiles()).toEqual(['pending', 'pending-printer', 'pending-switch', 'approved', 'dismissed']);
    expect(tile('pending-printer')).toHaveTextContent('Pending: Printer');
    expect(tile('pending-printer')).toHaveTextContent('5');
    expect(tile('approved')).toHaveTextContent('20');
    expect(tile('dismissed')).toHaveTextContent('3');
  });

  it('say that they are being read, not that they failed', async () => {
    let finish!: (r: Response) => void;
    answers.summary = () => new Promise<Response>((resolve) => { finish = resolve; }) as unknown as Response;
    show();
    await table();
    expect(tile('pending')).toHaveTextContent('Loading');
    finish(reply({ data: assetSummary() }));
    await waitFor(() => expect(tile('pending')).toHaveTextContent('7'));
  });

  it.each([
    ['pending', and(['approval', 'equals', 'pending'])],
    ['pending-printer', and(['approval', 'equals', 'pending'], ['type', 'equals', 'printer'])],
    ['approved', and(['approval', 'equals', 'approved'])],
    ['dismissed', and(['approval', 'equals', 'dismissed'])],
  ])('%s replaces filter and search with its own', async (id, expected) => {
    show('#assets&assets.type=nas&assets.q=lobby');
    await waitFor(() => expect(tile('pending')).toHaveTextContent('7'));
    await table();
    fireEvent.click(tile(id));
    await waitFor(() => expect(listReads()).toHaveLength(2));
    expect(filterOf(listReads()[1])).toEqual(expected);
    expect(paramsOf(listReads()[1]).get('search')).toBeNull();
    expect(hashFilter()).toEqual(expected);
    expect(tile(id)).toHaveAttribute('aria-pressed', 'true');
  });

  it('keep their numbers while a profile is chosen, and ask for its networks', async () => {
    show();
    await waitFor(() => expect(tile('pending')).toHaveTextContent('7'));
    answers.summary = () => new Promise<Response>(() => {}) as unknown as Response;
    fireEvent.click(tile('pending'));
    const raw = encodeListFilter(and(['profile', 'equals', PROFILE]) as never)!;
    window.location.hash = `#assets&assets.filters=${encodeURIComponent(raw)}`;
    fireEvent(window, new HashChangeEvent('hashchange'));
    await waitFor(() => expect(summaryReads().at(-1)).toContain(`profileId=${PROFILE}`));
    expect(tile('pending')).toHaveTextContent('7');
  });

  it('when the numbers fail, the list works and the tiles filter without them', async () => {
    answers.summary = () => reply({ error: 'x' }, 500);
    show();
    await table();
    await waitFor(() => expect(within(tile('pending')).getByText('Unknown')).toBeInTheDocument());
    expect(tiles()).toEqual(['pending', 'approved', 'dismissed']);
    fireEvent.click(tile('pending'));
    await waitFor(() => expect(filterOf(listReads().at(-1))).toEqual(and(['approval', 'equals', 'pending'])));
  });

  it('show no old number when it could not be read again after a change', async () => {
    show();
    await waitFor(() => expect(tile('pending')).toHaveTextContent('7'));
    await table();
    answers.summary = () => reply({ error: 'x' }, 500);
    tick('a1');
    fireEvent.click(screen.getByTestId('network-assets-bulk-action-approve'));
    await waitFor(() => expect(within(tile('pending')).getByText('Unknown')).toBeInTheDocument());
    expect(tile('pending')).not.toHaveTextContent('7');
    // What there is to choose from is still known.
    expect(tiles()).toContain('pending-printer');
  });
});

describe('the filter', () => {
  it.each([
    ['a profile with assets', PROFILE, {}, 'HQ sweep'],
    ['a profile without assets, named by the page', OTHER_PROFILE, { profileNames: { [OTHER_PROFILE]: 'Lab sweep' } }, 'Lab sweep'],
    ['a profile that is gone', OTHER_PROFILE, {}, 'Unknown profile'],
    ['a profile whose name could not be read', OTHER_PROFILE, { profileNamesState: 'failed' as const }, 'Profile name not available'],
  ])('names %s', async (_what, id, props, name) => {
    show(`#assets&assets.profile=${id}`, props);
    await table();
    await waitFor(() => expect(screen.getByTestId('network-assets-filter')).toHaveTextContent(name));
  });

  it('is searched by the words of the shared bar, and keeps the site in the address', async () => {
    show(`#assets/site/${SITE}`, { siteId: SITE });
    await table();
    fireEvent.change(screen.getByRole('textbox', { name: 'Search name, host name, IP, MAC, manufacturer or model' }), { target: { value: 'aa:bb' } });
    await waitFor(() => expect(paramsOf(listReads().at(-1)).get('search')).toBe('aa:bb'));
    expect(window.location.hash).toMatch(new RegExp(`^#assets/site/${SITE}&.*assets\\.q=aa%3Abb`));
  });
});

describe('approving and dismissing', () => {
  const untilTicksGo = () => waitFor(() => expect(screen.queryByTestId('network-assets-bulk')).toBeNull());

  it('ticks on two pages, one approve: one request with every id', async () => {
    show('#assets&assets.size=25');
    await screen.findByTestId('network-assets-table-row-a1');
    tick('a1');
    tick('a2');
    fireEvent.click(screen.getByTestId('network-assets-pager-next'));
    await screen.findByTestId('network-assets-table-row-a30');
    tick('a30');
    const [lists, summaries] = [listReads().length, summaryReads().length];
    fireEvent.click(screen.getByTestId('network-assets-bulk-action-approve'));
    await untilTicksGo();
    expect(writes().map(([url, init]) => [url, JSON.parse(String((init as RequestInit).body))])).toEqual([
      [`/discovery/assets/bulk-approve?orgId=${ORG}`, { assetIds: ['a1', 'a2', 'a30'] }],
    ]);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '3 assets approved' }));
    // List and numbers are read again, on the same page.
    await waitFor(() => expect([listReads().length, summaryReads().length]).toEqual([lists + 1, summaries + 1]));
    expect(paramsOf(listReads().at(-1)).get('page')).toBe('2');
  });

  it('dismisses with the organization of the rows', async () => {
    show();
    await table();
    tick('a3');
    fireEvent.click(screen.getByTestId('network-assets-bulk-action-dismiss'));
    await untilTicksGo();
    expect(writes()[0]![0]).toBe(`/discovery/assets/bulk-dismiss?orgId=${ORG}`);
  });

  it.each([
    ['a refusal keeps the ticks and reads nothing', 403, 0],
    ['no clear answer keeps the ticks and reads list and numbers', 504, 1],
  ])('%s', async (_name, status, again) => {
    answers.write = () => reply({ error: 'x' }, status);
    show();
    await table();
    await waitFor(() => expect(tile('pending')).toHaveTextContent('7'));
    tick('a1');
    const [lists, summaries] = [listReads().length, summaryReads().length];
    fireEvent.click(screen.getByTestId('network-assets-bulk-action-approve'));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    await waitFor(() => expect([listReads().length, summaryReads().length]).toEqual([lists + again, summaries + again]));
    expect(screen.getByTestId('network-assets-bulk-count')).toHaveTextContent('1 selected');
  });

  it('a change that ends under another site reads that site', async () => {
    let answer = (_: Response) => {};
    answers.write = () => new Promise<Response>((resolve) => { answer = resolve; });
    const view = show('#assets', { siteId: SITE });
    await table();
    tick('a1');
    fireEvent.click(screen.getByTestId('network-assets-bulk-action-approve'));
    await waitFor(() => expect(writes()).toHaveLength(1));
    view.rerender(<DiscoveredAssetList onViewDetails={onViewDetails} />);
    await waitFor(() => expect([listReads().length, summaryReads().length]).toEqual([2, 2]));
    answer(reply({ approvedCount: 1 }));
    await waitFor(() => expect([listReads().length, summaryReads().length]).toEqual([3, 3]));
    expect([listReads().at(-1), summaryReads().at(-1)].some((url) => url!.includes('siteId'))).toBe(false);
  });

  it('a change from the menu of a row reads list and numbers again and keeps the ticks', async () => {
    show();
    await table();
    await waitFor(() => expect(summaryReads()).toHaveLength(1));
    tick('a1');
    fireEvent.click(within(screen.getByTestId('network-assets-table-row-a2')).getByTestId('network-row-menu-a2'));
    fireEvent.click(screen.getByTestId('network-row-dismiss-a2'));
    await waitFor(() => expect([listReads().length, summaryReads().length]).toEqual([2, 2]));
    expect(screen.getByTestId('network-assets-bulk-count')).toHaveTextContent('1 selected');
  });

  it('more than 200 ticked cannot be sent', async () => {
    rows = Array.from({ length: 201 }, (_, i) => assetRow(i + 1));
    show('#assets&assets.size=200');
    await screen.findByTestId('network-assets-table-row-a200');
    fireEvent.click(screen.getByTestId('network-assets-table-select-page'));
    expect(screen.getByTestId('network-assets-bulk-action-approve')).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('network-assets-pager-next'));
    await screen.findByTestId('network-assets-table-row-a201');
    tick('a201');
    expect(screen.getByTestId('network-assets-bulk-action-approve')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getAllByText('Choose at most 200 assets').length).toBeGreaterThan(0);
  }, 60_000);

  it('a person who may only read gets no checkboxes and no change in the menu', async () => {
    permit('devices:read');
    show();
    await table();
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    fireEvent.click(within(screen.getByTestId('network-assets-table-row-a1')).getByTestId('network-row-menu-a1'));
    expect(screen.getAllByRole('menuitem').map((i) => i.getAttribute('data-testid'))).toEqual(['network-row-open-a1', 'network-row-details-a1', 'network-row-settings-a1']);
  });
});
