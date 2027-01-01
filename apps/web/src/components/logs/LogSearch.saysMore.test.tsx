import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LogSearch from './LogSearch';
import { toDatetimeLocalInput } from './logSearchFilters';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch } from '@/lib/orgSwitch';
import { tableScreen } from '../shared/history/tableScreen.testUtils';

const session = vi.hoisted(() => ({ scope: 'partner' }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore: (select: (s: unknown) => unknown) => select({ tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: session.scope }))}.x` } }), waitForPendingRefresh: async () => {} }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const denied = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string, action: string) => !denied.has(`${resource}:${action}`) }),
}));
const orgState = vi.hoisted(() => ({
  currentOrgId: null as string | null,
  allOrgs: true,
  organizations: [{ id: 'org-1', name: 'First Org' }, { id: 'org-2', name: 'Second Org' }],
  organizationsLoaded: true,
  error: null,
  selectOrganization: (id: string) => { orgState.currentOrgId = id; orgState.allOrgs = false; },
  recordRecentOrg: () => {},
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign((selector: (s: typeof orgState) => unknown) => selector(orgState), { getState: () => orgState }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const SAVED_ID = '75c55207-b3b4-462f-848b-fdd9e849e56d';
const DEVICE = '11111111-1111-4111-8111-111111111111';
const SITE = '22222222-2222-4222-8222-222222222222';

const respond = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const row = (id: string, log: Record<string, unknown> = {}) => ({
  log: { id, timestamp: '2026-02-08T10:00:00.000Z', level: 'error', category: 'hardware', source: 'kernel', eventId: null, message: `Message ${id}`, deviceId: 'dev-1', orgId: 'org-2', ...log },
  device: { id: 'dev-1', hostname: 'host-1', displayName: null, siteId: 'site-1' },
  site: { id: 'site-1', name: 'Site One' },
});
const page = (ids: string[], extra: Record<string, unknown> = {}) =>
  respond({ results: ids.map((id) => row(id)), total: ids.length, totalMode: 'exact', limit: 2, hasMore: false, ...extra });

type Body = Record<string, unknown>;
let saved: Body[];
let onSearch: (body: Body) => Response | Promise<Response>;
let onSave: (body: Body) => Response | Promise<Response>;

beforeEach(() => {
  window.history.replaceState(null, '', '/logs');
  denied.clear();
  session.scope = 'partner';
  Object.assign(orgState, { currentOrgId: null, allOrgs: true });
  vi.mocked(showToast).mockReset();
  saved = [{ id: SAVED_ID, name: 'Disk trouble', filters: { search: 'disk', source: 'ntfs', level: ['error'], category: ['hardware'], lastHours: 48, limit: 250, deviceIds: [DEVICE] } }];
  onSearch = () => page(['a']);
  onSave = () => respond({ data: { id: 'new' } }, 201);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/logs/search') return onSearch(JSON.parse(String(init?.body)));
    if (url === '/logs/queries') return init?.method === 'POST' ? onSave(JSON.parse(String(init.body))) : respond({ data: saved });
    if (url.startsWith('/devices/options')) {
      return respond({ data: [{ id: DEVICE, hostname: 'srv-1', displayName: 'File server', osType: 'windows', status: 'online' }], page: { hasMore: false, total: 1, nextCursor: null } });
    }
    if (url.startsWith('/orgs/sites')) return respond({ data: [{ id: SITE, name: 'Main office', orgId: 'org-1' }], pagination: { page: 1, limit: 100, total: 1 } });
    return respond({});
  });
});

const searches = () => fetchMock.mock.calls.filter(([url]) => url === '/logs/search').map(([, init]) => JSON.parse(String(init?.body)) as Body);
const picker = () => screen.getByLabelText('Saved queries');
const found = (id = 'a') => tableScreen.findByText(`Message ${id}`);
const pick = async () => {
  await screen.findByRole('option', { name: 'Disk trouble' });
  fireEvent.change(picker(), { target: { value: SAVED_ID } });
  await waitFor(() => expect(searches().at(-1)).toHaveProperty('savedQueryId', SAVED_ID));
};

describe('a saved search', () => {
  it('fills the form with what it looks for, and the form stays on screen', async () => {
    render(<LogSearch />);
    await pick();
    expect(screen.getByLabelText('Search')).toBeVisible();
    expect(screen.getByLabelText('Search')).toHaveValue('disk');
    expect(screen.getByLabelText('Source')).toHaveValue('ntfs');
    expect(screen.getByTestId('log-search-range')).toHaveDisplayValue('Last 48 hours');
    expect(screen.getByLabelText('Rows')).toHaveDisplayValue('250');
    expect(screen.getByRole('checkbox', { name: 'Error' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Hardware' })).toBeChecked();
    expect(await screen.findByRole('button', { name: 'Device: File server' })).toBeInTheDocument();
    expect(searches().at(-1)).toEqual({ savedQueryId: SAVED_ID, offset: 0 });
  });

  it('becomes a custom search with the same values when one of them is changed', async () => {
    render(<LogSearch />);
    await pick();
    const before = searches().length;
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'disk full' } });
    expect(picker()).toHaveValue('');
    expect(searches()).toHaveLength(before);
    fireEvent.click(screen.getByRole('button', { name: 'Search Fleet Logs' }));
    await waitFor(() => expect(searches()).toHaveLength(before + 1));
    expect(searches().at(-1)).toMatchObject({ query: 'disk full', source: 'ntfs', level: ['error'], category: ['hardware'], limit: 250, deviceIds: [DEVICE] });
    expect(searches().at(-1)).not.toHaveProperty('savedQueryId');
    const { start, end } = searches().at(-1)!.timeRange as { start: string; end: string };
    expect(Date.parse(end) - Date.parse(start)).toBe(48 * 3_600_000);
  });

  it('with devices that are not there any more still looks at no device after a change', async () => {
    saved = [{ ...saved[0], filters: { deviceIds: [] } }];
    render(<LogSearch />);
    await pick();
    expect(screen.getByRole('button', { name: 'Device: none of the saved ones is available' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Warning' }));
    await waitFor(() => expect(searches().at(-1)).toMatchObject({ level: ['warning'], deviceIds: [] }));
  });
});

describe('the list of saved searches', () => {
  beforeEach(() => { saved = [{ ...saved[0], orgId: 'org-2' }]; });

  it('says whose each one is while all organizations are shown', async () => {
    render(<LogSearch />);
    expect(await screen.findByRole('option', { name: 'Disk trouble · Second Org' })).toHaveValue(SAVED_ID);
  });

  it('does not repeat the organization that the header names', async () => {
    Object.assign(orgState, { currentOrgId: 'org-2', allOrgs: false });
    render(<LogSearch />);
    expect(await screen.findByRole('option', { name: 'Disk trouble' })).toHaveValue(SAVED_ID);
  });
});

describe('the time of a saved search', () => {
  const END = '2026-02-08T10:00:00.000Z';
  const START = '2026-02-01T10:00:00.000Z';
  const local = (iso: string) => toDatetimeLocalInput(new Date(iso));
  beforeEach(() => {
    saved = [{ id: SAVED_ID, name: 'Disk trouble', filters: { lastHours: 168 } }];
    onSearch = (body) => page(['a'], body.savedQueryId ? { timeRange: { start: START, end: END } } : {});
  });

  it('stands in the fields as the answer covers it', async () => {
    render(<LogSearch />);
    await pick();
    await waitFor(() => expect(screen.getByLabelText('End')).toHaveValue(local(END)));
    expect(screen.getByLabelText('Start')).toHaveValue(local(START));
  });

  it.each([
    ['Custom', () => fireEvent.change(screen.getByTestId('log-search-range'), { target: { value: 'custom' } })],
    ['another end', () => fireEvent.change(screen.getByLabelText('End'), { target: { value: local('2026-02-07T10:00:00.000Z') } })],
  ])('keeps its start with %s', async (_name, change) => {
    render(<LogSearch />);
    await pick();
    await waitFor(() => expect(screen.getByLabelText('End')).toHaveValue(local(END)));
    change();
    await waitFor(() => expect(searches().at(-1)).not.toHaveProperty('savedQueryId'));
    expect((searches().at(-1)!.timeRange as { start: string }).start).toBe(START);
  });

  it('is shown for its whole length also before the answer comes', async () => {
    render(<LogSearch />);
    await found();
    onSearch = () => new Promise<Response>(() => {});
    await pick();
    const at = (label: string) => new Date((screen.getByLabelText(label) as HTMLInputElement).value).getTime();
    expect(at('End') - at('Start')).toBe(168 * 3_600_000);
  });
});

describe('the order of a saved search', () => {
  beforeEach(() => {
    saved = [{ id: SAVED_ID, name: 'Disk trouble', filters: { search: 'disk', sortBy: 'level', sortOrder: 'asc' } }];
  });

  it('is said, and stays after a change and a reload', async () => {
    const first = render(<LogSearch />);
    await found();
    expect(screen.queryByTestId('log-search-order')).toBeNull();
    const ordered = () => screen.getAllByRole('columnheader').filter((th) => th.hasAttribute('aria-sort')).map((th) => [th.textContent, th.getAttribute('aria-sort')]);
    expect(ordered()).toEqual([['Timestamp', 'descending']]);
    await pick();
    expect(screen.getByTestId('log-search-order')).toHaveTextContent('Order: by level, ascending');
    expect(ordered()).toEqual([['Level', 'ascending']]);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Error' }));
    await waitFor(() => expect(searches().at(-1)).toMatchObject({ level: ['error'], sortBy: 'level', sortOrder: 'asc' }));
    first.unmount();
    fetchMock.mockClear();
    render(<LogSearch />);
    await found();
    expect(searches()).toEqual([expect.objectContaining({ level: ['error'], sortBy: 'level', sortOrder: 'asc' })]);
  });

  it('is not claimed while the saved search of a link is not known', async () => {
    saved = [];
    window.history.replaceState(null, '', `/logs#saved=${SAVED_ID}`);
    render(<LogSearch />);
    await found();
    expect(searches().at(-1)).toMatchObject({ savedQueryId: SAVED_ID });
    expect(screen.getAllByRole('columnheader').filter((th) => th.hasAttribute('aria-sort'))).toEqual([]);
  });

  it('can be set back to newest first', async () => {
    render(<LogSearch />);
    await pick();
    fireEvent.click(screen.getByRole('button', { name: 'Show newest first' }));
    await waitFor(() => expect(searches().at(-1)).toMatchObject({ query: 'disk', sortBy: 'timestamp', sortOrder: 'desc' }));
    expect(screen.queryByTestId('log-search-order')).toBeNull();
    expect(window.location.hash).toBe('#q=disk');
  });
});

describe('the address holds the search', () => {
  it('writes it, and a reload searches for the same', async () => {
    const first = render(<LogSearch />);
    await found();
    expect(window.location.hash).toBe('');
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'disk & fan' } });
    expect(window.location.hash).toBe('');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Error' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'System' }));
    fireEvent.change(screen.getByTestId('log-search-range'), { target: { value: '168' } });
    fireEvent.change(screen.getByLabelText('Rows'), { target: { value: '50' } });
    expect(window.location.hash).toBe('#q=disk%20%26%20fan&level=error&category=system&hours=168&rows=50');
    await waitFor(() => expect(searches().at(-1)).toMatchObject({ limit: 50 }));
    const asked = searches().at(-1)!;

    first.unmount();
    fetchMock.mockClear();
    render(<LogSearch />);
    await found();
    expect(searches()).toHaveLength(1);
    expect({ ...searches()[0], timeRange: null }).toEqual({ ...asked, timeRange: null });
    expect(screen.getByLabelText('Search')).toHaveValue('disk & fan');
  });

  it('keeps fixed times and a saved search', async () => {
    const first = render(<LogSearch />);
    await found();
    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '2026-06-01T08:00' } });
    fireEvent.change(screen.getByLabelText('End'), { target: { value: '2026-06-05T08:00' } });
    await waitFor(() => expect(searches().at(-1)!.timeRange).toEqual({
      start: new Date('2026-06-01T08:00').toISOString(), end: new Date('2026-06-05T08:00').toISOString(),
    }));
    first.unmount();
    const second = render(<LogSearch />);
    await found();
    expect(screen.getByLabelText('Start')).toHaveValue('2026-06-01T08:00');
    expect(screen.getByLabelText('End')).toHaveValue('2026-06-05T08:00');

    await pick();
    expect(window.location.hash).toBe(`#saved=${SAVED_ID}`);
    second.unmount();
    fetchMock.mockClear();
    render(<LogSearch />);
    await found();
    expect(searches()).toEqual([{ savedQueryId: SAVED_ID, offset: 0 }]);
    await waitFor(() => expect(screen.getByLabelText('Search')).toHaveValue('disk'));
  });

  it('ignores what is not a filter', async () => {
    window.history.replaceState(null, '', '/logs#level=loud&hours=-3&rows=9999999&from=never&device=x&saved=y');
    render(<LogSearch />);
    await found();
    expect(searches()[0]).toMatchObject({ limit: 100, offset: 0 });
    for (const key of ['level', 'deviceIds', 'savedQueryId']) expect(searches()[0]).not.toHaveProperty(key);
  });
});

describe('device, site and category', () => {
  it('narrows the search to a device', async () => {
    render(<LogSearch />);
    await found();
    fireEvent.click(screen.getByRole('button', { name: 'Device: all' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /File server/ }));
    await waitFor(() => expect(searches().at(-1)).toMatchObject({ deviceIds: [DEVICE] }));
    expect(window.location.hash).toBe(`#device=${DEVICE}`);
    fireEvent.click(screen.getByRole('button', { name: 'Search all devices' }));
    await waitFor(() => expect(searches().at(-1)).not.toHaveProperty('deviceIds'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Device: all' })).toHaveFocus());
  });

  it('narrows the search to a site, named with its organization', async () => {
    render(<LogSearch />);
    await found();
    fireEvent.click(screen.getByRole('button', { name: 'Site: all' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Main office (First Org)' }));
    await waitFor(() => expect(searches().at(-1)).toMatchObject({ siteIds: [SITE] }));
    expect(screen.getByRole('button', { name: 'Site: Main office (First Org)' })).toBeInTheDocument();
  });

  it('narrows the search to a category, and offers security only to who may read it', async () => {
    denied.add('devices:execute');
    const first = render(<LogSearch />);
    await found();
    expect(screen.queryByRole('checkbox', { name: 'Security' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hardware' }));
    await waitFor(() => expect(searches().at(-1)).toMatchObject({ category: ['hardware'] }));
    first.unmount();
    denied.clear();
    render(<LogSearch />);
    expect(screen.getByRole('checkbox', { name: 'Security' })).toBeInTheDocument();
    await found();
  });
});

describe('another organization', () => {
  it('drops the devices and sites of the one before, and nothing else', async () => {
    Object.assign(orgState, { currentOrgId: 'org-1', allOrgs: false });
    window.history.replaceState(null, '', `/logs#level=error&device=${DEVICE}&site=${SITE}`);
    const { rerender } = render(<LogSearch />);
    await found();
    expect(searches()[0]).toMatchObject({ orgId: 'org-1', deviceIds: [DEVICE], siteIds: [SITE] });
    orgState.currentOrgId = 'org-2';
    rerender(<LogSearch />);
    await waitFor(() => expect(window.location.hash).toBe('#level=error'));
    await waitFor(() => expect(searches().at(-1)).toMatchObject({ orgId: 'org-2', level: ['error'] }));
    expect(searches().at(-1)).not.toHaveProperty('deviceIds');
    expect(searches().at(-1)).not.toHaveProperty('siteIds');
  });
});

describe('the organization switch in the header', () => {
  /** As the router does it: the page goes, the address without a hash comes, and the page is made anew. */
  const switchTo = async (id: string, view: { unmount(): void }) => {
    vi.mocked(navigateTo).mockImplementationOnce(async (to) => {
      view.unmount();
      window.history.replaceState(null, '', String(to));
      document.dispatchEvent(new Event('astro:after-swap'));
      fetchMock.mockClear();
      render(<LogSearch />);
      return 'soft' as never;
    });
    await act(async () => { await applyOrgSwitch(id, 'Switched'); });
  };
  beforeEach(() => { Object.assign(orgState, { currentOrgId: 'org-1', allOrgs: false }); });

  it('keeps the filters, but not the devices and sites of the organization before', async () => {
    window.history.replaceState(null, '', `/logs#q=disk&level=error&hours=168&rows=50&device=${DEVICE}&site=${SITE}`);
    const view = render(<LogSearch />);
    await found();
    await switchTo('org-2', view);
    expect(window.location.hash).toBe('#q=disk&level=error&hours=168&rows=50');
    await waitFor(() => expect(searches().at(-1)).toMatchObject({ orgId: 'org-2', query: 'disk', level: ['error'], limit: 50 }));
    expect(searches().at(-1)).not.toHaveProperty('deviceIds');
    expect(searches().at(-1)).not.toHaveProperty('siteIds');
    expect(screen.getByLabelText('Search')).toHaveValue('disk');
  });

  it('keeps a saved search chosen', async () => {
    window.history.replaceState(null, '', `/logs#saved=${SAVED_ID}`);
    const view = render(<LogSearch />);
    await found();
    await switchTo('org-2', view);
    await waitFor(() => expect(searches().at(-1)).toMatchObject({ orgId: 'org-2', savedQueryId: SAVED_ID }));
  });
});

describe('devices and sites that are not in this organization', () => {
  const ELSEWHERE = '33333333-3333-4333-8333-333333333333';
  const DEVICES = 'Chosen devices that are not in this organization or were removed: 1';
  const SITES = 'Chosen sites that are not in this organization or were removed: 1';
  beforeEach(() => {
    Object.assign(orgState, { currentOrgId: 'org-1', allOrgs: false });
    onSearch = () => page([]);
  });

  it('are named as the reason, from a link', async () => {
    window.history.replaceState(null, '', `/logs#device=${DEVICE},${ELSEWHERE}&site=${ELSEWHERE}`);
    render(<LogSearch />);
    expect(await screen.findByText(DEVICES)).toBeInTheDocument();
    expect(await screen.findByText(SITES)).toBeInTheDocument();
  });

  it('are named as the reason, from a saved search', async () => {
    saved = [{ id: SAVED_ID, name: 'Disk trouble', filters: { deviceIds: [ELSEWHERE] } }];
    render(<LogSearch />);
    await pick();
    expect(await screen.findByText(DEVICES)).toBeInTheDocument();
  });

  it('are not claimed when the lists could not be read, or hold them all', async () => {
    window.history.replaceState(null, '', `/logs#device=${DEVICE}&site=${SITE}`);
    const first = render(<LogSearch />);
    expect(await screen.findByRole('button', { name: 'Device: File server' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Site: Main office' })).toBeInTheDocument();
    expect(screen.queryByText(/^Chosen (devices|sites)/)).toBeNull();
    first.unmount();
    fetchMock.mockImplementation(async (input) => (String(input) === '/logs/search' ? page([]) : respond({ error: 'no' }, 500)));
    window.history.replaceState(null, '', `/logs#device=${ELSEWHERE}&site=${ELSEWHERE}`);
    render(<LogSearch />);
    await screen.findByText('No logs matched the current filters.');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByText(/^Chosen (devices|sites)/)).toBeNull();
  });
});

describe('what the answer cannot hold', () => {
  it('is said for security logs a person may not read', async () => {
    denied.add('devices:execute');
    window.history.replaceState(null, '', '/logs#category=security,system');
    render(<LogSearch />);
    await found();
    expect(screen.getByText('Security logs are not in these results: your role does not include them.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Security' }));
    expect(screen.queryByText(/^Security logs are not/)).toBeNull();
    await found();
    // Without a category every one is asked for, security too.
    fireEvent.click(screen.getByRole('checkbox', { name: 'System' }));
    expect(screen.getByText(/^Security logs are not/)).toBeInTheDocument();
    await found();
  });

  it('a year that is still being typed is not searched', async () => {
    render(<LogSearch />);
    await found();
    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '0002-06-01T08:00' } });
    await act(async () => { await Promise.resolve(); });
    expect(searches()).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '2026-02-01T08:00' } });
    await waitFor(() => expect(searches()).toHaveLength(2));
  });
});

describe('Load more', () => {
  it('adds the next lines, each once, and covers the same time', async () => {
    onSearch = ({ offset }) => (offset === 0
      ? page(['a', 'b'], { hasMore: true, total: 3 })
      : page(['b', 'c'], { total: 3 }));
    render(<LogSearch />);
    await found('a');
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await found('c');
    expect(tableScreen.getAllByText(/^Message /).map((node) => node.textContent)).toEqual(['Message a', 'Message b', 'Message c']);
    expect(searches().map(({ offset }) => offset)).toEqual([0, 2]);
    expect(searches()[1].timeRange).toEqual(searches()[0].timeRange);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('that fails keeps the lines and can be pressed again', async () => {
    let fail = true;
    onSearch = ({ offset }) => {
      if (offset === 0) return page(['a', 'b'], { hasMore: true, total: 3 });
      return fail ? respond({ error: 'boom' }, 500) : page(['c'], { total: 3 });
    };
    render(<LogSearch />);
    await found('a');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByTestId('log-search-more-error');
    expect(tableScreen.getByText('Message a')).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await found('c');
    expect(tableScreen.getByText('Message a')).toBeInTheDocument();
  });
});

describe('the lines', () => {
  it('say whose device it is while all organizations are shown, and only then', async () => {
    const first = render(<LogSearch />);
    await found();
    expect(tableScreen.getByRole('link', { name: 'Second Org' })).toHaveAttribute('href', '/organizations/org-2');
    first.unmount();
    Object.assign(orgState, { currentOrgId: 'org-2', allOrgs: false });
    render(<LogSearch />);
    await found();
    expect(screen.queryByRole('link', { name: 'Second Org' })).toBeNull();
  });

  it.each([
    ['has no permission to read organizations', () => { denied.add('organizations:read'); }],
    ['signed in to one organization', () => { session.scope = 'organization'; }],
  ])('name the organization as text to a person who %s', async (_who, become) => {
    become();
    render(<LogSearch />);
    await found();
    expect(tableScreen.getByText('Second Org')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Second Org' })).toBeNull();
    expect(tableScreen.getByRole('link', { name: 'host-1' })).toHaveAttribute('href', '/devices/dev-1');
  });

  it('say in the file whose device it is while all organizations are shown, and only then', async () => {
    const createObjectURL = vi.fn((_file: Blob) => 'blob:x');
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const file = async () => {
      fireEvent.click(await screen.findByRole('button', { name: /CSV/ }));
      return (await createObjectURL.mock.calls.at(-1)![0].text()).replace(/["\ufeff]/g, '').split(/\r?\n/);
    };
    try {
      const first = render(<LogSearch />);
      await found();
      const [header, line] = await file();
      expect(header!.split(',').slice(-3)).toEqual(['Device', 'Site', 'Organization']);
      expect(line!.split(',').slice(-3)).toEqual(['host-1', 'Site One', 'Second Org']);
      first.unmount();
      Object.assign(orgState, { currentOrgId: 'org-2', allOrgs: false });
      render(<LogSearch />);
      await found();
      expect((await file())[0]!.split(',').slice(-2)).toEqual(['Device', 'Site']);
    } finally {
      click.mockRestore();
    }
  });
});

describe('Save Query', () => {
  beforeEach(() => { Object.assign(orgState, { currentOrgId: 'org-1', allOrgs: false }); });
  const openDialog = async () => {
    const button = screen.getByRole('button', { name: 'Save Query' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    return screen.findByRole('dialog', { name: 'Save this search' });
  };
  const saves = () => fetchMock.mock.calls.filter(([url, init]) => url === '/logs/queries' && init?.method === 'POST').map(([, init]) => JSON.parse(String(init!.body)));

  it('asks for the name in a dialog, saves the filters and says what was saved', async () => {
    const prompt = vi.spyOn(window, 'prompt');
    render(<LogSearch />);
    await found();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hardware' }));
    const dialog = await openDialog();
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: ' Night errors ' } });
    fireEvent.submit(within(dialog).getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'The search “Night errors” was saved.' })));
    expect(saves()).toEqual([expect.objectContaining({ name: 'Night errors', orgId: 'org-1', filters: expect.objectContaining({ category: ['hardware'], lastHours: 24 }) })]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('that fails keeps the dialog and the name', async () => {
    onSave = () => respond({ error: 'Not today' }, 500);
    render(<LogSearch />);
    await found();
    const dialog = await openDialog();
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Night errors' } });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })); });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(within(dialog).getByLabelText('Name')).toHaveValue('Night errors');
  });

  it('is not offered without the permission to save', async () => {
    denied.add('devices:write');
    render(<LogSearch />);
    await found();
    expect(screen.queryByRole('button', { name: 'Save Query' })).toBeNull();
  });

  it('says why it cannot save while all organizations are shown', async () => {
    Object.assign(orgState, { currentOrgId: null, allOrgs: true });
    render(<LogSearch />);
    await found();
    const button = screen.getByRole('button', { name: 'Save Query' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription('Choose one organization at the top to save a search.');
    fireEvent.click(button);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
