import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FilterCondition, FilterConditionGroup, NetworkAssetFacts, NetworkAssetListRow } from '@breeze/shared';
import { useMemo, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { row as printerRow, supply } from '../monitoring/printers/printerTestFixtures';
import { useListFilterHash, type ListFilterHashState } from '../shared/filter/useListFilterHash';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import { showToast } from '../shared/Toast';
import { ApproveSeveralDialog, useApproveSeveral } from './ApproveSeveralDialog';
import { DISCOVERY_LEGACY_SORTS } from './legacyAssetKeys';
import { networkAssetBulkActions } from './networkAssetBulkActions';
import NetworkAssetListView, { type NetworkAssetListViewProps } from './NetworkAssetListView';
import { networkAssetSource, networkAssetSupports } from './networkAssetSource';
import { printerSupports } from './printerFilters';
import { matchesPrinterRow, toPrinterRows } from './printerRows';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

const t = i18n.t.bind(i18n) as typeof i18n.t;
const where = (field: string, operator: string, value: unknown) => ({ field, operator, value }) as FilterCondition;
const and = (...conditions: FilterCondition[]): FilterConditionGroup => ({ operator: 'AND', conditions });
const PENDING = and(where('approval', 'equals', 'pending'));

const facts = (over: Partial<NetworkAssetFacts> = {}): NetworkAssetFacts => ({
  label: null, hostname: null, macAddress: null, nicVendor: null, type: 'switch', approvalStatus: 'pending', linkedDevice: null,
  profile: null, tags: [], webPages: { state: 'unchecked', pages: [] }, firstSeenAt: '2026-12-20T12:00:00Z',
  lastSeenAt: '2026-12-28T09:00:00Z', reachability: null, monitoring: 'active', collection: 'collecting',
  snmp: { version: 'v2c', intervalSeconds: 300, lastPolledAt: null, isActive: true }, checks: { total: 0, active: 0 }, ...over,
});
const ORGS = [{ id: 'org-1', name: 'Contoso' }, { id: 'org-2', name: 'Fabrikam' }];
const asset = (n: number, over: Partial<NetworkAssetListRow> = {}): NetworkAssetListRow => ({
  id: `a${n}`, name: `Asset ${n}`, orgId: ORGS[0]!.id, orgName: ORGS[0]!.name, siteId: 'site-1', siteName: 'HQ', ipAddress: `10.0.0.${n}`,
  manufacturer: null, model: null, facts: facts(), ...over,
});
const ASSETS = Array.from({ length: 30 }, (_, i) => asset(i + 1));

let rows: NetworkAssetListRow[];
const reads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/network/assets'));
const writes = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method !== undefined);
const lastRead = () => new URLSearchParams(reads().at(-1)?.split('?')[1] ?? '');
const answer = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });

let state!: ListFilterHashState;
let approveSeveralOrgs = false;
function Page({ orgId = 'org-1', bulk = true, ...over }: Partial<NetworkAssetListViewProps> & { orgId?: string | null; bulk?: boolean }) {
  const filterState = useListFilterHash({ hashPrefix: over.hashPrefix, supports: over.source?.supports ?? networkAssetSupports });
  state = filterState;
  const [refreshToken, setRefreshToken] = useState(0);
  const [cleared, setCleared] = useState(0);
  const source = useMemo(() => networkAssetSource({ orgId, siteId: null }), [orgId]);
  const { confirm, ...question } = useApproveSeveral();
  const refresh = () => setRefreshToken((n) => n + 1);
  const actions = networkAssetBulkActions({
    t, confirm, orgNameOf: (id) => ORGS.find((o) => o.id === id)!.name,
    onChanged: (outcome) => { refresh(); if (outcome === 'done') setCleared((n) => n + 1); },
  }).map((action) => (action.id === 'approve' && approveSeveralOrgs ? { ...action, sameOrg: false } : action));
  return (
    <>
      <NetworkAssetListView
        page="discovery"
        listId="network-assets.discovery"
        source={source}
        defaultSort={{ key: 'lastSeen', dir: 'desc' }}
        legacySortKeys={DISCOVERY_LEGACY_SORTS}
        filterState={filterState}
        filterBar={<div data-testid="bar" />}
        bulkActions={bulk ? actions : undefined}
        onChanged={refresh}
        refreshToken={refreshToken}
        selectionKey={String(cleared)}
        {...over}
      />
      <ApproveSeveralDialog {...question} />
    </>
  );
}

const scope = (orgId: string | null) => useOrgStore.setState({ currentOrgId: orgId, allOrgs: orgId === null, error: null, organizationsLoaded: true, organizations: ORGS } as never);
const permit = (...grants: string[]) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: grants.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } } as never);
const show = (hash = '', props: Parameters<typeof Page>[0] = {}) => {
  window.history.replaceState(null, '', `/discovery${hash}`);
  scope(props.orgId === undefined ? 'org-1' : props.orgId);
  return render(<Page {...props} />);
};
const table = () => screen.findByTestId('network-assets-table');
/** The headers as they are seen, without what is for a screen reader alone. */
const headers = async () =>
  within(await table()).getAllByRole('columnheader').map((th) => {
    const seen = th.cloneNode(true) as HTMLElement;
    seen.querySelectorAll('.sr-only').forEach((el) => el.remove());
    return seen.textContent;
  }).filter((text) => text !== '');
const rowIds = () => screen.getAllByTestId(/^network-assets-table-row-/).map((tr) => tr.getAttribute('data-focus-row'));
const tick = (id: string) => fireEvent.click(screen.getByTestId(`network-assets-table-select-${id}`));

beforeEach(() => {
  window.localStorage.clear();
  vi.mocked(showToast).mockReset();
  approveSeveralOrgs = false;
  rows = ASSETS;
  permit('*:*');
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method) return answer(200, { success: true, approvedCount: JSON.parse(String(init.body ?? '{}')).assetIds?.length });
    const params = new URLSearchParams(url.split('?')[1]);
    const [page, limit] = [Number(params.get('page') ?? 1), Number(params.get('limit') ?? 50)];
    return answer(200, { data: rows.slice((page - 1) * limit, page * limit), page, limit, total: rows.length });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('the columns of each page', () => {
  it('Discovery with one organization: no Organization column', async () => {
    show();
    expect(await headers()).toEqual(['Name', 'Site', 'Type', 'Approval', 'Reachability', 'Last seen']);
  });

  it('Discovery with all of them: Organization after the name', async () => {
    show('', { orgId: null });
    expect((await headers()).slice(0, 3)).toEqual(['Name', 'Organization', 'Site']);
  });

  it('Monitoring', async () => {
    show('', { page: 'monitoring', listId: 'network-assets.monitoring' });
    expect(await headers()).toEqual(['Name', 'Site', 'Type', 'IP address', 'Monitoring', 'Collection', 'Reachability', 'SNMP', 'Network checks']);
  });

  describe('Printers', () => {
    const printers = toPrinterRows([
      printerRow({ assetId: 'p-ok', name: 'Alpha', supplies: [supply({ percent: 60 })] }),
      printerRow({ assetId: 'p-crit', name: 'Beta', state: 'critical', supplies: [supply({ percent: 4, runsOutInDays: 3 })] }),
      printerRow({ assetId: 'p-paused', name: 'Gamma', state: 'not_reporting', stateReason: 'paused' }),
      printerRow({ assetId: 'p-new', name: 'Delta', state: 'not_monitored', supplies: [] }),
      printerRow({ assetId: 'p-silent', name: 'Epsilon', state: 'not_monitored', stateReason: 'paused', supplies: [] }),
    ]);
    const props = {
      page: 'printers', listId: 'network-assets.printers', bulk: false, defaultSort: { key: 'supplies', dir: 'asc' }, legacySortKeys: {},
      source: { kind: 'static', rows: printers, whole: true, supports: printerSupports, matches: (r: NetworkAssetListRow, q) => matchesPrinterRow(r, q.filter, q.search) },
    } satisfies Parameters<typeof Page>[0];

    it('its columns, what needs attention first, and the whole order for an export', async () => {
      const onSortedRows = vi.fn();
      show('', { ...props, onSortedRows });
      expect(await headers()).toEqual(['Name', 'Site', 'Supplies', 'Lowest supply', 'Runs out', 'Pages in 30 days', 'Last reading']);
      expect(rowIds()).toEqual(['p-crit', 'p-paused', 'p-ok', 'p-new', 'p-silent']);
      expect(onSortedRows.mock.calls.at(-1)![0].map((r: NetworkAssetListRow) => r.id)).toEqual(['p-crit', 'p-paused', 'p-ok', 'p-new', 'p-silent']);
      expect(screen.queryAllByRole('checkbox')).toEqual([]);
    });

    it('the menu knows the polling from the state of the printer, and no approval', async () => {
      show('', props);
      await table();
      const items = async (id: string) => {
        fireEvent.click(within(screen.getByTestId(`network-assets-table-row-${id}`)).getByTestId(`network-row-menu-${id}`));
        const ids = screen.getAllByRole('menuitem').map((i) => i.getAttribute('data-testid')!.replace('network-row-', '').replace(`-${id}`, ''));
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
        await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
        return ids;
      };
      expect(await items('p-ok')).toEqual(['open', 'web-ui', 'settings', 'pause']);
      expect(await items('p-paused')).toEqual(['open', 'web-ui', 'settings', 'resume']);
      expect(await items('p-new')).toEqual(['open', 'web-ui', 'settings']);
      // Paused before it ever reported.
      expect(await items('p-silent')).toEqual(['open', 'web-ui', 'settings', 'resume']);
    });

    it('the menu offers a web page only where the scan leaves one possible', async () => {
      const page = { port: 443, scheme: 'https' as const, confirmed: true };
      const printers = [
        printerRow({ assetId: 'p-page', name: 'A', webPages: { state: 'found', pages: [page] } }),
        printerRow({ assetId: 'p-none', name: 'B', webPages: { state: 'none', pages: [] } }),
        printerRow({ assetId: 'p-unchecked', name: 'C', webPages: { state: 'unchecked', pages: [] } }),
        // The answer of an older API has no such field.
        printerRow({ assetId: 'p-old', name: 'D', webPages: undefined }),
      ];
      show('', { ...props, source: { ...props.source, rows: toPrinterRows(printers) } as never });
      await table();
      const offered = async (id: string) => {
        fireEvent.click(within(screen.getByTestId(`network-assets-table-row-${id}`)).getByTestId(`network-row-menu-${id}`));
        const there = screen.queryByTestId(`network-row-web-ui-${id}`) !== null;
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
        await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
        return there;
      };
      expect(await offered('p-page')).toBe(true);
      expect(await offered('p-none')).toBe(false);
      expect(await offered('p-unchecked')).toBe(true);
      expect(await offered('p-old')).toBe(true);
    });

    it('says in the cells that the supply history could not be read', async () => {
      show('', { ...props, supplyHistoryMissing: true });
      expect(await table()).toHaveTextContent('The supply history is too long to read');
    });
  });
});

describe('the order', () => {
  it('starts with the page\'s own', async () => {
    show();
    await table();
    expect(reads()).toEqual(['/network/assets?orgId=org-1']);
    expect(parseListHash(window.location.hash).sort).toEqual({ key: 'lastSeen', dir: 'desc' });
  });

  it('reads an old sort in the first request', async () => {
    show('#sort=-host');
    await table();
    expect(reads()).toHaveLength(1);
    expect(Object.fromEntries(lastRead())).toMatchObject({ sortBy: 'name' });
    expect(parseListHash(window.location.hash).sort).toEqual({ key: 'name', dir: 'desc' });
  });

  it.each([
    ['one that no column has', '#sort=bogus.asc'],
    ['one of Printers', '#sort=supplies.asc'],
    ['the organization, with one of them', '#sort=organization.asc'],
  ])('%s falls back to it, with no request of its own', async (_name, hash) => {
    show(hash);
    await table();
    expect(reads()).toEqual(['/network/assets?orgId=org-1']);
    expect(parseListHash(window.location.hash).sort).toEqual({ key: 'lastSeen', dir: 'desc' });
  });

  it('by organization with all of them', async () => {
    show('#sort=organization.asc', { orgId: null });
    await table();
    expect(Object.fromEntries(lastRead())).toEqual({ sortBy: 'organization', sortDir: 'asc' });
  });
});

describe('the address', () => {
  it('keeps the tab and the site after a change of page, sort and filter', async () => {
    show('#assets/site/s-1&assets.size=25', { hashPrefix: 'assets' });
    await table();
    const own = () => parseListHash(window.location.hash, { hashPrefix: 'assets' });
    fireEvent.click(screen.getByTestId('network-assets-pager-page-2'));
    await waitFor(() => expect(rowIds()).toHaveLength(5));
    expect(window.location.hash).toMatch(/^#assets\/site\/s-1&/);
    expect(own().page).toBe(2);
    fireEvent.click(within(await table()).getByRole('button', { name: /Name/ }));
    await waitFor(() => expect(lastRead().get('sortBy')).toBe('name'));
    expect(window.location.hash).toMatch(/^#assets\/site\/s-1&/);
    act(() => state.setFilter(PENDING));
    await waitFor(() => expect(lastRead().get('filter')).not.toBeNull());
    expect(window.location.hash).toMatch(/^#assets\/site\/s-1&/);
    expect(own()).toMatchObject({ page: 1, filter: PENDING });
  });

  it('a filter that cannot be read shows no rows and no checkboxes until Clear', async () => {
    show(`#filters=${encodeListFilter(and(where('printerState', 'equals', 'low')))}`);
    expect(await screen.findByTestId('network-assets-state-unreadable')).toBeInTheDocument();
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    expect(reads()).toEqual([]);
    fireEvent.click(screen.getByTestId('network-assets-state-clear-filters'));
    await table();
    expect(rowIds()).toHaveLength(30);
  });
});

describe('the tiles', () => {
  const tiles = [{ id: 'pending', label: 'Pending', count: 3, filter: PENDING }];

  it('a press replaces type and search; the request is the tile\'s alone, from page 1', async () => {
    show(`#filters=${encodeListFilter(and(where('type', 'equals', 'switch')))}&q=core&page=2&size=25`, { tiles });
    await waitFor(() => expect(lastRead().get('page')).toBe('2'));
    const before = reads().length;
    fireEvent.click(await screen.findByTestId('network-assets-tile-pending'));
    await waitFor(() => expect(reads()).toHaveLength(before + 1));
    expect(JSON.parse(lastRead().get('filter')!)).toEqual(PENDING);
    expect(lastRead().has('search') || lastRead().has('page')).toBe(false);
    expect(screen.getByTestId('network-assets-tile-pending')).toHaveAttribute('aria-pressed', 'true');
  });

  it('are not drawn beside a denial', async () => {
    fetchMock.mockResolvedValue(answer(403, { error: 'Forbidden' }));
    show('', { tiles });
    await screen.findByTestId('network-assets-state-forbidden');
    // The list says so after it is drawn.
    await waitFor(() => expect(screen.queryByTestId('network-assets-tile-pending')).toBeNull());
    expect(screen.queryByTestId('bar')).toBeNull();
  });
});

describe('ticked rows', () => {
  it('ticks over two pages go in one approve; then the ticks are gone and the page is read again', async () => {
    show('#size=25');
    await table();
    tick('a1');
    tick('a2');
    fireEvent.click(screen.getByTestId('network-assets-pager-page-2'));
    await screen.findByTestId('network-assets-table-row-a30');
    tick('a30');
    expect(screen.getByTestId('network-assets-bulk-count')).toHaveTextContent('3 selected');
    const before = reads().length;
    fireEvent.click(screen.getByTestId('network-assets-bulk-action-approve'));
    await waitFor(() => expect(screen.queryByTestId('network-assets-bulk')).toBeNull());
    expect(writes().map(([url, init]) => [url, JSON.parse(String((init as RequestInit).body))])).toEqual([
      ['/discovery/assets/bulk-approve?orgId=org-1', { assetIds: ['a1', 'a2', 'a30'] }],
    ]);
    await waitFor(() => expect(reads()).toHaveLength(before + 1));
    expect(lastRead().get('page')).toBe('2');
  });

  it('without a clear answer the ticks stay and the page is read again', async () => {
    show();
    await table();
    tick('a1');
    const before = reads().length;
    const read = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => (init?.method ? Promise.resolve(answer(500, null)) : read(url, init)));
    fireEvent.click(screen.getByTestId('network-assets-bulk-action-approve'));
    await waitFor(() => expect(reads()).toHaveLength(before + 1));
    expect(screen.getByTestId('network-assets-bulk-count')).toHaveTextContent('1 selected');
  });

  it('offers no "all matching": nobody decides on rows they have not seen', async () => {
    show('#size=25');
    await table();
    fireEvent.click(screen.getByTestId('network-assets-table-select-page'));
    expect(screen.getByTestId('network-assets-bulk-count')).toHaveTextContent('25 selected');
    expect(screen.queryByTestId('network-assets-select-all-matching')).toBeNull();
  });

  it('of two organizations: dismiss is off and says why; approve asks with the numbers first', async () => {
    approveSeveralOrgs = true;
    rows = [asset(1), asset(2), asset(3, { orgId: 'org-2', orgName: 'Fabrikam' })];
    show('', { orgId: null });
    await table();
    for (const id of ['a1', 'a2', 'a3']) tick(id);
    expect(screen.getByTestId('network-assets-bulk-action-dismiss')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('network-assets-bulk-disabled-reason')).not.toBeEmptyDOMElement();
    fireEvent.click(screen.getByTestId('network-assets-bulk-action-approve'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Contoso: 2', 'Fabrikam: 1']);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes()).toEqual([]);
    expect(screen.getByTestId('network-assets-bulk-count')).toHaveTextContent('3 selected');
    fireEvent.click(screen.getByTestId('network-assets-bulk-action-approve'));
    fireEvent.click(await screen.findByTestId('network-assets-approve-several-confirm'));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]![0]).toBe('/discovery/assets/bulk-approve');
  });

  it.each([
    ['a person who may only read', ['devices:read'], true],
    ['a page without bulk actions', ['*:*'], false],
  ])('no checkboxes for %s', async (_name, grants, bulk) => {
    permit(...grants);
    show('', { bulk });
    await table();
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    expect(screen.getAllByTestId('network-row-menu-a1').length).toBeGreaterThan(0);
  });
});

describe('a row', () => {
  const inRow = (id: string) => within(screen.getByTestId(`network-assets-table-row-${id}`));
  const menu = (id: string) => {
    fireEvent.click(inRow(id).getByTestId(`network-row-menu-${id}`));
    return screen.getAllByRole('menuitem').map((i) => i.getAttribute('data-testid')!.replace('network-row-', '').replace(`-${id}`, ''));
  };

  it('a change from its menu reads the list again and keeps page and ticks', async () => {
    show('#size=25&page=2');
    await screen.findByTestId('network-assets-table-row-a30');
    tick('a29');
    const before = reads().length;
    menu('a30');
    fireEvent.click(screen.getByTestId('network-row-approve-a30'));
    await waitFor(() => expect(reads()).toHaveLength(before + 1));
    expect(lastRead().get('page')).toBe('2');
    await screen.findByTestId('network-assets-table-row-a30');
    expect(screen.getByTestId('network-assets-table-select-a29')).toBeChecked();
    expect(screen.getByTestId('network-assets-bulk-count')).toHaveTextContent('1 selected');
  });

  it('gives the menu its web pages, polling and approval', async () => {
    const page = { port: 443, scheme: 'https' as const, confirmed: true };
    rows = [
      asset(1, { facts: facts({ approvalStatus: 'approved', snmp: null, webPages: { state: 'none', pages: [] } }) }),
      asset(2, { facts: facts({ snmp: { version: null, intervalSeconds: null, lastPolledAt: null, isActive: false }, webPages: { state: 'found', pages: [page] } }) }),
      asset(3, { facts: facts({ approvalStatus: 'dismissed' }) }),
    ];
    show();
    await table();
    const close = async () => {
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    };
    // Checked, and nothing found: no web page to open.
    expect(menu('a1')).toEqual(['open', 'settings', 'dismiss']);
    await close();
    expect(menu('a2')).toEqual(['open', 'web-ui', 'settings', 'resume', 'approve', 'dismiss']);
    await close();
    // The ports were not checked: the button finds out on a press.
    expect(menu('a3')).toEqual(['open', 'web-ui', 'settings', 'pause', 'approve']);
  });

  it('opens the page\'s quick view with the row', async () => {
    const onViewDetails = vi.fn();
    show('', { onViewDetails });
    await table();
    expect(menu('a2')).toContain('details');
    fireEvent.click(screen.getByTestId('network-row-details-a2'));
    expect(onViewDetails).toHaveBeenCalledWith(ASSETS[1]);
  });

  it('names its organization in the checkbox and the menu, with all of them', async () => {
    show('', { orgId: null });
    await table();
    expect(inRow('a1').getByRole('checkbox', { name: 'Select Asset 1, Contoso' })).toBeInTheDocument();
    expect(inRow('a1').getByRole('button', { name: 'Actions for Asset 1, Contoso' })).toBeInTheDocument();
  });

  it('an action that worked, and a re-read that did not: the list says that it is old, and Retry reads it', async () => {
    const real = fetchMock.getMockImplementation()!;
    show();
    await table();
    let down = true;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      (down && !init?.method && url.startsWith('/network/assets') ? answer(500, {}) : real(url, init)));
    menu('a1');
    fireEvent.click(screen.getByTestId('network-row-approve-a1'));
    const stale = await screen.findByTestId('network-assets-stale');
    expect(writes()).toHaveLength(1);
    expect(stale).toHaveTextContent('What is shown may be out of date.');
    expect(rowIds()).toHaveLength(30);

    down = false;
    rows = ASSETS.slice(1);
    fireEvent.click(within(stale).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(rowIds()).toHaveLength(29));
    expect(screen.queryByTestId('network-assets-stale')).toBeNull();
    expect(writes()).toHaveLength(1);
  });

  it('with one organization does not repeat it', async () => {
    show();
    await table();
    expect(inRow('a1').getByRole('button', { name: 'Actions for Asset 1' })).toBeInTheDocument();
  });
});

describe('at 390 px', () => {
  beforeEach(() => vi.stubGlobal('matchMedia', (query: string) => ({
    matches: 390 <= Number(/max-width: ([\d.]+)px/.exec(query)?.[1] ?? 0), media: query,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
  })));

  it('a card says the organization and the site under the name, and has the row menu', async () => {
    show('', { orgId: null });
    const card = await screen.findByTestId('network-assets-cards-card-a1');
    expect(card).toHaveTextContent('Contoso · HQ');
    expect(within(card).getByRole('link', { name: 'Contoso' })).toHaveAttribute('href', '/organizations/org-1');
    expect(within(card).getByRole('checkbox', { name: 'Select Asset 1, Contoso' })).toBeInTheDocument();
    fireEvent.click(within(card).getByTestId('network-row-menu-a1'));
    expect(screen.getByTestId('network-row-approve-a1')).toBeInTheDocument();
  });
});
