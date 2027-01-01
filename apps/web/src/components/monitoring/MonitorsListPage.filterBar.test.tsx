// The Monitors list under its filter bar (#14893), with the real organization store.
import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import { showToast } from '../shared/Toast';
import MonitorsListPage from './MonitorsListPage';

const auth = vi.hoisted(() => ({ permissions: [] as Array<{ resource: string; action: string }>, partnerWide: true }));
vi.mock('../../stores/auth', () => {
  const state = () => ({ user: { permissions: auth.permissions, canManagePartnerWide: auth.partnerWide } });
  const useAuthStore = Object.assign((sel: (s: ReturnType<typeof state>) => unknown) => sel(state()), { getState: state });
  return { fetchWithAuth: vi.fn(), useAuthStore, registerOrgIdProvider: vi.fn(), waitForPendingRefresh: vi.fn() };
});
vi.mock('../../hooks/useMlFeatureFlags', () => ({ useMlFeatureFlags: () => ({ isDisabled: () => false }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./BuiltInAlertRules', () => ({ default: () => null }));
vi.mock('./LifecycleDefaultsCard', () => ({ default: () => null }));
vi.mock('./RecommendedMonitors', () => ({ default: () => null }));
vi.mock('./conversion/ConversionLedger', () => ({ default: () => null }));
vi.mock('./conversion/PendingPoliciesList', () => ({ default: () => <div data-testid="pending-policies" /> }));
vi.mock('./LegacyRulesTable', () => ({ default: () => null }));
vi.mock('./conversion/ConversionPendingBanner', () => ({
  default: (p: { onReview: () => void }) => <button data-testid="banner" onClick={p.onReview} />,
}));

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ORG_C = '33333333-3333-4333-8333-333333333333';
const ORGS = [{ id: ORG_A, name: 'Northwind' }, { id: ORG_B, name: 'Contoso' }, { id: ORG_C, name: 'Fabrikam' }];
const EDITOR = [{ resource: 'alerts', action: 'write' }];

type Row = { id: string; name: string; kind: string; severity: string; enabled: boolean; orgId: string | null; partnerId: string | null; builtinKey?: string; attachmentCount?: number };
const DISK: Row = { id: 'disk', name: 'Volume full', kind: 'disk', severity: 'high', enabled: true, orgId: ORG_A, partnerId: null, attachmentCount: 2 };
const OFFLINE: Row = { id: 'offline', name: 'Not reachable', kind: 'offline', severity: 'critical', enabled: true, orgId: null, partnerId: 'p', builtinKey: 'k' };
const LOAD: Row = { id: 'load', name: 'Busy server', kind: 'cpu', severity: 'low', enabled: false, orgId: ORG_B, partnerId: null };
let rows: Row[] = [];

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const isRead = (url: string, init?: RequestInit) => url.split('?')[0] === '/monitor-definitions' && !init?.method;
const reads = () => fetchMock.mock.calls.filter(([url, init]) => isRead(String(url), init)).length;

const where = (field: string, operator: string, value: unknown) => ({ field, operator, value }) as FilterCondition;
const group = (operator: 'AND' | 'OR', ...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator, conditions });
const filters = (...conditions: FilterConditionGroup['conditions']) => `filters=${encodeListFilter(group('AND', ...conditions))}`;
const HIGH = where('severity', 'equals', 'high');
const CRITICAL = where('severity', 'equals', 'critical');
const ENABLED = where('enabled', 'equals', true);

const openHash = (hash: string) => act(() => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
const inHash = () => parseListHash(window.location.hash);
const shown = () => screen.queryAllByTestId(/^monitors-list-table-row-/).map((r) => r.getAttribute('data-testid')!.replace('monitors-list-table-row-', ''));
const table = () => within(screen.getByTestId('monitors-list-table'));
const open = async (hash = '') => {
  window.location.hash = hash;
  const view = render(<MonitorsListPage />);
  await screen.findByTestId('monitors-filter');
  await waitFor(() => expect(screen.queryByTestId('monitors-list-state-loading')).toBeNull());
  return view;
};
const search = (text: string) => fireEvent.change(screen.getByTestId('monitors-filter-search'), { target: { value: text } });
const addField = (key: string) => {
  fireEvent.click(screen.getByTestId('monitors-filter-add'));
  fireEvent.click(screen.getByTestId(`monitors-filter-field-${key}`));
};
const tick = (id: string) => fireEvent.click(screen.getByTestId(`monitors-list-table-select-${id}`));

/** `afterEach` takes it away. */
const onPhone = () =>
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
/** Holds the requests that `which` picks; each is answered by hand, in the order asked. */
const hold = (which: (url: string, init?: RequestInit) => boolean) => {
  const waiting: Array<{ url: string; init?: RequestInit; answer(response: Response): Promise<void>; fail(): Promise<void> }> = [];
  const others = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((url, init) => {
    if (!which(String(url), init)) return others(url, init);
    return new Promise<Response>((resolve, reject) => {
      waiting.push({
        url: String(url), init,
        answer: (response) => act(async () => resolve(response)),
        fail: () => act(async () => reject(new Error('offline'))),
      });
    });
  });
  return waiting;
};
const isPatch = (_url: string, init?: RequestInit) => init?.method === 'PATCH';
const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([url, init]) => [url, init?.body]);

const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
beforeEach(() => {
  // The strip measures itself; without a width it folds all but one view into More.
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 60 });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 2000 });
  vi.clearAllMocks();
  window.localStorage.clear();
  window.location.hash = '';
  auth.permissions = EDITOR;
  auth.partnerWide = true;
  rows = [DISK, OFFLINE, LOAD];
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: ORGS as never, organizationsLoaded: true, organizationsFailure: null });
  fetchMock.mockImplementation(async (url, init) => {
    if (isRead(String(url), init)) return json({ data: rows });
    const id = String(url).split('/')[2];
    if (init?.method === 'PATCH') rows = rows.map((r) => (r.id === id ? { ...r, ...JSON.parse(String(init.body)) } : r));
    return json({ data: [] });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (width) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', width);
  Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
});

describe('links open the rows they name', () => {
  it.each([
    ['no hash', '', ['disk', 'offline', 'load']],
    ['the #lifecycle anchor', '#lifecycle', ['disk', 'offline', 'load']],
    ['severity', `#${filters(HIGH)}`, ['disk']],
    ['several severities', `#${filters(where('severity', 'in', ['high', 'critical']))}`, ['disk', 'offline']],
    ['not a severity', `#${filters(where('severity', 'notEquals', 'high'))}`, ['offline', 'load']],
    ['none of several severities', `#${filters(where('severity', 'notIn', ['high', 'low']))}`, ['offline']],
    ['kind', `#${filters(where('kind', 'in', ['cpu']))}`, ['load']],
    ['partner-wide', `#${filters(where('owner', 'in', ['partner']))}`, ['offline']],
    ['an organization', `#${filters(where('owner', 'equals', ORG_B))}`, ['load']],
    ['disabled', `#${filters(where('enabled', 'equals', false))}`, ['load']],
    ['any of', `#filters=${encodeListFilter(group('OR', HIGH, where('enabled', 'equals', false)))}`, ['disk', 'load']],
    ['a group in a group', `#${filters(ENABLED, group('OR', HIGH, where('kind', 'equals', 'cpu')))}`, ['disk']],
    ['a search', '#q=volume', ['disk']],
    ['a filter with a search', `#${filters(ENABLED)}&q=reach`, ['offline']],
    ['a sort', '#sort=severity.asc', ['load', 'disk', 'offline']],
  ])('%s', async (_name, hash, ids) => {
    await open(hash);
    await waitFor(() => expect(shown()).toEqual(ids));
  });

  it('a page and a size', async () => {
    rows = Array.from({ length: 30 }, (_, i) => ({ ...DISK, id: `r${i}` }));
    await open('#page=2&size=25');
    await waitFor(() => expect(shown()).toEqual(['r25', 'r26', 'r27', 'r28', 'r29']));
  });

  it('one link after another, and the same one again', async () => {
    await open(`#${filters(HIGH)}`);
    expect(shown()).toEqual(['disk']);
    openHash(`#${filters(CRITICAL)}`);
    expect(shown()).toEqual(['offline']);
    openHash(`#${filters(CRITICAL)}`);
    expect(shown()).toEqual(['offline']);
    openHash('');
    expect(shown()).toEqual(['disk', 'offline', 'load']);
  });

  it('a filter that cannot be read holds the list and says so, and Clear lets it go', async () => {
    await open('#filters=garbage&q=volume');
    expect(await screen.findByTestId('monitors-list-state-unreadable')).toBeInTheDocument();
    expect(shown()).toEqual([]);
    expect(screen.getByTestId('monitors-filter-unreadable')).toBeInTheDocument();
    expect(window.location.hash).toContain('filters=garbage');
    fireEvent.click(screen.getByTestId('monitors-filter-clear'));
    expect(shown()).toEqual(['disk', 'offline', 'load']);
  });

  it.each([
    ['an unknown severity', where('severity', 'equals', 'urgent'), 'The Monitors list cannot be filtered by this'],
    ['an unknown field', where('hostname', 'equals', 'a'), 'The Monitors list cannot be filtered by this'],
    ['a condition with no value', where('kind', 'in', []), 'This condition has no value'],
  ])('%s holds the list, keeps its chip and says why, also beside a good condition', async (_name, bad, reason) => {
    await open(`#${filters(HIGH, bad)}`);
    expect(await screen.findByTestId('monitors-list-state-unreadable')).toBeInTheDocument();
    expect(shown()).toEqual([]);
    expect(screen.getAllByTestId(`monitors-filter-chip-${bad.field}`).length).toBeGreaterThan(0);
    expect(screen.getByTestId('monitors-filter-reasons')).toHaveTextContent(reason);
    expect(screen.queryByTestId('monitors-list-bulk')).toBeNull();
  });
});

describe('what the bar offers', () => {
  const editorOf = (key: string) => screen.getByTestId(`monitors-filter-chip-${key}-apply`).closest('[role="dialog"]') as HTMLElement;

  it('names the fields in the words of the columns, and the quick filters', async () => {
    await open();
    fireEvent.click(screen.getByTestId('monitors-filter-add'));
    const menu = within(screen.getByTestId('monitors-filter-fields'));
    for (const [key, label] of [['severity', 'Severity'], ['kind', 'Kind'], ['owner', 'Owner'], ['enabled', 'Enabled']]) {
      expect(menu.getByTestId(`monitors-filter-field-${key}`)).toHaveTextContent(label!);
    }
    for (const name of ['Critical', 'High', 'Disabled']) expect(screen.getAllByRole('button', { name }).length).toBeGreaterThan(0);
  });

  it('a quick filter sets the rows and goes off again, and one severity takes the place of the other', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Critical' }));
    expect(shown()).toEqual(['offline']);
    fireEvent.click(screen.getByRole('button', { name: 'High' }));
    expect(shown()).toEqual(['disk']);
    expect(inHash().filter).toEqual(group('AND', HIGH));
    fireEvent.click(screen.getByRole('button', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: 'Disabled' }));
    expect(shown()).toEqual(['load']);
  });

  it.each([['kind', 'cpu', ['load']], ['owner', ORG_A, ['disk']]])('adding a %s waits for a choice', async (key, value, ids) => {
    await open();
    addField(key);
    expect(shown()).toEqual(['disk', 'offline', 'load']);
    expect(inHash().filter).toBeNull();
    const editor = within(editorOf(key));
    const select = editor.queryByTestId('value-multi-add');
    if (select) fireEvent.change(select, { target: { value } });
    else fireEvent.click(editor.getByLabelText('Northwind'));
    fireEvent.click(screen.getByTestId(`monitors-filter-chip-${key}-apply`));
    expect(shown()).toEqual(ids);
    expect(inHash().filter).toEqual(group('AND', where(key, 'in', [value])));
  });

  it.each([
    ['severity', where('severity', 'in', ['high'])],
    ['kind', where('kind', 'notIn', ['cpu'])],
    ['owner', where('owner', 'in', ['partner', ORG_C])],
    ['enabled', where('enabled', 'equals', 'true')],
  ])('opening the editor of %s changes nothing', async (field, condition) => {
    await open(`#${filters(condition)}`);
    const before = window.location.hash;
    fireEvent.click(screen.getByTestId(`monitors-filter-chip-${field}`));
    await screen.findByTestId(`monitors-filter-chip-${field}-apply`);
    expect(window.location.hash).toBe(before);
  });

  const ownerChoices = () => {
    addField('owner');
    return editorOf('owner').textContent!;
  };

  it('offers the owners of the rows by name, never an id, and none that owns no row', async () => {
    await open();
    const choices = ownerChoices();
    for (const name of ['Partner-wide', 'Northwind', 'Contoso']) expect(choices).toContain(name);
    expect(choices).not.toContain('Fabrikam');
    expect(choices).not.toContain(ORG_A);
  });

  it('with one organization chosen offers that one and partner-wide', async () => {
    rows = [DISK, OFFLINE];
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false });
    await open();
    const choices = ownerChoices();
    expect(choices).toContain('Northwind');
    expect(choices).toContain('Partner-wide');
    expect(choices).not.toContain('Contoso');
  });

  it('names the owners once the header has read the organizations', async () => {
    useOrgStore.setState({ organizations: [], organizationsLoaded: false });
    await open(`#${filters(where('owner', 'equals', ORG_B))}`);
    const chip = () => screen.getByTestId('monitors-filter-chip-owner');
    expect(chip()).toHaveTextContent('Organization not known');
    expect(chip()).not.toHaveTextContent(ORG_B);
    expect(shown()).toEqual(['load']);
    const others = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) =>
      String(url).startsWith('/orgs/organizations') ? json({ data: ORGS, pagination: { page: 1, limit: 100, total: 3 } }) : others(url, init));
    await act(() => useOrgStore.getState().fetchOrganizations());
    expect(chip()).toHaveTextContent('Contoso');
  });

  it('names an organization that owns no row, before and after the rows arrive', async () => {
    let answer = (_: Response) => {};
    fetchMock.mockImplementation((url, init) => (isRead(String(url), init) ? new Promise<Response>((resolve) => { answer = resolve; }) : Promise.resolve(json({ data: [] }))));
    window.location.hash = `#${filters(where('owner', 'in', [ORG_B, ORG_C]))}`;
    render(<MonitorsListPage />);
    const chip = await screen.findByTestId('monitors-filter-chip-owner');
    expect(chip).toHaveTextContent('Contoso');
    expect(chip).toHaveTextContent('Fabrikam');
    await act(async () => answer(json({ data: rows })));
    expect(shown()).toEqual(['load']);
    expect(chip).toHaveTextContent('Fabrikam');
  });

  it('names an organization whose id the link writes in capitals, and offers it once', async () => {
    const id = 'abcdefab-1111-4111-8111-111111111111';
    useOrgStore.setState({ organizations: [{ id, name: 'Woodgrove' }] as never });
    rows = [{ ...DISK, orgId: id }];
    await open(`#${filters(where('owner', 'in', [id.toUpperCase()]))}`);
    expect(shown()).toEqual(['disk']);
    expect(screen.getByTestId('monitors-filter-chip-owner')).toHaveTextContent('Woodgrove');
    fireEvent.click(screen.getByTestId('monitors-filter-chip-owner'));
    expect(within(await waitFor(() => editorOf('owner'))).getAllByLabelText('Woodgrove')).toHaveLength(1);
  });

  it('keeps typed text when the permissions arrive', async () => {
    auth.permissions = [];
    const view = await open();
    const box = screen.getByTestId('monitors-filter-search');
    fireEvent.change(box, { target: { value: 'volume' } });
    auth.permissions = EDITOR;
    view.rerender(<MonitorsListPage />);
    expect(screen.getByTestId('monitors-filter-search')).toBe(box);
    expect(box).toHaveValue('volume');
    expect(shown()).toEqual(['disk']);
  });

  it('is one Filters button on a phone', async () => {
    onPhone();
    await open(`#${filters(HIGH)}`);
    expect(screen.getByTestId('monitors-filter-filters')).toHaveTextContent('1');
    expect(screen.queryByTestId('monitors-filter-add')).toBeNull();
  });
});

describe('the search', () => {
  it.each([
    ['the name', 'volume', ['disk']],
    ['the kind as the row reads', 'offline', ['offline']],
    ['the severity', 'critical', ['offline']],
    ['where it is deployed', '2 configuration policies', ['disk']],
    ['the organization', 'contoso', ['load']],
    ['partner-wide', 'partner-wide', ['offline']],
    ['the built-in badge', 'built-in', ['offline']],
  ])('looks in %s', async (_name, text, ids) => {
    await open();
    search(text);
    expect(shown()).toEqual(ids);
    expect(inHash().search).toBe(text);
  });

  describe('by organization, before its name is known', () => {
    const noNames = () => useOrgStore.setState({ organizations: [], organizationsLoaded: false, organizationsFailure: null });
    const cold = async (hash: string) => {
      noNames();
      window.location.hash = hash;
      render(<MonitorsListPage />);
      await waitFor(() => expect(reads()).toBe(1));
      await act(async () => {});
    };

    it('waits for the names, then shows the rows', async () => {
      const names = hold((url) => url.startsWith('/orgs/organizations'));
      await cold('#q=contoso');
      expect(screen.queryByTestId('monitors-list-state-no-match')).toBeNull();
      expect(await screen.findByTestId('monitors-list-state-loading')).toBeInTheDocument();
      act(() => { void useOrgStore.getState().fetchOrganizations(); });
      expect(screen.queryByTestId('monitors-list-state-no-match')).toBeNull();
      await names[0]!.answer(json({ data: ORGS, pagination: { page: 1, limit: 100, total: 3 } }));
      await waitFor(() => expect(shown()).toEqual(['load']));
      expect(screen.queryByTestId('monitors-list-no-org-names')).toBeNull();
    });

    it('says when the names cannot be read, and searches the rest', async () => {
      const names = hold((url) => url.startsWith('/orgs/organizations'));
      await cold('#q=volume');
      act(() => { void useOrgStore.getState().fetchOrganizations(); });
      await names[0]!.answer(json({ error: 'x' }, 500));
      await waitFor(() => expect(shown()).toEqual(['disk']));
      expect(screen.getByTestId('monitors-list-no-org-names')).toHaveTextContent('Organization names are not available');
      search('');
      expect(screen.queryByTestId('monitors-list-no-org-names')).toBeNull();
      expect(shown()).toEqual(['disk', 'offline', 'load']);
    });

    it('the bar with the line below it fills the row, and takes a line of its own before it gets too narrow', async () => {
      useOrgStore.setState({ organizations: [], organizationsLoaded: false, organizationsFailure: 'failed' });
      await open('#q=volume');
      const bar = screen.getByTestId('monitors-filter');
      const line = screen.getByTestId('monitors-list-no-org-names');
      expect(bar.nextElementSibling).toBe(line);
      // The row lays out this box, not the bar in it: it sizes as `FilterBar` does by itself.
      expect(bar.parentElement).toHaveClass('min-w-0', 'flex-1', 'basis-3xl');
      expect(bar.parentElement).not.toHaveClass('flex');
    });

    it('waits also for text typed meanwhile, and not at all without a search', async () => {
      await cold('');
      await waitFor(() => expect(shown()).toEqual(['disk', 'offline', 'load']));
      search('contoso');
      expect(screen.queryByTestId('monitors-list-state-no-match')).toBeNull();
      expect(shown()).toEqual([]);
      act(() => useOrgStore.setState({ organizations: ORGS as never, organizationsLoaded: true }));
      expect(shown()).toEqual(['load']);
    });
  });

  it('that finds nothing offers Clear, also alone', async () => {
    await open();
    search('teapot');
    expect(screen.queryByTestId('monitors-list-empty')).toBeNull();
    fireEvent.click(await screen.findByTestId('monitors-list-state-clear-filters'));
    expect(shown()).toEqual(['disk', 'offline', 'load']);
    expect(screen.getByTestId('monitors-filter-search')).toHaveValue('');
  });
});

describe('the two views', () => {
  it('both keep filter, search, sort and page, there and back', async () => {
    rows = Array.from({ length: 30 }, (_, i) => ({ ...DISK, id: `r${i}`, name: `Volume ${String(i).padStart(2, '0')}` }));
    await open(`#${filters(HIGH)}&q=volume&sort=name.desc&page=2&size=25`);
    const before = inHash();
    const ids = shown();
    expect(ids).toEqual(['r4', 'r3', 'r2', 'r1', 'r0']);
    openHashByPress('needs-conversion');
    expect(await screen.findByTestId('pending-policies')).toBeInTheDocument();
    expect(window.location.hash).toMatch(/^#needs-conversion&/);
    expect(inHash()).toEqual(before);
    openHashByPress('all');
    expect(shown()).toEqual(ids);
    expect(inHash()).toEqual(before);
  });

  it('the banner opens the other view with the list kept', async () => {
    await open('#q=volume');
    act(() => { fireEvent.click(screen.getByTestId('banner')); window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(screen.getByTestId('pending-policies')).toBeInTheDocument();
    expect(inHash().search).toBe('volume');
  });

  it.each([
    ['#needs-conversion', null],
    ['#needs-conversion&size=50', null],
    [`#needs-conversion&${filters(HIGH)}&q=volume&sort=name.asc&page=2&size=25`, ['disk']],
  ])('%s opens Needs conversion, with its list one press away', async (hash, ids) => {
    window.location.hash = hash;
    render(<MonitorsListPage />);
    expect(await screen.findByTestId('pending-policies')).toBeInTheDocument();
    // The list names its page size, as it always did.
    expect(window.location.hash.replace('&size=50', '')).toBe(hash.replace('&size=50', ''));
    openHashByPress('all');
    await waitFor(() => expect(shown()).toEqual(ids ?? ['disk', 'offline', 'load']));
  });

  it('is a tab strip whose panel is named by its tab', async () => {
    await open();
    const tab = screen.getByRole('tab', { name: 'All monitors' });
    expect(tab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: 'All monitors' })).toHaveAttribute('id', tab.getAttribute('aria-controls'));
    openHashByPress('needs-conversion');
    expect(await screen.findByRole('tabpanel', { name: 'Needs conversion' })).toContainElement(screen.getByTestId('pending-policies'));
  });
});
function openHashByPress(view: string) {
  act(() => { fireEvent.click(screen.getByTestId(`monitors-list-view-${view}`)); window.dispatchEvent(new HashChangeEvent('hashchange')); });
}

/** Switching off a monitor that is attached to a policy asks first. */
const confirmOff = () => {
  const confirm = screen.queryByTestId('monitors-list-disable-confirm');
  if (confirm) fireEvent.click(confirm);
};

describe('a switch that takes its row out of the filter', () => {
  const press = (id: string) => {
    const el = table().getByTestId(`monitors-list-enabled-${id}`);
    el.focus();
    fireEvent.click(el);
    confirmOff();
  };

  it('names the monitor, and focus goes to the row that took its place', async () => {
    await open(`#${filters(ENABLED)}`);
    press('disk');
    await waitFor(() => expect(shown()).toEqual(['offline']));
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Volume full is now disabled and no longer matches the filter' });
    expect(screen.getByTestId('monitors-list-table-row-offline')).toContainElement(document.activeElement as HTMLElement);
  });

  it('the last row: focus goes to Clear', async () => {
    await open(`#${filters(where('enabled', 'equals', false))}`);
    press('load');
    await screen.findByTestId('monitors-list-state-no-match');
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Busy server is now enabled and no longer matches the filter' });
    await waitFor(() => expect(screen.getByTestId('monitors-list-state-clear-filters')).toHaveFocus());
  });

  it('on the phone cards: focus goes to the next card', async () => {
    await open(`#${filters(ENABLED)}`);
    const cards = () => within(screen.getByTestId('monitors-list-cards'));
    const el = cards().getByTestId('monitors-list-enabled-disk');
    el.focus();
    fireEvent.click(el);
    confirmOff();
    await waitFor(() => expect(shown()).toEqual(['offline']));
    await waitFor(() => expect(cards().getByTestId('monitors-list-enabled-offline')).toHaveFocus());
  });

  const pressCard = (id: string) => {
    const el = within(screen.getByTestId('monitors-list-cards')).getByTestId(`monitors-list-enabled-${id}`);
    el.focus();
    fireEvent.click(el);
    confirmOff();
  };

  it('on the phone cards: passes a switch that cannot be used', async () => {
    auth.partnerWide = false;
    rows = [DISK, OFFLINE, { ...LOAD, enabled: true }];
    await open(`#${filters(ENABLED)}`);
    pressCard('disk');
    await waitFor(() => expect(shown()).toEqual(['offline', 'load']));
    await waitFor(() => expect(within(screen.getByTestId('monitors-list-cards')).getByTestId('monitors-list-enabled-load')).toHaveFocus());
  });

  it('on the phone cards: the only row of the last page leaves focus on the Filters button', async () => {
    onPhone();
    rows = Array.from({ length: 26 }, (_, i) => ({ ...DISK, id: `r${i}` }));
    await open(`#${filters(ENABLED)}&page=2&size=25`);
    expect(shown()).toEqual(['r25']);
    pressCard('r25');
    await waitFor(() => expect(shown()).toHaveLength(25));
    await waitFor(() => expect(screen.getByTestId('monitors-filter-filters')).toHaveFocus());
  });

  it('leaves focus where the user put it meanwhile', async () => {
    await open(`#${filters(ENABLED)}`);
    press('disk');
    screen.getByTestId('monitors-filter-search').focus();
    await waitFor(() => expect(shown()).toEqual(['offline']));
    await waitFor(() => expect(screen.getByTestId('monitors-filter-search')).toHaveFocus());
  });

  it('says that the row was switched when it stays, and not when the write is refused', async () => {
    await open(`#${filters(HIGH)}`);
    press('disk');
    await waitFor(() => expect(reads()).toBe(2));
    expect(showToast).toHaveBeenCalledExactlyOnceWith({ type: 'success', message: expect.stringMatching(/^Monitor .+ disabled$/) });
    vi.mocked(showToast).mockClear();
    openHash(`#${filters(where('enabled', 'equals', false))}`);
    fetchMock.mockImplementation(async (url, init) => (isRead(String(url), init) ? json({ data: rows }) : json({ error: 'no' }, 403)));
    press('load');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(shown()).toContain('load');
  });

  it('the read after the write fails: focus goes to Retry', async () => {
    await open(`#${filters(ENABLED)}`);
    const next = hold(isRead);
    press('disk');
    await waitFor(() => expect(next).toHaveLength(1));
    await next[0]!.answer(json({ error: 'x' }, 500));
    expect(screen.getByTestId('monitors-list-state-retry')).toHaveFocus();
  });

  it('the read after the write is refused: focus goes to the open view', async () => {
    await open(`#${filters(ENABLED)}`);
    const next = hold(isRead);
    press('disk');
    await waitFor(() => expect(next).toHaveLength(1));
    await next[0]!.answer(json({ error: 'x' }, 403));
    expect(screen.getByTestId('monitors-list-state-forbidden')).toBeInTheDocument();
    expect(screen.getByTestId('monitors-list-view-all')).toHaveFocus();
  });

  it('takes one press at a time, until the row shows what was written', async () => {
    await open();
    const writes = hold(isPatch);
    const next = hold(isRead);
    const el = table().getByTestId('monitors-list-enabled-disk');
    press('disk');
    expect(el).toBeDisabled();
    fireEvent.click(el);
    expect(table().getByTestId('monitors-list-enabled-offline')).toBeEnabled();
    await writes[0]!.answer(json({ data: {} }));
    // Written, but the row still shows the old value.
    expect(el).toBeDisabled();
    fireEvent.click(el);
    await next[0]!.answer(json({ data: [{ ...DISK, enabled: false }, OFFLINE, LOAD] }));
    expect(el).toBeEnabled();
    expect(el).toHaveAttribute('aria-checked', 'false');
    expect(patches()).toEqual([['/monitor-definitions/disk', '{"enabled":false}']]);
    fireEvent.click(el);
    expect(patches()[1]).toEqual(['/monitor-definitions/disk', '{"enabled":true}']);
  });

  it('takes a press again after a refused write, with focus where it was', async () => {
    await open();
    const writes = hold(isPatch);
    press('disk');
    const el = table().getByTestId('monitors-list-enabled-disk');
    // What a browser does to a focused control that becomes disabled.
    el.blur();
    await writes[0]!.answer(json({ error: 'no' }, 403));
    expect(el).toBeEnabled();
    expect(el).toHaveFocus();
  });

  it('two switches pressed quickly on the phone cards: both are written, and focus goes to the row that is left', async () => {
    rows = [DISK, OFFLINE, { ...LOAD, enabled: true }];
    await open(`#${filters(ENABLED)}`);
    const writes = hold(isPatch);
    pressCard('disk');
    pressCard('offline');
    rows = [{ ...DISK, enabled: false }, OFFLINE, { ...LOAD, enabled: true }];
    const next = hold(isRead);
    await writes[0]!.answer(json({ data: {} }));
    await writes[1]!.answer(json({ data: {} }));
    // The first read began before the second write: it is not what the list shows.
    await next[0]!.answer(json({ data: rows }));
    expect(within(screen.getByTestId('monitors-list-cards')).getByTestId('monitors-list-enabled-offline')).toBeDisabled();
    await next[1]!.answer(json({ data: rows.map((row) => (row.id === 'offline' ? { ...row, enabled: false } : row)) }));
    expect(shown()).toEqual(['load']);
    expect(patches().map(([url]) => url)).toEqual(['/monitor-definitions/disk', '/monitor-definitions/offline']);
    await waitFor(() => expect(within(screen.getByTestId('monitors-list-cards')).getByTestId('monitors-list-enabled-load')).toHaveFocus());
  });

  it('an answer that comes after the filter changed is told by the filter of now', async () => {
    await open(`#${filters(ENABLED)}`);
    const writes = hold(isPatch);
    press('disk');
    openHash(`#${filters(HIGH)}`);
    await writes[0]!.answer(json({ data: {} }));
    // The row stays under this filter.
    expect(showToast).toHaveBeenCalledExactlyOnceWith({ type: 'success', message: expect.stringMatching(/^Monitor .+ disabled$/) });
    vi.mocked(showToast).mockClear();
    openHash('');
    press('offline');
    openHash(`#${filters(ENABLED)}`);
    await writes[1]!.answer(json({ data: {} }));
    expect(showToast).toHaveBeenCalledExactlyOnceWith({ type: 'success', message: 'Not reachable is now disabled and no longer matches the filter' });
  });

  it('writes to the row pressed, also when a read has moved the rows', async () => {
    await open();
    rows = [LOAD, OFFLINE, DISK];
    press('disk');
    await waitFor(() => expect(shown()).toEqual(['load', 'offline', 'disk']));
    press('load');
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([url, init]) => [url, init?.body])).toEqual([
      ['/monitor-definitions/disk', '{"enabled":false}'], ['/monitor-definitions/load', '{"enabled":true}'],
    ]));
  });
});

describe('ticked rows and open questions', () => {
  it('a filter or a search unticks, a sort and a page do not', async () => {
    rows = Array.from({ length: 30 }, (_, i) => ({ ...DISK, id: `r${i}` }));
    await open('#size=25');
    tick('r0');
    openHash('#size=25&page=2');
    expect(screen.getByTestId('monitors-list-bulk')).toBeInTheDocument();
    openHash('#size=25&sort=name.desc');
    expect(screen.getByTestId('monitors-list-bulk')).toBeInTheDocument();
    search('volume');
    expect(screen.queryByTestId('monitors-list-bulk')).toBeNull();
    tick('r0');
    fireEvent.click(screen.getByRole('button', { name: 'High' }));
    expect(screen.queryByTestId('monitors-list-bulk')).toBeNull();
  });

  it.each(['disable', 'delete'])('the question of %s closes when the list becomes another one', async (action) => {
    const ask = async () => {
      tick('disk');
      fireEvent.click(screen.getByTestId(`monitors-list-bulk-action-${action}`));
      await screen.findByTestId(`monitors-list-${action}-dialog`);
    };
    const gone = () => waitFor(() => expect(screen.queryByTestId(`monitors-list-${action}-dialog`)).toBeNull());
    await open();
    await ask();
    openHash('#q=volume');
    await gone();
    await ask();
    openHash('#needs-conversion&q=volume');
    await gone();
    openHash('#q=volume');
    await ask();
    act(() => useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false }));
    await gone();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method && init.method !== 'GET')).toBe(false);
  });

  it('the question of the switch closes when the list becomes another one', async () => {
    await open();
    fireEvent.click(table().getByTestId('monitors-list-enabled-disk'));
    await screen.findByTestId('monitors-list-disable-dialog');
    openHash('#q=volume');
    await waitFor(() => expect(screen.queryByTestId('monitors-list-disable-dialog')).toBeNull());
    expect(patches()).toEqual([]);
  });

  it('a sort leaves the question open', async () => {
    await open();
    tick('disk');
    fireEvent.click(screen.getByTestId('monitors-list-bulk-action-disable'));
    await screen.findByTestId('monitors-list-disable-dialog');
    openHash('#sort=name.asc');
    expect(screen.getByTestId('monitors-list-disable-dialog')).toBeInTheDocument();
  });
});

describe('another organization', () => {
  const inOrg = (id: string) => useOrgStore.setState({ currentOrgId: id, allOrgs: false });
  const byOrg = () => {
    const others = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (!isRead(String(url), init)) return others(url, init);
      return json({ data: rows.filter((row) => row.orgId === null || String(url).endsWith(row.orgId)) });
    });
  };

  it.each([
    ['a switch', () => { fireEvent.click(table().getByTestId('monitors-list-enabled-disk')); confirmOff(); }, 'PATCH'],
    ['a bulk action', () => { tick('disk'); fireEvent.click(screen.getByTestId('monitors-list-bulk-action-enable')); }, 'POST'],
  ])('the answer to %s pressed before does not bring the old rows back', async (_name, act1, method) => {
    inOrg(ORG_A);
    byOrg();
    await open(`#${filters(ENABLED)}`);
    const writes = hold((_url, init) => init?.method === method);
    act1();
    await waitFor(() => expect(writes).toHaveLength(1));
    act(() => inOrg(ORG_B));
    openHash('');
    await waitFor(() => expect(shown()).toEqual(['offline', 'load']));
    const before = reads();
    vi.mocked(showToast).mockClear();
    openHash(`#${filters(ENABLED)}`);
    await writes[0]!.answer(json({ data: {}, total: 1, succeeded: 1, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, results: [] }));
    await act(async () => {});
    expect(reads()).toBe(before);
    expect(shown()).toEqual(['offline']);
    // The monitor is of a list that is not on screen, so no filter is named.
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/no longer matches/) }));
  });

  it('keeps what means the same there', async () => {
    await open(`#${filters(HIGH, where('owner', 'equals', ORG_A))}&q=volume&sort=name.asc&size=25`);
    expect(parseListHash(orgSwitchKeptHash()!)).toMatchObject({ filter: group('AND', HIGH), search: 'volume', sort: { key: 'name', dir: 'asc' }, page: 1, pageSize: 25 });
  });

  it('gives the kept hash up when the page goes', async () => {
    const view = await open('#q=volume');
    view.unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });
});

describe('a read under a filter', () => {
  it('that fails keeps the bar and the filter, and Retry shows the rows of it', async () => {
    fetchMock.mockImplementation(async () => json({ error: 'x' }, 500));
    await open(`#${filters(HIGH)}`);
    expect(await screen.findByTestId('monitors-list-state-error')).toBeInTheDocument();
    expect(screen.getByTestId('monitors-filter-chip-severity')).toBeInTheDocument();
    fetchMock.mockImplementation(async () => json({ data: rows }));
    fireEvent.click(within(screen.getByTestId('monitors-list-state-error')).getByRole('button'));
    await waitFor(() => expect(shown()).toEqual(['disk']));
    expect(screen.queryByTestId('monitors-list-state-error')).toBeNull();
  });

  it.each([
    ['no list', { data: null }], ['nothing', null], ['another shape', { data: { items: [] } }],
  ])('answered with %s is an error, not an empty list', async (_name, body) => {
    fetchMock.mockImplementation(async () => json(body));
    await open();
    expect(await screen.findByTestId('monitors-list-state-error')).toHaveTextContent('Failed to load monitors');
    expect(screen.queryByTestId('monitors-list-empty')).toBeNull();
  });

  it('that fails after the rows were there: Retry keeps the error until an answer comes', async () => {
    await open();
    const next = hold(isRead);
    fireEvent.click(table().getByTestId('monitors-list-enabled-disk'));
    confirmOff();
    await waitFor(() => expect(next).toHaveLength(1));
    await next[0]!.answer(json({ error: 'x' }, 500));
    fireEvent.click(screen.getByTestId('monitors-list-state-retry'));
    expect(next).toHaveLength(2);
    expect(screen.getByTestId('monitors-list-state-error')).toBeInTheDocument();
    expect(shown()).toEqual([]);
    await next[1]!.answer(json({ data: rows }));
    expect(shown()).toEqual(['disk', 'offline', 'load']);
  });

  it('that failed for one organization is not shown for the next', async () => {
    fetchMock.mockImplementation(async () => json({ error: 'x' }, 500));
    await open();
    await screen.findByTestId('monitors-list-state-error');
    const next = hold(isRead);
    act(() => useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false }));
    expect(screen.queryByTestId('monitors-list-state-error')).toBeNull();
    await next[0]!.answer(json({ data: rows }));
    expect(shown()).toEqual(['disk', 'offline', 'load']);
  });

  it('that is refused says so, shows no row, and keeps the filter in the address', async () => {
    fetchMock.mockImplementation(async () => json({ error: 'x' }, 403));
    window.location.hash = `#${filters(HIGH)}&q=volume`;
    render(<MonitorsListPage />);
    expect(await screen.findByTestId('monitors-list-state-forbidden')).toBeInTheDocument();
    expect(shown()).toEqual([]);
    expect(screen.queryByTestId('monitors-list-state-no-match')).toBeNull();
    expect(inHash()).toMatchObject({ filter: group('AND', HIGH), search: 'volume' });
  });
});
