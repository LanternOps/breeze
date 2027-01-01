import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceFactsAnswer, DeviceListQuery, FilterConditionGroup } from '@breeze/shared';

import { i18n } from '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { decodeListFilter, encodeListFilter } from '../../shared/list/listFilterCodec';
import { listPreferencesStorageKey } from '../../shared/list/useListPreferences';
import { showToast } from '../../shared/Toast';
import type { ListColumn } from '../../shared/list/types';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { FACTS_WAIT_MS, forgetDeviceFacts } from '../facts/useDeviceFacts';
import type { DeviceFactColumns } from '../facts/types';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';
import { json, serveDeviceList, summary, uuid } from './deviceListTestKit';

// The device facts on the shared device list (#15690). Two families with two
// columns each stand in for the real ones; keys and projections are the real ones.

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('../../../lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

const factColumns = vi.hoisted(() => (projection: string, family: string, facts: Array<{ field: string; id: string; label: string }>): DeviceFactColumns => ({
  columns: () => facts.map(({ field, id, label }) => ({
    id,
    label,
    sortKey: `${projection}.${field}`,
    testId: `device-col-${id}`,
    exportProjection: { projection, field },
    cell: (row) => `${family} ${String((row.projections?.[projection] as Record<string, unknown>)[field])}`,
  })),
  defaultColumns: [facts[0]!.id],
  filterLabels: () => Object.fromEntries(facts.map(({ field, label }) => [`${projection}.${field}`, { label }])),
}));
vi.mock('../facts/security', () => ({
  SECURITY_FACT_COLUMNS: factColumns('securityStatus', 'security', [
    { field: 'firewallEnabled', id: 'firewallEnabled', label: 'Firewall' },
    { field: 'adminAccounts', id: 'adminAccounts', label: 'Admin accounts' },
  ]),
}));
vi.mock('../facts/onedrive', () => {
  const family = factColumns('onedrive', 'onedrive', [
    { field: 'signedIn', id: 'onedriveSignedIn', label: 'OneDrive sign-in' },
    { field: 'lastReportedAt', id: 'onedriveLastReported', label: 'OneDrive last report' },
  ]);
  // A filter without a column, with operators that older servers refuse.
  return { ONEDRIVE_FACT_COLUMNS: { ...family, filterLabels: (t: never) => ({ ...family.filterLabels(t), 'onedrive.driftCount': { label: 'Library drift' } }) } };
});

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'devices-list-v2';
const LIST_ID = 'facts.test';
const PREFS = listPreferencesStorageKey('u1', LIST_ID);
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const FIREWALL_OFF = { field: 'securityStatus.firewallEnabled', operator: 'equals', value: false } as const;
const SIGNED_IN = { field: 'onedrive.signedIn', operator: 'equals', value: true } as const;
const WINDOWS = { field: 'osType', operator: 'equals', value: 'windows' } as const;

const LIST_ONLY = { list: true, group: false };
const facts = (families: DeviceFactsAnswer['families'] = { security: LIST_ONLY, onedrive: LIST_ONLY }, limits: Partial<DeviceFactsAnswer['limits']> = {}): DeviceFactsAnswer =>
  ({ families, searchAlso: [], limits: { projections: 3, exportProjectionColumns: 24, classAllSort: false, ...limits } });
const NO_ENDPOINT = () => json({ error: 'not found' }, 404);

let queries: DeviceListQuery[];
let exports: Array<{ query: DeviceListQuery; projectionColumns?: Array<{ header: string }> }>;
let answerFacts: () => Response | Promise<Response>;
const factReads = () => fetchMock.mock.calls.filter(([url]) => url === '/devices/query/fields').length;
const includes = () => queries.map((query) => (query.include ?? []).map((entry) => entry.name));

const valuesOf = (query: DeviceListQuery) =>
  query.include ? { projections: Object.fromEntries(query.include.map(({ name }) => [name, { firewallEnabled: true, adminAccounts: 2, signedIn: false, lastReportedAt: null }])) } : {};

const open = (hash = '', props: Partial<DeviceListViewProps> = {}) => {
  window.history.replaceState(null, '', `/devices${hash}`);
  return render(<DeviceListView listId={LIST_ID} context={{ scope: 'all' }} handlers={{}} messagingEnabled={false} defaultColumns={['hostname', 'status']} {...props} />);
};
const save = (shown: string[], sort?: { key: string; dir: 'asc' | 'desc' }) =>
  window.localStorage.setItem(PREFS, JSON.stringify({ v: 1, columns: ['hostname', 'status', ...shown].map((id) => ({ id, visible: true })), pageSize: 50, ...(sort ? { sort } : {}) }));
const saved = () => JSON.parse(window.localStorage.getItem(PREFS) ?? 'null') as { columns: Array<{ id: string; visible: boolean }> } | null;
const savedVisible = (id: string) => saved()?.columns.find((col) => col.id === id)?.visible;
const rows = () => screen.findAllByText('host-1');
const header = (name: string) => screen.queryByRole('columnheader', { name: new RegExp(`^${name}`) });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
const openChooser = () => fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
const option = (id: string) => screen.queryByTestId(`${LIST}-columns-option-${id}`);
const box = (id: string) => within(option(id)!).getByRole('checkbox');
const tick = (id: string) => fireEvent.click(box(id));
const openAddFilter = () => fireEvent.click(screen.getByTestId('filter-more-button'));

function deferred() {
  let resolve!: (res: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(showToast).mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  window.localStorage.clear();
  forgetDeviceFacts();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
  answerFacts = () => json(facts());
  exports = [];
  queries = serveDeviceList(
    fetchMock,
    (query) => ({ rows: [summary(1, valuesOf(query))], total: 1, classCounts: { agent: 1, network: 1, manual: 1 } }),
    (url, body) => {
      if (url === '/devices/query/fields') return answerFacts();
      if (url === '/devices/query/export') {
        exports.push(body as never);
        return new Response('csv');
      }
      return url.startsWith('/device-groups') ? json({ data: [] }) : undefined;
    },
  ).queries;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a list that uses no fact', () => {
  it.each<[string, () => Response | Promise<Response>]>([
    ['the server offers facts', () => json(facts())],
    ['the server is an older one', NO_ENDPOINT],
    ['the answer never comes', () => new Promise<Response>(() => {})],
  ])('asks for its rows once, at once, and names no projection: %s', async (_name, answer) => {
    answerFacts = answer;
    open();
    await rows();
    await settle();
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toHaveProperty('include');
    expect(factReads()).toBe(1);
    expect(saved()).toBeNull();
  });

  it('offers nothing new without an answer', async () => {
    answerFacts = NO_ENDPOINT;
    open();
    await rows();
    await settle();
    openChooser();
    expect(option('firewallEnabled')).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    openAddFilter();
    expect(screen.queryByTestId('filter-add-field-securityStatus.firewallEnabled')).toBeNull();
  });

  it('offers each family under its own heading, off, once the server names it', async () => {
    open();
    await rows();
    await settle();
    expect(header('Firewall')).toBeNull();
    openChooser();
    const group = screen.getByRole('group', { name: 'Security' });
    expect(within(group).getAllByRole('checkbox').map((box) => (box as HTMLInputElement).checked)).toEqual([false, false]);
    expect(within(screen.getByRole('group', { name: 'OneDrive' })).getAllByRole('checkbox')).toHaveLength(2);
  });
});

describe('a fact in use', () => {
  it('a ticked column reads its projection; hiding it reads it no more', async () => {
    open('#page=1');
    await rows();
    await settle();
    openChooser();
    tick('firewallEnabled');
    // The rows on screen were read without it: no answer yet is not "Not reported".
    expect(screen.getAllByTestId('device-fact-loading').length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.getAllByText('security true').length).toBeGreaterThan(0));
    tick('adminAccounts');
    await settle();
    tick('firewallEnabled');
    tick('adminAccounts');
    await settle();
    // The second column of a family asks for nothing new.
    expect(includes()).toEqual([[], ['securityStatus'], []]);
    expect(savedVisible('firewallEnabled')).toBe(false);
  });

  it('ticking a column keeps the page and the ticked rows', async () => {
    serveDeviceList(fetchMock, (query) => { queries.push(query); return { rows: [summary(1, valuesOf(query))], total: 120 }; }, (url) => (url === '/devices/query/fields' ? answerFacts() : undefined));
    open('#page=2', { handlers: { reboot: vi.fn() } });
    await rows();
    await settle();
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select host-1' })[0]!);
    openChooser();
    tick('firewallEnabled');
    await waitFor(() => expect(screen.getAllByText('security true').length).toBeGreaterThan(0));
    expect(queries.at(-1)).toMatchObject({ page: 2, include: [{ name: 'securityStatus', args: {} }] });
    expect(screen.getAllByRole('checkbox', { name: 'Select host-1' })[0]).toBeChecked();
  });

  it('a filter and a sort read their projection, and the filter is offered by name', async () => {
    open(`#filters=${encodeListFilter(and(FIREWALL_OFF))}&sort=onedrive.signedIn.desc`);
    await rows();
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({ filter: and(FIREWALL_OFF), sort: { key: 'onedrive.signedIn', dir: 'desc' } });
    expect(includes()).toEqual([['securityStatus', 'onedrive']]);
    expect(screen.getByTestId('filter-chip-securityStatus.firewallEnabled')).toHaveTextContent('Firewall');
    openAddFilter();
    expect(screen.getByTestId('filter-add-field-onedrive.signedIn')).toBeInTheDocument();
  });

  it('a family that does not fit says so on its column', async () => {
    const include = ['patch', 'software'].map((name) => ({ name, args: {} }));
    open('', { include });
    await rows();
    await settle();
    openChooser();
    tick('firewallEnabled');
    await waitFor(() => expect(includes().at(-1)).toEqual(['patch', 'software', 'securityStatus']));
    const full = within(screen.getByRole('group', { name: 'OneDrive' }));
    await waitFor(() => expect(full.getAllByText('This list already loads the most extra data it can.')).toHaveLength(2));
    expect(box('onedriveSignedIn')).toBeDisabled();
    // Another column of the family that is read costs nothing.
    expect(box('adminAccounts')).toBeEnabled();
  });

  it('a sort that no longer fits beside the filter leaves the address: the order shown is the order named', async () => {
    const include = ['patch', 'software'].map((name) => ({ name, args: {} }));
    open('#sort=securityStatus.firewallEnabled.asc', { include });
    await rows();
    expect(includes()).toEqual([['patch', 'software', 'securityStatus']]);
    act(() => {
      window.history.replaceState(null, '', `/devices#sort=securityStatus.firewallEnabled.asc&filters=${encodeListFilter(and(SIGNED_IN))}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(includes().at(-1)).toEqual(['patch', 'software', 'onedrive']));
    expect(queries.at(-1)).not.toHaveProperty('sort');
    await waitFor(() => expect(window.location.hash).not.toContain('sort=securityStatus'));
  });

  it('saved columns of more families than fit: the first ones are read, in one request', async () => {
    save(['onedriveSignedIn', 'firewallEnabled']);
    open('', { include: ['patch', 'software'].map((name) => ({ name, args: {} })) });
    await rows();
    await settle();
    expect(includes()).toEqual([['patch', 'software', 'onedrive']]);
    expect(header('OneDrive sign-in')).toBeInTheDocument();
    expect(header('Firewall')).toBeNull();
    expect(savedVisible('firewallEnabled')).toBe(true);
  });
});

describe('waiting for the answer', () => {
  it.each<[string, string, () => void]>([
    ['a filter in the address', `#filters=${encodeListFilter(and(FIREWALL_OFF))}`, () => {}],
    ['a sort in the address', '#sort=securityStatus.firewallEnabled.asc', () => {}],
    ['show= in the address', '#show=security', () => {}],
    ['a saved column', '', () => save(['firewallEnabled'])],
    ['a saved sort', '', () => save([], { key: 'securityStatus.firewallEnabled', dir: 'asc' })],
  ])('the list waits for the answer only when the address or the saved columns name a fact: %s', async (_name, hash, prepare) => {
    prepare();
    const answer = deferred();
    answerFacts = () => answer.promise;
    open(hash);
    await settle();
    expect(queries).toHaveLength(0);
    expect(screen.queryByTestId(`${LIST}-state-unreadable`)).toBeNull();
    await act(async () => answer.resolve(json(facts())));
    await rows();
    await settle();
    expect(includes()).toEqual([['securityStatus']]);
  });

  it('a page number in the link survives the wait', async () => {
    const answer = deferred();
    answerFacts = () => answer.promise;
    serveDeviceList(fetchMock, (query) => { queries.push(query); return { rows: [summary(1, valuesOf(query))], total: 500 }; }, (url) => (url === '/devices/query/fields' ? answerFacts() : undefined));
    open('#show=security&page=3');
    await settle();
    await act(async () => answer.resolve(json(facts())));
    await rows();
    expect(queries.map((query) => query.page)).toEqual([3]);
    expect(window.location.hash).toMatch(/page=3/);
  });

  it('an answer that never comes: the list loads without the column after a while, and keeps it saved', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    save(['firewallEnabled']);
    answerFacts = () => new Promise<Response>(() => {});
    open();
    await act(async () => { vi.advanceTimersByTime(FACTS_WAIT_MS - 500); });
    expect(queries).toHaveLength(0);
    await act(async () => { vi.advanceTimersByTime(1_000); });
    await rows();
    expect(includes()).toEqual([[]]);
    expect(header('Firewall')).toBeNull();
    expect(savedVisible('firewallEnabled')).toBe(true);
  });

  it('an answer that comes late, after the person changed the columns: their choice stays, and the saved column is back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    save(['firewallEnabled']);
    const answer = deferred();
    answerFacts = () => answer.promise;
    open();
    await act(async () => { vi.advanceTimersByTime(FACTS_WAIT_MS + 100); });
    await rows();
    openChooser();
    tick('status');
    tick('site');
    expect(savedVisible('firewallEnabled')).toBe(true);
    await act(async () => answer.resolve(json(facts())));
    await waitFor(() => expect(screen.getAllByText('security true').length).toBeGreaterThan(0));
    expect([header('Status'), header('Site'), header('Firewall')].map(Boolean)).toEqual([false, true, true]);
    expect(['status', 'site', 'firewallEnabled'].map(savedVisible)).toEqual([false, true, true]);
    expect(includes()).toEqual([[], ['securityStatus']]);
  });

  const FIREWALL_SORT = 'sort=securityStatus.firewallEnabled.asc';
  it('a sort in the link outlives a slow answer: other rows first, then its order', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answer = deferred();
    answerFacts = () => answer.promise;
    open(`#${FIREWALL_SORT}`, { defaultSort: { key: 'lastSeen', dir: 'desc' } });
    await act(async () => { vi.advanceTimersByTime(FACTS_WAIT_MS + 100); });
    await rows();
    // Meanwhile the list's own order, not none.
    expect(queries.map((query) => query.sort?.key)).toEqual(['lastSeen']);
    expect(includes()).toEqual([[]]);
    expect(window.location.hash).toContain(FIREWALL_SORT);
    await act(async () => answer.resolve(json(facts())));
    await waitFor(() => expect(queries).toHaveLength(2));
    expect(queries[1]).toMatchObject({ sort: { key: 'securityStatus.firewallEnabled', dir: 'asc' }, include: [{ name: 'securityStatus', args: {} }] });
  });

  it('a sort in the link leaves the address once the slow read has failed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answer = deferred();
    answerFacts = () => answer.promise;
    open(`#${FIREWALL_SORT}`);
    await act(async () => { vi.advanceTimersByTime(FACTS_WAIT_MS + 100); });
    await rows();
    await act(async () => answer.resolve(json({}, 500)));
    await waitFor(() => expect(window.location.hash).not.toContain('sort=securityStatus'));
    expect(queries).toHaveLength(1);
  });

  it('a sort in the link outlives a second try on another page, which holds nothing back', async () => {
    answerFacts = () => json({}, 500);
    window.history.replaceState(null, '', '/elsewhere');
    render(<DeviceListView listId={LIST_ID} context={{ scope: 'all' }} handlers={{}} messagingEnabled={false} />);
    await rows();
    await settle();
    cleanup();
    queries.length = 0;
    const answer = deferred();
    answerFacts = () => answer.promise;
    open(`#${FIREWALL_SORT}`);
    await rows();
    expect(queries.map((query) => query.sort)).toEqual([undefined]);
    await act(async () => answer.resolve(json(facts())));
    await waitFor(() => expect(queries.at(-1)!.sort?.key).toBe('securityStatus.firewallEnabled'));
  });

  it('a filter in the link holds the list when nothing answers in time, and loads it when the answer comes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answer = deferred();
    answerFacts = () => answer.promise;
    open(`#filters=${encodeListFilter(and(FIREWALL_OFF))}`);
    await act(async () => { vi.advanceTimersByTime(FACTS_WAIT_MS + 100); });
    expect(await screen.findByTestId(`${LIST}-state-unreadable`)).toBeInTheDocument();
    expect(queries).toHaveLength(0);
    await act(async () => answer.resolve(json(facts())));
    await rows();
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({ filter: and(FIREWALL_OFF), include: [{ name: 'securityStatus', args: {} }] });
  });

  it('a file asked for while the answer is out is made without the facts, and says so', async () => {
    answerFacts = () => new Promise<Response>(() => {});
    open();
    await rows();
    act(() => {
      window.history.replaceState(null, '', '/devices#show=security');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(header('Firewall')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    fireEvent.click(await screen.findByTestId(`${LIST}-export-matching`));
    await waitFor(() => expect(exports).toHaveLength(1));
    expect(exports[0]!.query).not.toHaveProperty('waitsForFacts');
    expect(exports[0]).not.toHaveProperty('projectionColumns');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('Firewall') })));
  });

  it('a late answer that changes nothing on the list reads nothing again', async () => {
    const answer = deferred();
    answerFacts = () => answer.promise;
    open('', { handlers: { reboot: vi.fn() } });
    await rows();
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select host-1' })[0]!);
    await act(async () => answer.resolve(json(facts())));
    await settle();
    expect(queries).toHaveLength(1);
    expect(screen.getAllByRole('checkbox', { name: 'Select host-1' })[0]).toBeChecked();
  });
});

describe('a server that does not know the family', () => {
  it('a link with a fact the server does not know holds the list and keeps the filter', async () => {
    answerFacts = NO_ENDPOINT;
    open(`#filters=${encodeListFilter(and(WINDOWS, FIREWALL_OFF))}`);
    expect(await screen.findByTestId(`${LIST}-state-unreadable`)).toBeInTheDocument();
    expect(queries).toHaveLength(0);
    expect(screen.getByTestId('filter-chip-osType')).toBeInTheDocument();
    expect(screen.getByTestId('filter-chip-securityStatus.firewallEnabled')).toHaveTextContent('Unknown field: securityStatus.firewallEnabled');
    expect(screen.getByTestId('device-filter-reasons')).toHaveTextContent('Unknown field: Firewall');
    expect(decodeListFilter(new URLSearchParams(window.location.hash.slice(1)).get('filters')!)).toEqual(and(WINDOWS, FIREWALL_OFF));

    fireEvent.click(screen.getByTestId('filter-chip-remove-securityStatus.firewallEnabled'));
    await rows();
    expect(queries[0]!.filter).toEqual(and(WINDOWS));
  });

  it('a saved column of an unknown family is kept', async () => {
    save(['firewallEnabled'], { key: 'securityStatus.firewallEnabled', dir: 'asc' });
    answerFacts = () => json(facts({ onedrive: LIST_ONLY }));
    open();
    await rows();
    await settle();
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toHaveProperty('include');
    expect(queries[0]).not.toHaveProperty('sort');
    openChooser();
    tick('site');
    expect(savedVisible('firewallEnabled')).toBe(true);
    cleanup();

    forgetDeviceFacts();
    answerFacts = () => json(facts());
    open();
    await rows();
    expect(header('Firewall')).toBeInTheDocument();
    expect(queries.at(-1)).toMatchObject({ include: [{ name: 'securityStatus', args: {} }], sort: { key: 'securityStatus.firewallEnabled', dir: 'asc' } });
  });
});

describe('show=', () => {
  it('show=<family> switches the default columns on and saves nothing', async () => {
    open('#show=security');
    await rows();
    expect(header('Firewall')).toBeInTheDocument();
    expect(header('Admin accounts')).toBeNull();
    expect(saved()).toBeNull();
    fireEvent.click(screen.getByTestId('quick-add-servers'));
    await waitFor(() => expect(queries.length).toBeGreaterThan(1));
    // A copied link works.
    expect(window.location.hash).toContain('show=security');
  });

  it('a column of the visit that the person hid stays hidden when the list is refreshed', async () => {
    const props: DeviceListViewProps = { listId: LIST_ID, context: { scope: 'all' }, handlers: {}, messagingEnabled: false, defaultColumns: ['hostname', 'status'] };
    window.history.replaceState(null, '', '/devices#show=security,onedrive');
    const { rerender } = render(<DeviceListView {...props} refreshKey={0} />);
    await rows();
    openChooser();
    tick('firewallEnabled');
    await waitFor(() => expect(header('Firewall')).toBeNull());
    queries.length = 0;
    rerender(<DeviceListView {...props} refreshKey={1} />);
    await waitFor(() => expect(queries.length).toBeGreaterThan(0));
    await rows();
    expect([header('Firewall'), header('OneDrive sign-in')].map(Boolean)).toEqual([false, true]);
    expect(includes().at(-1)).toEqual(['onedrive']);
  });

  it('is read under the prefix of the list, takes several families, and ignores a name it does not know', async () => {
    open('#show=security&x.show=onedrive,printers', { hashPrefix: 'x' });
    await rows();
    expect([header('OneDrive sign-in'), header('Firewall')].map(Boolean)).toEqual([true, false]);
    cleanup();
    open('#show=onedrive,security');
    await rows();
    expect([header('OneDrive sign-in'), header('Firewall')].map(Boolean)).toEqual([true, true]);
  });
});

describe('class All', () => {
  it("a sort by the page's own family waits in the address for the server's word on class All", async () => {
    const answer = deferred();
    answerFacts = () => answer.promise;
    open('#class=all&sort=securityStatus.firewallEnabled.asc', { ownFacts: 'security' });
    await rows();
    expect(queries.map((query) => query.sort)).toEqual([undefined]);
    await act(async () => answer.resolve(json(facts(undefined, { classAllSort: true }))));
    await waitFor(() => expect(queries.at(-1)!.sort?.key).toBe('securityStatus.firewallEnabled'));
  });

  const sortButton = () => within(header('Firewall')!).queryByRole('button');
  it('class All: fact sorts follow limits.classAllSort', async () => {
    open('#class=all&show=security&sort=securityStatus.firewallEnabled.asc');
    await rows();
    await settle();
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toHaveProperty('sort');
    expect(window.location.hash).not.toContain('sort=securityStatus');
    expect(sortButton()).toBeNull();
    cleanup();

    forgetDeviceFacts();
    queries.length = 0;
    answerFacts = () => json(facts(undefined, { classAllSort: true }));
    open('#class=all&show=security&sort=securityStatus.firewallEnabled.asc');
    await rows();
    expect(queries).toHaveLength(1);
    expect(queries[0]!.sort).toEqual({ key: 'securityStatus.firewallEnabled', dir: 'asc' });
    expect(sortButton()).not.toBeNull();
  });

  it('a row that is no agent has no fact, not "Not reported"', async () => {
    serveDeviceList(fetchMock, (query) => ({ rows: [summary(1, { class: 'network', ...valuesOf(query) })], total: 1 }), (url) => (url === '/devices/query/fields' ? answerFacts() : undefined));
    open('#class=all&show=security');
    await rows();
    expect(header('Firewall')).toBeInTheDocument();
    expect(screen.queryByText('security true')).toBeNull();
  });
});

describe('a page with columns, fields and filters of its own', () => {
  const include = [{ name: 'securityStatus', args: {} }];
  const pageColumn: ListColumn<DeviceRow> = { id: 'firewallEnabled', label: 'Page firewall', cell: () => 'page cell', exportProjection: { projection: 'securityStatus', field: 'firewallEnabled' } };

  it('a page that passes the same column or field itself wins, and nothing is listed twice', async () => {
    open('', {
      ownFacts: 'security',
      include,
      extraColumns: [pageColumn],
      defaultColumns: ['hostname', 'firewallEnabled'],
      filterFields: [{ key: 'securityStatus.firewallEnabled', label: 'Page firewall filter', category: 'computed', type: 'boolean', operators: ['equals'] }],
    });
    await rows();
    await settle();
    expect(includes()).toEqual([['securityStatus']]);
    expect(screen.getAllByText('page cell').length).toBeGreaterThan(0);
    openChooser();
    expect(screen.getAllByTestId(`${LIST}-columns-option-firewallEnabled`).map((el) => el.textContent)).toEqual([expect.stringContaining('Page firewall')]);
    expect(screen.getAllByTestId(`${LIST}-columns-option-adminAccounts`)).toHaveLength(1);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    openAddFilter();
    expect(screen.getAllByTestId('filter-add-field-securityStatus.firewallEnabled').map((el) => el.textContent)).toEqual(['Page firewall filter']);
  });

  it("the page's own family works without an answer and never waits for one", async () => {
    answerFacts = () => new Promise<Response>(() => {});
    open(`#filters=${encodeListFilter(and(FIREWALL_OFF))}&sort=securityStatus.adminAccounts.desc`, { ownFacts: 'security', agentOnly: true, defaultColumns: ['hostname', 'firewallEnabled'] });
    await rows();
    expect(includes()).toEqual([['securityStatus']]);
    expect(queries[0]!.sort).toEqual({ key: 'securityStatus.adminAccounts', dir: 'desc' });
    expect(screen.getAllByText('security true').length).toBeGreaterThan(0);
    // The Devices page of such a server does not know the filter.
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
  });

  it('a page that reads the projection keeps taking links with its facts from an older server', async () => {
    answerFacts = NO_ENDPOINT;
    open(`#filters=${encodeListFilter(and(FIREWALL_OFF))}&sort=securityStatus.firewallEnabled.asc`, { include });
    await rows();
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({ filter: and(FIREWALL_OFF), include, sort: { key: 'securityStatus.firewallEnabled' } });
  });

  const operatorsOf = async (field: string) => {
    openAddFilter();
    fireEvent.click(screen.getByTestId(`filter-add-field-${field}`));
    // A number starts with a value, so it is applied at once; its chip opens the editor.
    fireEvent.click(await screen.findByTestId(`filter-chip-${field}`));
    return [...(await screen.findByRole('combobox', { name: i18n.t('common:filterBar.operator', { field: 'Library drift' }) })).querySelectorAll('option')].map((option) => option.value);
  };
  it('newOperators are offered only when the server names the family', async () => {
    answerFacts = NO_ENDPOINT;
    open('', { ownFacts: 'onedrive' });
    await rows();
    await settle();
    expect(await operatorsOf('onedrive.driftCount')).not.toContain('isNull');
    cleanup();
    forgetDeviceFacts();
    answerFacts = () => json(facts());
    open('', { ownFacts: 'onedrive' });
    await rows();
    await settle();
    expect(await operatorsOf('onedrive.driftCount')).toContain('isNull');
  });
});

describe('Open in Devices', () => {
  const link = () => screen.queryByTestId(`${LIST}-open-in-devices`);
  const hashOf = () => new URLSearchParams(link()!.getAttribute('href')!.split('#')[1]);

  it('"Open in Devices" is hidden while the page\'s filter names a fact the server did not offer', async () => {
    const preset = { filter: and(SIGNED_IN), label: 'Signed in' };
    const include = [{ name: 'onedrive', args: {} }];
    answerFacts = () => json(facts({ security: LIST_ONLY }));
    open('', { preset, include });
    await rows();
    await settle();
    expect(link()).toBeNull();
    cleanup();
    forgetDeviceFacts();
    answerFacts = () => json(facts());
    open('', { preset, include });
    await rows();
    await waitFor(() => expect(link()).toBeInTheDocument());
    expect(decodeListFilter(hashOf().get('filters')!)).toEqual(and(SIGNED_IN));
    expect(hashOf().get('show')).toBeNull();
  });

  it('is hidden too while the person\'s filter names one', async () => {
    answerFacts = NO_ENDPOINT;
    open(`#filters=${encodeListFilter(and(FIREWALL_OFF))}`, { preset: { filter: and(WINDOWS), label: 'Windows' }, include: [{ name: 'securityStatus', args: {} }] });
    await rows();
    await settle();
    expect(link()).toBeNull();
  });

  it.each<[string, string, Partial<DeviceListViewProps>, string[]]>([
    ['a group the address names', `#group=${uuid(7)}`, { ownFacts: 'security', agentOnly: true }, [uuid(7)]],
    ['several groups the address names', `#group=${uuid(7)},${uuid(8)}`, { ownFacts: 'security', agentOnly: true }, [uuid(7), uuid(8)]],
    ['the groups the page is fixed to', '', { ownFacts: 'security', scopeGroupIds: [uuid(9)] }, [uuid(9)]],
    ['a group on a page with a filter of its own', `#group=${uuid(7)}`, { preset: { filter: and(WINDOWS), label: 'Windows' } }, [uuid(7)]],
    ['the fixed groups of a page with a filter of its own', '', { preset: { filter: and(WINDOWS), label: 'Windows' }, scopeGroupIds: [uuid(8), uuid(9)] }, [uuid(8), uuid(9)]],
  ])('leads to no more devices than the list shows: %s', async (_name, hash, props, groupIds) => {
    open(hash, props);
    await rows();
    await waitFor(() => expect(link()).toBeInTheDocument());
    expect(queries.at(-1)!.scope.groupIds).toEqual(groupIds);
    const target = link()!.getAttribute('href')!.replace('/devices', '');
    cleanup();
    queries.length = 0;
    // What the Devices page asks for when the link is followed.
    open(target);
    await rows();
    expect(queries[0]!.scope.groupIds).toEqual(groupIds);
  });

  it('a page about a family carries its filters, class=agent and show=<family>', async () => {
    open(`#filters=${encodeListFilter(and(FIREWALL_OFF))}&q=web`, { ownFacts: 'security', agentOnly: true });
    await rows();
    await waitFor(() => expect(link()).toBeInTheDocument());
    expect([hashOf().get('class'), hashOf().get('show'), hashOf().get('q')]).toEqual(['agent', 'security', 'web']);
    expect(decodeListFilter(hashOf().get('filters')!)).toEqual(and(FIREWALL_OFF));
  });
});

describe('lists without facts', () => {
  it.each<[string, Partial<DeviceListViewProps>]>([
    ['static rows', { staticRows: [summary(1)] as DeviceRow[] }],
    ['quarantined devices', { include: [{ name: 'quarantine', args: {} }] }],
    ['a review list', { include: [{ name: 'admission', args: { groupId: uuid(9) } }] }],
  ])('a list of static rows, quarantined devices and review lists offer no facts: %s', async (_name, props) => {
    open('#show=security', props);
    await rows();
    await settle();
    expect(factReads()).toBe(0);
    expect(header('Firewall')).toBeNull();
    openChooser();
    expect(option('firewallEnabled')).toBeNull();
    expect(includes().flat().filter((name) => name === 'securityStatus')).toEqual([]);
  });
});

describe('a group under review', () => {
  it('shows no facts while its review list is open, and the visit\'s columns again after it', async () => {
    const group = uuid(9);
    const inGroup = and({ field: 'groupId', operator: 'equals', value: group });
    const answered = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/groups/execution-verdicts') return json({ data: [{ groupId: group, execution: { source: 'admissions', fields: ['hostname'], memberCount: 1, admitted: 1, proposed: 0, removalProposed: 0 } }] });
      if (url.startsWith(`/groups/${group}/admissions`)) return json({ data: [], nextCursor: null, groupRevision: 1, counts: { admitted: 1, proposed: 0, removalProposed: 0, dismissed: 0, pinnedUnmatched: 0 } });
      return answered(url, init);
    });
    const go = (hash: string) => act(() => {
      window.history.replaceState(null, '', `/devices${hash}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    open('#show=security', { groupReview: true, toolbarOptions: { groups: [{ id: group, orgId: uuid(1), name: 'Laptops', type: 'dynamic', deviceCount: 1 }] } as never });
    await waitFor(() => expect(header('Firewall')).toBeInTheDocument());

    go(`#show=security&filters=${encodeListFilter(inGroup)}`);
    await waitFor(() => expect(includes().at(-1)).toEqual(['admission']));
    await waitFor(() => expect(header('Firewall')).toBeNull());
    openAddFilter();
    expect(screen.queryByTestId('filter-add-field-securityStatus.firewallEnabled')).toBeNull();

    go('#show=security');
    await waitFor(() => expect(header('Firewall')).toBeInTheDocument());
    await waitFor(() => expect(includes().at(-1)).toEqual(['securityStatus']));
  });
});

describe('the file and the group', () => {
  const exportMatching = async () => {
    fireEvent.click(await screen.findByTestId(`${LIST}-export`));
    fireEvent.click(await screen.findByTestId(`${LIST}-export-matching`));
    await waitFor(() => expect(exports).toHaveLength(1));
  };

  it('the export has the facts shown and names their projection, also for rows read before the column', async () => {
    open();
    await rows();
    await settle();
    openChooser();
    tick('firewallEnabled');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await exportMatching();
    expect(exports[0]!.projectionColumns).toEqual([{ header: 'Firewall', projection: 'securityStatus', field: 'firewallEnabled' }]);
    expect(exports[0]!.query.include).toEqual([{ name: 'securityStatus', args: {} }]);
  });

  it('columns above the server\'s limit are left out of the file and named', async () => {
    answerFacts = () => json(facts(undefined, { exportProjectionColumns: 1 }));
    open('#show=security,onedrive');
    await rows();
    await exportMatching();
    expect(exports[0]!.projectionColumns?.map((col) => col.header)).toEqual(['Firewall']);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('OneDrive sign-in') })));
  });

  const saveButton = async () => {
    await rows();
    await settle();
    if (!screen.queryByTestId('device-group-menu')) fireEvent.click(screen.getByTestId('device-group-menu-button'));
    return screen.findByTestId('device-group-menu-save-as-group');
  };
  it('a fact the list has no field for is saved in a group only when the server takes it in rules', async () => {
    const hash = `#filters=${encodeListFilter(and(WINDOWS, { operator: 'OR', conditions: [{ field: 'securityStatus.antivirusStatus', operator: 'equals', value: 'unprotected' }] }))}`;
    open(hash);
    expect(await saveButton()).toBeDisabled();
    expect(await saveButton()).toHaveAttribute('title', i18n.t('devices:deviceGroupMenu.saveAsGroupPageFields'));
    expect(queries).toHaveLength(1);
    cleanup();
    forgetDeviceFacts();
    answerFacts = () => json(facts({ security: { list: true, group: true } }));
    open(hash);
    expect(await saveButton()).toBeEnabled();
  });
  it('a fact field of the page\'s own is judged the same way', async () => {
    const props: Partial<DeviceListViewProps> = {
      include: [{ name: 'securityStatus', args: {} }],
      filterFields: [{ key: 'securityStatus.firewallEnabled', label: 'Page firewall filter', category: 'computed', type: 'boolean', operators: ['equals'] }],
    };
    const hash = `#filters=${encodeListFilter(and(FIREWALL_OFF))}`;
    open(hash, props);
    expect(await saveButton()).toBeDisabled();
    cleanup();
    forgetDeviceFacts();
    answerFacts = () => json(facts({ security: { list: true, group: true } }));
    open(hash, props);
    expect(await saveButton()).toBeEnabled();
  });
  const own = { ownFacts: 'onedrive', preset: { filter: and(SIGNED_IN), label: 'Signed in' } } as const;
  it('a fact is saved in a group only when the server takes the family in rules, the page\'s own filter too', async () => {
    const hash = `#filters=${encodeListFilter(and(FIREWALL_OFF))}`;
    open(hash, own);
    expect(await saveButton()).toBeDisabled();
    cleanup();
    forgetDeviceFacts();
    answerFacts = () => json(facts({ security: { list: true, group: true }, onedrive: LIST_ONLY }));
    open(hash, own);
    expect(await saveButton()).toBeDisabled();
    expect(await saveButton()).toHaveAttribute('title', expect.stringContaining('Signed in'));
    cleanup();
    forgetDeviceFacts();
    answerFacts = () => json(facts({ security: { list: true, group: true }, onedrive: { list: true, group: true } }));
    open(hash, own);
    expect(await saveButton()).toBeEnabled();
  });
});
