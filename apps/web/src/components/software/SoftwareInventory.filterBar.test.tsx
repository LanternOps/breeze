import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { softwareRemovalTitleKey, type FilterConditionGroup, type SoftwareRemovalTitleSummary } from '@breeze/shared';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';

// Software Inventory on the shared filter bar (F4b, #14891): what the address
// holds, what is asked for, and that nothing acts on rows of another filter.

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./DeviceDrawer', () => ({
  default: (p: { softwareName: string; vendor?: string | null; siteId?: string; onClose(): void }) => (
    <div data-testid="drawer">
      {p.softwareName}|{p.vendor ?? ''}|{p.siteId ?? 'none'}
      <button type="button" onClick={p.onClose}>close-drawer</button>
    </div>
  ),
}));

import { encodeListFilter } from '../shared/list/useListHashState';
import SoftwareInventory from './SoftwareInventory';
import { filterForPolicyStatuses } from './titles/titleFilterQuery';
import { titleRowId, type PolicyStatus } from './titles/types';

const ORG = '11111111-2222-4333-8444-555566667777';
const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const RUN = '00000000-0000-4000-8000-0000000000aa';
const KEYS = 'sort=deviceCount.desc&size=50';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const title = (name: string, policyStatus: PolicyStatus = 'no_policy') => ({
  name, vendor: 'Vendor', deviceCount: 2, versions: [], firstSeen: null, lastSeen: null, policyStatus,
});
const answer = (rows: unknown[], total = rows.length) => json({ data: rows, pagination: { total } });
const ROWS = [title('Zoom', 'allowed'), title('Slack'), title('Teams', 'blocked')];

let list: (url: string, signal?: AbortSignal) => Response | Promise<Response>;
const listUrls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/software-inventory?'));
const lastParams = () => new URLSearchParams(listUrls().at(-1)!.split('?')[1]);
const posts = (path: string) => fetchMock.mock.calls.filter(([u]) => String(u) === path);

const part = (name: string) => screen.getByTestId(`software-titles-filter-bar-${name}`);
const maybe = (name: string) => screen.queryByTestId(`software-titles-filter-bar-${name}`);
const quick = (status: PolicyStatus) => screen.getByTestId(`software-titles-status-filter-${status}`);
const search = () => screen.getByTestId('software-titles-search');
const type = (value: string) => fireEvent.change(search(), { target: { value } });
const idOf = (name: string) => titleRowId({ name, vendor: 'Vendor' });
const row = async (name: string) => within(await screen.findByTestId('software-titles-table')).findByTestId(`software-title-name-${idOf(name)}`);
const tick = async (name: string) => {
  await row(name);
  fireEvent.click(within(screen.getByTestId('software-titles-table')).getByTestId(`software-titles-table-select-${idOf(name)}`));
};
const openMenu = (name: string) =>
  fireEvent.click(within(screen.getByTestId('software-titles-table')).getByTestId(`software-titles-menu-${idOf(name)}`));
const menuItem = (action: string, name: string) => screen.getByTestId(`software-titles-action-${action}-${idOf(name)}`);

const param = (filter: FilterConditionGroup) => `filters=${encodeListFilter(filter)}`;
const statuses = (...values: PolicyStatus[]) => param(filterForPolicyStatuses(values)!);
const open = (hash: string) => {
  window.history.replaceState(null, '', `/software-inventory${hash}`);
  return render(<SoftwareInventory />);
};
const go = (hash: string) =>
  act(() => {
    window.history.pushState(null, '', `/software-inventory${hash}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
const pause = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const never = () => new Promise<Response>(() => {});

beforeEach(() => {
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'write' }, { resource: 'devices', action: 'execute' }] } as never });
  useOrgStore.setState({
    currentOrgId: ORG, allOrgs: false, organizations: [{ id: ORG, name: 'Org One' }] as never, organizationsLoaded: true, error: null,
  });
  list = () => answer(ROWS);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string, init?: { signal?: AbortSignal }) => {
    const url = String(input);
    if (url.startsWith('/software-inventory?')) return list(url, init?.signal);
    if (url.startsWith('/orgs/sites/')) return json({ id: SITE, name: 'North Office', orgId: ORG });
    if (url === '/software-inventory/removals/summary') return json({ data: {}, keepRemovingAllowed: true });
    if (url === '/software-inventory/bulk') return json({ total: 1, succeeded: 1, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, results: [] });
    return json({});
  });
});

describe('every link form opens the same titles as before', () => {
  it.each<[string, string, Record<string, string>, PolicyStatus[]]>([
    ['the plain path', '', {}, []],
    ['#inventory', '#inventory', {}, []],
    ['a search', '#inventory&q=chrome', { search: 'chrome' }, []],
    ['No policy', `#inventory&${statuses('no_policy')}`, {}, ['no_policy']],
    ['Allowed', `#inventory&${statuses('allowed')}`, {}, ['allowed']],
    ['Blocked', `#inventory&${statuses('blocked')}`, {}, ['blocked']],
    ['Audit', `#inventory&${statuses('audit')}`, {}, ['audit']],
    ['several statuses', `#inventory&${statuses('blocked', 'no_policy')}`, {}, ['no_policy', 'blocked']],
    ['several statuses joined with OR', `#inventory&${param({ operator: 'OR', conditions: [{ field: 'policyStatus', operator: 'in', value: ['audit'] }, { field: 'policyStatus', operator: 'in', value: ['blocked'] }] })}`, {}, ['blocked', 'audit']],
    ['a site', `#inventory&site=${SITE}`, { siteId: SITE }, []],
    ['a site with a status and a search', `#inventory&site=${SITE}&${statuses('blocked')}&q=zoom`, { siteId: SITE, search: 'zoom' }, ['blocked']],
    ['sort, page and size', '#inventory&sort=name.asc&page=2&size=25', { sortBy: 'name', sortOrder: 'asc', limit: '25', offset: '25' }, []],
  ])('%s, in the first request', async (_name, hash, wanted, policyStatus) => {
    // Enough titles for a second page: the list goes back from a page past the end.
    list = () => answer(ROWS, 60);
    open(hash);
    await row('Zoom');
    expect(listUrls()).toHaveLength(1);
    const { policyStatus: _none, ...params } = Object.fromEntries(lastParams());
    expect(params).toEqual({ limit: '50', offset: '0', sortBy: 'deviceCount', sortOrder: 'desc', orgId: ORG, ...wanted });
    expect(lastParams().getAll('policyStatus')).toEqual(policyStatus);
  });

  it('an application opens its drawer beside the filter', async () => {
    open(`#inventory&${statuses('blocked')}&app=Edge&vendor=Maker`);
    expect(await screen.findByTestId('drawer')).toHaveTextContent('Edge|Maker|none');
    await row('Zoom');
    expect(lastParams().getAll('policyStatus')).toEqual(['blocked']);
  });

  it('several choices joined with OR are one chip, and one more status can still be chosen', async () => {
    open(`#inventory&${param({ operator: 'OR', conditions: [{ field: 'policyStatus', operator: 'in', value: ['audit'] }, { field: 'policyStatus', operator: 'in', value: ['blocked'] }] })}`);
    await row('Zoom');
    expect(part('chip-policyStatus')).toHaveTextContent('Policy Status is any of Blocked, Audit');
    fireEvent.click(quick('allowed'));
    await waitFor(() => expect(lastParams().getAll('policyStatus')).toEqual(['allowed']));
  });
});

describe('a filter that cannot be read or sent', () => {
  it.each([
    ['another field', param({ operator: 'AND', conditions: [{ field: 'policyStatus', operator: 'in', value: ['blocked'] }, { field: 'vendor', operator: 'contains', value: 'x' }] }), 'The software list cannot be filtered by this'],
    ['an unknown status', param({ operator: 'AND', conditions: [{ field: 'policyStatus', operator: 'in', value: ['bogus'] }] }), 'Policy status takes one or more statuses from the list'],
  ])('%s holds the list, keeps the link and says why', async (_name, filters, reason) => {
    open(`#inventory&${filters}&q=zoom`);
    expect(await screen.findByTestId('software-titles-state-unreadable')).toBeInTheDocument();
    expect(part('reasons')).toHaveTextContent(reason);
    await pause(350);
    expect(listUrls()).toEqual([]);
    expect(window.location.hash).toContain(filters);
    expect(screen.queryByTestId('software-titles-pager')).toBeNull();
  });

  it('a damaged value is shown, survives a search, and Clear loads the list', async () => {
    open('#inventory&filters=%25%25');
    expect(await screen.findByTestId('software-titles-state-unreadable')).toBeInTheDocument();
    expect(part('unreadable')).toBeInTheDocument();
    type('zoom');
    await pause(350);
    expect(listUrls()).toEqual([]);
    expect(window.location.hash).toContain('filters=');
    fireEvent.click(part('clear'));
    await row('Zoom');
    expect(window.location.hash).toBe(`#inventory&${KEYS}`);
    expect(lastParams().has('search')).toBe(false);
  });
});

describe('the bar', () => {
  it('offers policy status, one-click statuses and the search, in one box', async () => {
    open('#inventory');
    await row('Zoom');
    const bar = screen.getByTestId('software-titles-filter-bar');
    expect(within(bar).getByTestId('software-titles-search')).toHaveAttribute('placeholder', 'Search software names');
    expect(within(bar).getByRole('group', { name: 'Quick filters' })).toHaveAttribute('data-testid', 'software-titles-status-filter');
    expect(within(bar).getAllByRole('button', { pressed: false }).map((b) => b.textContent)).toEqual(['No Policy', 'Allowed', 'Blocked', 'Audit']);
    expect(maybe('advanced')).toBeNull();
    fireEvent.click(part('add'));
    expect(within(part('fields')).getAllByRole('button').map((b) => b.textContent)).toEqual(['Policy Status']);
  });

  it('a one-click status is one choice, in the address, and is there after a reload', async () => {
    open('#inventory');
    await row('Zoom');
    fireEvent.click(quick('no_policy'));
    await waitFor(() => expect(lastParams().getAll('policyStatus')).toEqual(['no_policy']));
    fireEvent.click(quick('audit'));
    type('zoom');
    await waitFor(() => expect(lastParams().get('search')).toBe('zoom'));
    expect(lastParams().getAll('policyStatus')).toEqual(['audit']);
    expect(window.location.hash).toContain(statuses('audit'));

    cleanup();
    fetchMock.mockClear();
    render(<SoftwareInventory />);
    await row('Zoom');
    expect(listUrls()).toHaveLength(1);
    expect(lastParams().getAll('policyStatus')).toEqual(['audit']);
    expect(search()).toHaveValue('zoom');
    expect(quick('audit')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(quick('audit'));
    await waitFor(() => expect(lastParams().has('policyStatus')).toBe(false));
  });

  it('the editor sets several statuses, and drawing it changes nothing', async () => {
    open(`#inventory&${statuses('blocked')}`);
    await row('Zoom');
    const before = window.location.hash;
    fireEvent.click(part('chip-policyStatus'));
    const editor = part('chip-policyStatus-editor');
    await pause(350);
    expect(window.location.hash).toBe(before);
    expect(listUrls()).toHaveLength(1);
    fireEvent.click(within(editor).getByText('Audit'));
    fireEvent.click(part('chip-policyStatus-apply'));
    await waitFor(() => expect(lastParams().getAll('policyStatus')).toEqual(['blocked', 'audit']));
    expect(part('chip-policyStatus')).toHaveTextContent('Policy Status is any of Blocked, Audit');
  });

  it('adding the field changes nothing before a status is chosen', async () => {
    open('#inventory');
    await row('Zoom');
    const before = window.location.hash;
    fireEvent.click(part('add'));
    fireEvent.click(within(part('fields')).getByRole('button', { name: 'Policy Status' }));
    await pause(350);
    expect(window.location.hash).toBe(before);
    expect(listUrls()).toHaveLength(1);
  });

  it('Clear keeps the site, the open drawer, the sort and a key it does not know', async () => {
    open(`#inventory&site=${SITE}&app=Edge&vendor=Maker&devices.q=pc&x=1&${statuses('blocked')}&q=zoom&sort=name.asc&size=25`);
    await row('Zoom');
    fireEvent.click(part('clear'));
    expect(window.location.hash).toBe(`#inventory&site=${SITE}&app=Edge&vendor=Maker&devices.q=pc&x=1&sort=name.asc&size=25`);
    await waitFor(() => expect(lastParams().has('search')).toBe(false));
    expect(lastParams().get('siteId')).toBe(SITE);
    expect(lastParams().has('policyStatus')).toBe(false);
    expect(screen.getByTestId('drawer')).toHaveTextContent('Edge|Maker');
  });

  it('nothing found offers Clear, for a search alone too; a list that is empty by itself does not', async () => {
    list = (url) => (url.includes('search=') ? answer([]) : answer(ROWS));
    open('#inventory&q=nothing');
    fireEvent.click(await screen.findByTestId('software-titles-state-clear-filters'));
    await row('Zoom');
    expect(search()).toHaveValue('');
    cleanup();
    list = () => answer([]);
    open('#inventory');
    expect(await screen.findByTestId('software-titles-empty')).toBeInTheDocument();
    expect(maybe('clear')).toBeNull();
  });

  it('a site that is still being read holds the list with its filter', async () => {
    const base = fetchMock.getMockImplementation()!;
    let resolveSite!: (r: Response) => void;
    fetchMock.mockImplementation((url: string, init?: unknown) =>
      String(url).startsWith('/orgs/sites/') ? new Promise<Response>((r) => { resolveSite = r; }) : base(url, init));
    open(`#inventory&site=${SITE}&${statuses('blocked')}`);
    await pause(350);
    expect(listUrls()).toEqual([]);
    await act(async () => resolveSite(json({ id: SITE, name: 'North Office', orgId: ORG })));
    await row('Zoom');
    expect(lastParams().get('siteId')).toBe(SITE);
    expect(lastParams().getAll('policyStatus')).toEqual(['blocked']);
  });
});

describe('a read that fails', () => {
  it('a refused filter hides the rows and keeps the bar, without Retry; the next filter is read', async () => {
    list = (url) => (url.includes('policyStatus=blocked') ? json({ error: 'x' }, 400) : answer(ROWS));
    open(`#inventory&${statuses('blocked')}`);
    const error = await screen.findByTestId('software-titles-state-error');
    expect(within(error).queryByRole('button', { name: /try again|retry/i })).toBeNull();
    fireEvent.click(quick('allowed'));
    await row('Zoom');
    expect(screen.queryByTestId('software-titles-state-error')).toBeNull();
  });

  it('an answer that is not a list shows the error, not "no software"', async () => {
    list = () => json({ data: { rows: [] }, pagination: { total: 0 } });
    open('#inventory');
    expect(await screen.findByTestId('software-titles-state-error')).toBeInTheDocument();
    expect(screen.queryByTestId('software-titles-empty')).toBeNull();
  });

  it('a 403 shows no access', async () => {
    list = () => json({ error: 'x' }, 403);
    open('#inventory');
    expect(await screen.findByTestId('software-titles-state-forbidden')).toBeInTheDocument();
  });

  it('an older answer never replaces a newer one, nor what is known of its titles', async () => {
    const waiting: Array<(r: Response) => void> = [];
    list = () => new Promise<Response>((r) => { waiting.push(r); });
    open('#inventory&sort=name.asc');
    await waitFor(() => expect(waiting).toHaveLength(1));
    go('#inventory&sort=name.desc');
    await waitFor(() => expect(waiting).toHaveLength(2));
    await act(async () => waiting[1]!(answer([title('Zoom'), title('Teams', 'blocked')])));
    await act(async () => waiting[0]!(answer([title('Old'), title('Zoom', 'allowed')])));
    await tick('Zoom');
    await tick('Teams');
    expect(screen.queryByText('Old')).toBeNull();
    // Zoom has no status now: Clear leaves it out, though the older answer said Allowed.
    fireEvent.click(screen.getByTestId('software-titles-bulk-action-clear'));
    await waitFor(() => expect(posts('/software-inventory/bulk').length + posts('/software-inventory/clear').length).toBe(1));
    expect(posts('/software-inventory/bulk')).toEqual([]);
    expect(JSON.parse(posts('/software-inventory/clear')[0]![1].body)).toMatchObject({ softwareName: 'Teams' });
  });
});

describe('links and the open drawer', () => {
  it('A, then B, then A keeps the filter, the search and the sort', async () => {
    open(`#inventory&${statuses('blocked')}&q=o&sort=name.asc&size=50`);
    const kept = window.location.hash;
    fireEvent.click(await row('Zoom'));
    expect(screen.getByTestId('drawer')).toHaveTextContent('Zoom|');
    fireEvent.click(await row('Teams'));
    expect(screen.getByTestId('drawer')).toHaveTextContent('Teams|');
    fireEvent.click(await row('Zoom'));
    fireEvent.click(await row('Zoom'));
    expect(screen.getByTestId('drawer')).toHaveTextContent('Zoom|');
    expect(window.location.hash).toBe(`${kept}&app=Zoom&vendor=Vendor`);
    fireEvent.click(screen.getByText('close-drawer'));
    expect(window.location.hash).toBe(kept);
    expect(listUrls()).toHaveLength(1);
  });

  it('another organization keeps the filter, search, sort and site; the page and the open application go', async () => {
    open(`#inventory&site=${SITE}&app=Edge&vendor=Maker&devices.q=pc&${statuses('blocked')}&q=zoom&sort=name.asc&size=25&page=3`);
    await row('Zoom');
    expect(orgSwitchKeptHash()).toBe(`inventory&site=${SITE}&${statuses('blocked')}&q=zoom&sort=name.asc&size=25`);
    go('#inventory&filters=%25%25');
    // Not read is not "no filter": the list is held in the next organization too.
    expect(orgSwitchKeptHash()).toMatch(/^inventory&filters=/);
  });
});

/** Answers the removal summary with `over` for Zoom, and nothing for the other titles. */
function serveZoomRemoval(over: Partial<SoftwareRemovalTitleSummary>) {
  const base = fetchMock.getMockImplementation()!;
  const summary: SoftwareRemovalTitleSummary = {
    activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: false, recentFailures: 0, refusal: null, ...over,
  };
  fetchMock.mockImplementation((url: string, init?: unknown) =>
    String(url) === '/software-inventory/removals/summary'
      ? Promise.resolve(json({ data: { [softwareRemovalTitleKey('Zoom', 'Vendor')]: summary }, keepRemovingAllowed: true }))
      : base(url, init));
}

describe('nothing acts on rows of another filter', () => {
  const stale = async (change: () => void) => {
    open('#inventory');
    await tick('Zoom');
    expect(screen.getByTestId('software-titles-bulk')).toBeInTheDocument();
    list = never;
    change();
  };

  it.each([
    ['a filter', () => fireEvent.click(quick('blocked'))],
    ['a search', () => type('x')],
  ])('%s drops the ticks and the bulk bar, and locks the row actions, until its rows are there', async (_name, change) => {
    await stale(change);
    expect(screen.queryByTestId('software-titles-bulk')).toBeNull();
    openMenu('Zoom');
    for (const id of ['approve', 'deny', 'clear', 'software-remove', 'keep-removing', 'createPolicy']) {
      expect(menuItem(id, 'Zoom')).toHaveAttribute('aria-disabled', 'true');
    }
    fireEvent.click(menuItem('approve', 'Zoom'));
    await pause(350);
    expect(posts('/software-inventory/approve')).toEqual([]);
  });

  it('the row actions work again on the rows of the new filter', async () => {
    open('#inventory');
    await row('Zoom');
    list = () => answer([title('Teams', 'blocked')]);
    fireEvent.click(quick('blocked'));
    await waitFor(() => expect(screen.queryByTestId(`software-title-name-${idOf('Zoom')}`)).toBeNull());
    openMenu('Teams');
    fireEvent.click(menuItem('approve', 'Teams'));
    await waitFor(() => expect(posts('/software-inventory/approve')).toHaveLength(1));
    expect(JSON.parse(posts('/software-inventory/approve')[0]![1].body)).toMatchObject({ softwareName: 'Teams' });
  });

  it('paging and sorting keep the ticks', async () => {
    list = () => answer(ROWS, 120);
    open('#inventory');
    await tick('Zoom');
    go('#inventory&sort=name.asc&size=50&page=2');
    await waitFor(() => expect(lastParams().get('offset')).toBe('50'));
    await row('Zoom');
    expect(screen.getByTestId('software-titles-bulk-count')).toHaveTextContent('1');
  });

  it.each([
    ['another filter', () => go(`#inventory&${statuses('blocked')}`)],
    ['another site', () => go(`#inventory&site=${SITE}`)],
  ])('the question of Keep removing goes away with %s', async (_name, change) => {
    open('#inventory');
    await row('Zoom');
    openMenu('Zoom');
    fireEvent.click(menuItem('keep-removing', 'Zoom'));
    expect(await screen.findByTestId('software-keep-removing-confirm')).toBeInTheDocument();
    change();
    await row('Zoom');
    expect(screen.queryByTestId('software-keep-removing-confirm')).toBeNull();
    expect(posts('/software-inventory/keep-removing')).toEqual([]);
  });

  it('Stop removal waits as well while the rows are those of the filter before', async () => {
    serveZoomRemoval({ activeRunIds: [RUN], counts: { queued: 2 } });
    open('#inventory');
    await row('Zoom');
    const stop = () => within(screen.getByTestId('software-titles-table')).getByTestId('software-title-removal-stop');
    await waitFor(() => expect(stop()).not.toHaveAttribute('aria-disabled'));
    list = never;
    fireEvent.click(quick('blocked'));
    expect(stop()).toHaveAttribute('aria-disabled', 'true');
  });

  it('on a site view Clear status of a title that keeps removing asks first', async () => {
    serveZoomRemoval({ keepRemoving: true });
    open(`#inventory&site=${SITE}`);
    await row('Zoom');
    await pause(50);
    openMenu('Zoom');
    fireEvent.click(menuItem('clear', 'Zoom'));
    expect(await screen.findByTestId('software-clear-keep-removing-confirm')).toBeInTheDocument();
    expect(posts('/software-inventory/clear')).toEqual([]);
  });

  it('the question before Clear status goes away with another site', async () => {
    // Zoom is kept removed: Clear asks first.
    serveZoomRemoval({ keepRemoving: true });
    open('#inventory');
    await row('Zoom');
    await pause(50);
    openMenu('Zoom');
    fireEvent.click(menuItem('clear', 'Zoom'));
    expect(await screen.findByTestId('software-clear-keep-removing-confirm')).toBeInTheDocument();
    go(`#inventory&site=${SITE}`);
    await row('Zoom');
    expect(screen.queryByTestId('software-clear-keep-removing-confirm')).toBeNull();
    expect(posts('/software-inventory/clear')).toEqual([]);
  });

  it.each([
    ['another search', () => go('#inventory&q=zoom')],
    ['another site', () => go(`#inventory&site=${SITE}`)],
  ])('the question of Remove from devices goes away with %s', async (_name, change) => {
    open('#inventory');
    await row('Zoom');
    openMenu('Zoom');
    fireEvent.click(menuItem('software-remove', 'Zoom'));
    expect(await screen.findByTestId('software-removal-dialog')).toBeInTheDocument();
    change();
    await row('Zoom');
    await waitFor(() => expect(screen.queryByTestId('software-removal-dialog')).toBeNull());
  });
});

describe('the keyboard focus', () => {
  const press = async (user: ReturnType<typeof userEvent.setup>, el: HTMLElement) => {
    el.focus();
    await user.keyboard('{Enter}');
  };
  const inRow = (name: string) =>
    within(screen.getByTestId('software-titles-table')).getByTestId(`software-titles-table-row-${idOf(name)}`);

  it.each(['approve', 'deny', 'clear'])('stays on the row after %s, though the list is read again', async (action) => {
    const user = userEvent.setup();
    open('#inventory');
    await row('Zoom');
    await pause(50);
    const reads = listUrls().length;
    const menu = within(screen.getByTestId('software-titles-table')).getByTestId(`software-titles-menu-${idOf('Zoom')}`);
    await press(user, menu);
    await press(user, menuItem(action, 'Zoom'));
    await waitFor(() => expect(listUrls().length).toBeGreaterThan(reads));
    await pause(50);
    // Read in place: the row and its button are the ones from before.
    expect(menu).toBeInTheDocument();
    await waitFor(() => expect(inRow('Zoom')).toContainElement(document.activeElement as HTMLElement));
  });

  it('goes to the row that took the place of one that left the list', async () => {
    const user = userEvent.setup();
    open('#inventory');
    await row('Slack');
    await pause(50);
    list = () => answer([ROWS[0], ROWS[2]]);
    await press(user, within(screen.getByTestId('software-titles-table')).getByTestId(`software-titles-menu-${idOf('Slack')}`));
    await press(user, menuItem('approve', 'Slack'));
    await waitFor(() => expect(inRow('Teams')).toContainElement(document.activeElement as HTMLElement));
  });

  it('stays in the list after a bulk Deny', async () => {
    const user = userEvent.setup();
    open('#inventory');
    await tick('Zoom');
    await tick('Slack');
    const reads = listUrls().length;
    await press(user, await screen.findByTestId('software-titles-bulk-action-deny'));
    await press(user, await screen.findByTestId('software-titles-ticked-confirm-submit'));
    await waitFor(() => expect(listUrls().length).toBeGreaterThan(reads));
    await waitFor(() => expect(screen.queryByTestId('software-titles-bulk')).toBeNull());
    await waitFor(() => expect(search()).toHaveFocus());
  });

  it('goes to the search after Clear filters', async () => {
    const user = userEvent.setup();
    list = (url) => (url.includes('search=') ? answer([]) : answer(ROWS));
    open('#inventory&q=nothing');
    await press(user, await screen.findByTestId('software-titles-state-clear-filters'));
    await row('Zoom');
    await waitFor(() => expect(search()).toHaveFocus());
  });
});
