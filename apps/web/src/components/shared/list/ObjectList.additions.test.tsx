// What the network asset pages need of the shared list (#15691): each addition
// is off until a page asks for it.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FilterConditionGroup } from '@breeze/shared';
import { StrictMode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import type { FilterSupport } from '../filter/types';
import { useListFilterHash, type ListFilterHashState } from '../filter/useListFilterHash';
import { ObjectList, type ListToolbarApi, type ObjectListProps } from './ObjectList';
import type { ListColumn, ListQueryState, ObjectAction, Page } from './types';
import { encodeListFilter, parseListHash } from './useListHashState';

vi.mock('../Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

interface Fruit {
  id: string;
  name: string;
  kind: 'apple' | 'rock';
  weight: number | null;
}
type Query = ListQueryState;
type Props = ObjectListProps<Fruit, Query>;

const fruits = (count: number, from = 0, kind: Fruit['kind'] = 'apple'): Fruit[] =>
  Array.from({ length: count }, (_, i) => ({ id: `f${from + i}`, name: `Fruit ${from + i}`, kind, weight: from + i }));

const COLUMNS: ListColumn<Fruit>[] = [
  { id: 'name', label: 'Name', cell: (row) => row.name, sortKey: 'name', exportValue: (row) => row.name, locked: true, card: 'title' },
  { id: 'kind', label: 'Kind', cell: (row) => row.kind, sortKey: 'kind', exportValue: (row) => row.kind },
  { id: 'weight', label: 'Weight', cell: (row) => row.weight, sortKey: 'weight', exportValue: (row) => row.weight },
];
const KNOWN = new Set(['name', 'kind', 'weight']);

const kindIs = (value: string) =>
  ({ operator: 'AND', conditions: [{ field: 'kind', operator: 'equals', value }] }) as unknown as FilterConditionGroup;
const ROCK = kindIs('rock');
const APPLE = kindIs('apple');
const supports = (): FilterSupport => ({ ok: true });

interface Call {
  query: Query;
  resolve(page: Page<Fruit>): void;
}

function serverSource(takes: (group: FilterConditionGroup) => FilterSupport = supports) {
  const calls: Call[] = [];
  const source = {
    kind: 'server' as const,
    supports: takes,
    toServerQuery: (state: ListQueryState): Query => state,
    load: vi.fn((query: Query) => new Promise<Page<Fruit>>((resolve) => calls.push({ query, resolve }))),
  };
  return { source, calls, last: () => calls[calls.length - 1]! };
}

const matches = (row: Fruit, state: ListQueryState) => {
  const first = state.filter?.conditions[0];
  return (!first || !('field' in first) || row.kind === first.value) && row.name.includes(state.search);
};
const staticSource = (rows: Fruit[], more: { whole?: boolean; loading?: boolean } = {}) => ({ kind: 'static' as const, rows, supports, matches, ...more });

function action(overrides: Partial<ObjectAction<Fruit, Query>> & { id: string }): ObjectAction<Fruit, Query> {
  return {
    label: overrides.id,
    appliesTo: () => true,
    appliesToFacts: () => true,
    run: vi.fn().mockResolvedValue(undefined),
    surfaces: ['row', 'bulk'],
    ...overrides,
  };
}

function propsWith(overrides: Partial<Props> = {}): Props {
  return {
    listId: 'fruit',
    label: 'Fruit',
    object: 'fruits',
    columns: COLUMNS,
    defaultColumns: ['name', 'kind', 'weight'],
    source: serverSource().source,
    getRowId: (row) => row.id,
    getRowLabel: (row) => row.name,
    getRowFacts: () => ({ class: 'network', status: 'online', orgId: 'org-a', siteId: null, decommissioned: false }),
    testId: 'fruit-list',
    ...overrides,
  };
}

function renderList(overrides: Partial<Props> = {}) {
  const props = propsWith(overrides);
  return { ...render(<ObjectList {...props} />), props };
}

async function settle(call: Call, page: Page<Fruit>) {
  await act(async () => {
    call.resolve(page);
    await Promise.resolve();
  });
}

/** Longer than the list waits after a change of filter or search. */
const quiet = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 350)));
const open = (hash: string) => window.history.replaceState(null, '', `/fruit${hash}`);
const goTo = (hash: string) =>
  act(() => {
    open(hash);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
const table = () => screen.getByRole('table', { name: 'Fruit' });
const drawnIds = () => within(table()).getAllByTestId(/^fruit-list-table-row-/).map((tr) => tr.getAttribute('data-focus-row'));
const offer = () => screen.queryByTestId('fruit-list-select-all-matching');

beforeEach(() => {
  open('');
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ObjectList: a list that asks for none of the additions', () => {
  it('keeps its own filter and search in the address, its row menu, and reads an old sort name as no sort', async () => {
    open(`#sort=-host&filters=${encodeListFilter(ROCK)}&q=kiwi&page=2`);
    const { source, calls } = serverSource();
    let api!: ListToolbarApi;
    renderList({ source, actions: [action({ id: 'Peel' })], toolbar: (next) => ((api = next), null) });
    await quiet();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toMatchObject({ filter: ROCK, search: 'kiwi', page: 2, sort: null });
    await settle(calls[0]!, { rows: fruits(1), total: 51 });
    expect(screen.getAllByTestId('fruit-list-menu-f0')).toHaveLength(2);
    act(() => api.setSearch('fig'));
    expect(parseListHash(window.location.hash)).toMatchObject({ filter: ROCK, search: 'fig', page: 1 });
  });
});

describe('ObjectList: "all matching" without an action that takes it', () => {
  const show = async (actions: ObjectAction<Fruit, Query>[]) => {
    const { source, last } = serverSource();
    renderList({ source, actions });
    await settle(last(), { rows: fruits(50), total: 120 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('50');
  };

  it('is not offered when every bulk action takes ticked rows only', async () => {
    await show([action({ id: 'Peel', matching: false }), action({ id: 'Wash', matching: false }), action({ id: 'Open', surfaces: ['row'] })]);
    expect(offer()).toBeNull();
  });

  it('is offered when one bulk action accepts it', async () => {
    await show([action({ id: 'Peel', matching: false }), action({ id: 'Wash' })]);
    expect(offer()).toBeInTheDocument();
  });

  it('is not offered when the viewer may not use the one that accepts it', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'fruit', action: 'read' }] } } as never);
    await show([action({ id: 'Peel', matching: false }), action({ id: 'Wash', permission: 'fruit:write' })]);
    expect(offer()).toBeNull();
  });
});

describe('ObjectList: "all matching" of a list that has it counted', () => {
  it('stays offered, whatever its actions take', async () => {
    const { source, last } = serverSource();
    renderList({ source, actions: [action({ id: 'Peel', matching: false })], onMatchingPreflight: vi.fn().mockResolvedValue({}) });
    await settle(last(), { rows: fruits(50), total: 120 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    expect(offer()).toBeInTheDocument();
  });
});

describe('ObjectList: a static source that is whole on purpose', () => {
  it.each([
    ['says nothing about a long one', { whole: true } as const, 0],
    ['warns about a long one that does not say so', {}, 1],
    ['warns about a long one that says it is not whole', { whole: false }, 1],
  ])('%s', (_name, more, times) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderList({ source: staticSource(fruits(1500), more) });
    expect(screen.getByTestId('fruit-list-pager-range')).toHaveTextContent('1–50 of 1,500');
    expect(warn).toHaveBeenCalledTimes(times);
  });
});

describe('ObjectList: the row whose record is open', () => {
  it('is marked in the table and on its card, over the tint of a ticked row, and no other one is', () => {
    const { rerender, props } = renderList({ source: staticSource(fruits(3)), actions: [action({ id: 'Peel' })], isCurrentRow: (row) => row.id === 'f1' });
    const current = [screen.getByTestId('fruit-list-table-row-f1'), screen.getByTestId('fruit-list-cards-card-f1')];
    for (const row of current) expect(row).toHaveAttribute('aria-current', 'true');
    expect(document.querySelectorAll('[aria-current="true"]')).toHaveLength(2);
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f1'));
    expect(current[0]).toHaveClass('bg-primary/10', 'hover:bg-primary/15');
    expect(current[0]).toHaveAttribute('data-ticked');
    expect(current[0]!.className).not.toMatch(/primary\/5/);
    // The cell of the row menu stands over the scrolled cells: it stays opaque.
    expect(current[0]!.lastElementChild).toHaveClass('bg-card', 'from-primary/10');
    expect(current[1]!.firstElementChild).toHaveClass('bg-card', 'from-primary/10');

    rerender(<ObjectList {...props} isCurrentRow={() => false} />);
    expect(document.querySelectorAll('[aria-current="true"]')).toHaveLength(0);
  });
});

describe('ObjectList: the customer on a card', () => {
  it.each(['field', 'subtitle'] as const)('its name wraps as the %s, and no other value does', (card) => {
    renderList({
      source: staticSource(fruits(1)),
      columns: [
        { id: 'name', label: 'Name', cell: (r) => r.name, card: 'title' },
        { id: 'organization', label: 'Organization', cell: () => <span className="truncate">Orchard of the North</span>, card },
        { id: 'note', label: 'Note', cell: () => <span className="truncate">A note</span>, card: 'field' },
      ],
      defaultColumns: ['name', 'organization', 'note'],
    });
    const on = within(screen.getByTestId('fruit-list-cards-card-f0'));
    const wraps = (text: string) => on.getByText(text).closest('[class*=":whitespace-normal"]');
    expect(wraps('Orchard of the North')).not.toBeNull();
    expect(wraps('A note')).toBeNull();
  });
});

describe('ObjectList: renderRowActions', () => {
  const own = (row: Fruit) => <button type="button" data-testid={`own-${row.id}`}>{row.name} menu</button>;

  it('draws the page\'s own part at the end of the row and of the card, with no menu from the actions', async () => {
    const { source, last } = serverSource();
    renderList({ source, actions: [action({ id: 'Peel', primary: true }), action({ id: 'Wash' })], renderRowActions: own });
    await settle(last(), { rows: fruits(2), total: 2 });
    const row = screen.getByTestId('fruit-list-table-row-f1');
    expect(within(row.lastElementChild as HTMLElement).getByTestId('own-f1')).toBeInTheDocument();
    const card = screen.getByTestId('fruit-list-cards-card-f1');
    expect(within(within(card).getByTestId('fruit-list-cards-card-actions-f1')).getByTestId('own-f1')).toBeInTheDocument();
    expect(screen.queryByTestId('fruit-list-menu-f1')).toBeNull();
    expect(screen.queryByTestId('fruit-list-inline-Peel-f1')).toBeNull();
  });

  it('is drawn for a list with no actions, and leaves bulk actions alone', async () => {
    const { source, last } = serverSource();
    const peel = action({ id: 'Peel', surfaces: ['bulk'] });
    const view = renderList({ source, renderRowActions: own });
    await settle(last(), { rows: fruits(2), total: 2 });
    expect(screen.getAllByTestId('own-f0')).toHaveLength(2);
    view.rerender(<ObjectList {...view.props} actions={[peel]} />);
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f0'));
    fireEvent.click(screen.getByTestId('fruit-list-bulk-action-Peel'));
    await waitFor(() => expect(peel.run).toHaveBeenCalledWith(expect.objectContaining({ mode: 'ids', ids: ['f0'] }), [expect.objectContaining({ id: 'f0' })], expect.anything()));
  });

  it('a card draws no action bar for a row the page gives nothing', async () => {
    const { source, last } = serverSource();
    renderList({ source, renderRowActions: (row) => (row.id === 'f0' ? null : row.id === 'f2' ? false : own(row)) });
    await settle(last(), { rows: fruits(3), total: 3 });
    expect(screen.queryByTestId('fruit-list-cards-card-actions-f0')).toBeNull();
    expect(screen.queryByTestId('fruit-list-cards-card-actions-f2')).toBeNull();
    expect(screen.getByTestId('fruit-list-cards-card-actions-f1')).toBeInTheDocument();
  });
});

describe('ObjectList: onSortedRows', () => {
  const rows = [...fruits(60), ...fruits(2, 60, 'rock'), { id: 'blank', name: 'Fruit blank', kind: 'rock' as const, weight: null }];
  const idsOf = (list: Fruit[]) => list.map((row) => row.id);

  it('gives every filtered row in the order shown, again after a filter, search or sort, not after a page', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onSortedRows = vi.fn();
    let api!: ListToolbarApi;
    renderList({
      source: staticSource(rows),
      defaultSort: { key: 'weight', dir: 'desc' },
      onSortedRows,
      toolbar: (next) => ((api = next), null),
    });
    const lastIds = () => idsOf(onSortedRows.mock.lastCall![0] as Fruit[]);
    expect(lastIds()).toHaveLength(63);
    expect(lastIds().slice(0, 2)).toEqual(['f61', 'f60']);
    // Blanks last, as the list draws them.
    expect(lastIds().at(-1)).toBe('blank');
    expect(lastIds().slice(0, 50)).toEqual(drawnIds());

    let seen = onSortedRows.mock.calls.length;
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    expect(drawnIds()).toHaveLength(13);
    expect(onSortedRows).toHaveBeenCalledTimes(seen);

    fireEvent.click(screen.getByTestId('fruit-list-table-sort-weight'));
    expect(onSortedRows).toHaveBeenCalledTimes((seen += 1));
    expect(lastIds()[0]).toBe('f0');
    act(() => api.setFilter(ROCK));
    expect(onSortedRows).toHaveBeenCalledTimes((seen += 1));
    expect(lastIds()).toEqual(['f60', 'f61', 'blank']);
    act(() => api.setSearch('61'));
    expect(onSortedRows).toHaveBeenCalledTimes((seen += 1));
    expect(lastIds()).toEqual(['f61']);
  });

  it('a page that keeps the rows in state and builds its columns on every render does not loop', () => {
    const calls = vi.fn();
    const five = fruits(5);
    function Page() {
      const [sorted, setSorted] = useState<Fruit[]>([]);
      return (
        <>
          <output data-testid="count">{sorted.length}</output>
          <ObjectList
            {...propsWith({ columns: COLUMNS.map((c) => ({ ...c })), source: staticSource([...five]), defaultSort: { key: 'weight', dir: 'desc' } })}
            onSortedRows={(next) => {
              calls();
              setSorted(next);
            }}
          />
        </>
      );
    }
    render(<Page />);
    expect(screen.getByTestId('count')).toHaveTextContent('5');
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('gives the new rows when the source changes, and none while the filter is held', () => {
    const onSortedRows = vi.fn();
    const view = renderList({ source: staticSource(fruits(3)), onSortedRows });
    view.rerender(<ObjectList {...view.props} source={staticSource(fruits(2, 7))} />);
    expect(idsOf(onSortedRows.mock.lastCall![0])).toEqual(['f7', 'f8']);
    goTo('#filters=broken');
    expect(screen.getByTestId('fruit-list-state-unreadable')).toBeInTheDocument();
    expect(onSortedRows.mock.lastCall![0]).toEqual([]);
  });

  it('starts with the filter and order of the address, not with every row', () => {
    open(`#filters=${encodeListFilter(ROCK)}&sort=weight.desc`);
    const onSortedRows = vi.fn();
    renderList({ source: staticSource(rows), onSortedRows });
    expect(onSortedRows).toHaveBeenCalledTimes(1);
    expect(idsOf(onSortedRows.mock.calls[0]![0])).toEqual(['f61', 'f60', 'blank']);
  });

  it('gives none while the list shows an error or asks for an organization', () => {
    const onSortedRows = vi.fn();
    const view = renderList({ source: staticSource(fruits(3)), onSortedRows });
    expect(onSortedRows.mock.lastCall![0]).toHaveLength(3);
    const error = { kind: 'network' as const, message: 'down' };
    view.rerender(<ObjectList {...view.props} source={{ ...staticSource(fruits(3)), error }} />);
    expect(onSortedRows.mock.lastCall![0]).toEqual([]);
    view.rerender(<ObjectList {...view.props} />);
    expect(onSortedRows.mock.lastCall![0]).toHaveLength(3);
    view.rerender(<ObjectList {...view.props} requiresOrg />);
    expect(onSortedRows.mock.lastCall![0]).toEqual([]);
  });

  it('is not called for a server source', async () => {
    const onSortedRows = vi.fn();
    const { source, last } = serverSource();
    renderList({ source, onSortedRows });
    await settle(last(), { rows: fruits(2), total: 2 });
    expect(onSortedRows).not.toHaveBeenCalled();
  });
});

describe('ObjectList: legacySortKeys', () => {
  const legacySortKeys = { host: 'name' };

  it.each([
    ['#sort=-host', { key: 'name', dir: 'desc' }, 'sort=name.desc'],
    ['#sort=host', { key: 'name', dir: 'asc' }, 'sort=name.asc'],
  ])('%s: the first request carries the order, and the address is rewritten in place', async (hash, sort, written) => {
    open(hash);
    const entries = window.history.length;
    const { source, calls } = serverSource();
    renderList({ source, legacySortKeys, sortAllowed: (key) => KNOWN.has(key) });
    await quiet();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query.sort).toEqual(sort);
    expect(window.location.hash.slice(1).split('&')).toContain(written);
    expect(window.location.hash).not.toContain('host');
    expect(window.history.length).toBe(entries);
  });

  it('keeps a first segment with a site, the prefix and the page', async () => {
    open('#assets/site/s-1&assets.sort=-host&assets.page=2&keep=x');
    const { source, calls } = serverSource();
    renderList({ source, legacySortKeys, hashPrefix: 'assets' });
    await quiet();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toMatchObject({ sort: { key: 'name', dir: 'desc' }, page: 2 });
    const segments = window.location.hash.slice(1).split('&');
    expect(segments[0]).toBe('assets/site/s-1');
    expect(segments).toEqual(expect.arrayContaining(['assets.sort=name.desc', 'assets.page=2', 'keep=x']));
    expect(segments.some((s) => s.startsWith('sort='))).toBe(false);
  });

  it('an old name that is not in the map gives the starting order, in one request', async () => {
    open('#sort=-gone');
    const { source, calls } = serverSource();
    renderList({ source, legacySortKeys, defaultSort: { key: 'weight', dir: 'desc' }, sortAllowed: (key) => KNOWN.has(key) });
    await quiet();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query.sort).toEqual({ key: 'weight', dir: 'desc' });
    expect(window.location.hash).toContain('sort=weight.desc');
    expect(window.location.hash).not.toContain('gone');
  });

  it('Back to an old link rewrites it again', async () => {
    const { source, last } = serverSource();
    renderList({ source, legacySortKeys });
    await settle(last(), { rows: fruits(1), total: 1 });
    goTo('#sort=-host');
    expect(last().query.sort).toEqual({ key: 'name', dir: 'desc' });
    expect(window.location.hash).toContain('sort=name.desc');
    expect(window.location.hash).not.toContain('host');
  });

  it('reads an old filter key and an old sort in one link', async () => {
    open('#kind=rock&sort=-host');
    const { source, calls } = serverSource();
    const legacyFilterKeys = { kind: (v: string[]) => ({ field: 'kind', operator: 'equals' as const, value: v[0]! }) };
    renderList({ source, legacySortKeys, legacyFilterKeys });
    await quiet();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toMatchObject({ filter: ROCK, sort: { key: 'name', dir: 'desc' } });
  });
});

describe('ObjectList: a page that holds the filter and the search', () => {
  let page!: ListFilterHashState;
  let toolbarApi!: ListToolbarApi;

  function Page({ hashPrefix, pageSupports = supports, ...overrides }: Partial<Props> & { pageSupports?: typeof supports }) {
    page = useListFilterHash({ hashPrefix, supports: pageSupports });
    return <ObjectList {...propsWith({ hashPrefix, toolbar: (next) => ((toolbarApi = next), null), ...overrides })} filterState={page} />;
  }

  it('the first request carries the link\'s filter, search and page, and is the only one', async () => {
    open(`#assets/site/s-1&assets.filters=${encodeListFilter(ROCK)}&assets.q=kiwi&assets.page=2`);
    const { source, calls } = serverSource();
    render(<Page source={source} hashPrefix="assets" />);
    await quiet();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toMatchObject({ filter: ROCK, search: 'kiwi', page: 2 });
    expect(window.location.hash).toMatch(/^#assets\/site\/s-1&/);
    expect(parseListHash(window.location.hash, { hashPrefix: 'assets' })).toMatchObject({ filter: ROCK, search: 'kiwi', page: 2 });
  });

  it('a change by the page asks for its rows at page 1 in one request and clears the ticks', async () => {
    open('#page=2');
    const { source, calls, last } = serverSource();
    render(<Page source={source} actions={[action({ id: 'Peel' })]} />);
    await settle(last(), { rows: fruits(50), total: 120 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f0'));
    expect(toolbarApi.selection).toEqual({ mode: 'ids', rowIds: ['f0'] });
    const writes = vi.spyOn(window.history, 'replaceState');
    act(() => page.replace({ filter: ROCK, search: 'x' }));
    expect(writes).toHaveBeenCalledTimes(1);
    expect(toolbarApi.selection).toEqual({ mode: 'ids', rowIds: [] });
    expect(toolbarApi.rowsCurrent).toBe(false);
    await quiet();
    expect(calls).toHaveLength(2);
    expect(last().query).toMatchObject({ filter: ROCK, search: 'x', page: 1 });
    expect(parseListHash(window.location.hash)).toMatchObject({ filter: ROCK, search: 'x', page: 1 });
  });

  it.each<[string, () => void]>([
    ['replace', () => page.replace({ filter: ROCK, search: 'x' })],
    ['setFilter', () => page.setFilter(ROCK)],
    ['setSearch', () => page.setSearch('x')],
  ])('%s with what is already set still goes to page 1, as the address says', async (_name, change) => {
    open(`#filters=${encodeListFilter(ROCK)}&q=x&page=3`);
    const { source, calls, last } = serverSource();
    render(<Page source={source} />);
    await settle(last(), { rows: fruits(50), total: 220 });
    expect(last().query.page).toBe(3);
    act(change);
    expect(parseListHash(window.location.hash).page).toBe(1);
    await quiet();
    expect(calls).toHaveLength(2);
    expect(last().query).toMatchObject({ filter: ROCK, search: 'x', page: 1 });
  });

  it('works the same under StrictMode, which runs each effect twice', async () => {
    open(`#filters=${encodeListFilter(ROCK)}&sort=-host&page=2`);
    const { source, last } = serverSource();
    render(<StrictMode><Page source={source} legacySortKeys={{ host: 'name' }} /></StrictMode>);
    await settle(last(), { rows: fruits(50), total: 120 });
    expect(last().query).toMatchObject({ filter: ROCK, page: 2, sort: { key: 'name', dir: 'desc' } });
    act(() => page.replace({ filter: APPLE, search: '' }));
    await quiet();
    expect(last().query).toMatchObject({ filter: APPLE, page: 1, sort: { key: 'name', dir: 'desc' } });
  });

  it('a static source shows the rows of the page\'s filter, from page 1', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Page source={staticSource([...fruits(60), ...fruits(55, 60, 'rock')])} />);
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    act(() => page.setFilter(ROCK));
    expect(drawnIds()[0]).toBe('f60');
    expect(screen.getByTestId('fruit-list-pager-range')).toHaveTextContent('1–50 of 55');
    act(() => page.setSearch('Fruit 61'));
    expect(drawnIds()).toEqual(['f61']);
  });

  it('Back to a link with another filter and a page keeps that page', async () => {
    const { source, calls, last } = serverSource();
    render(<Page source={source} />);
    await settle(last(), { rows: fruits(50), total: 120 });
    goTo(`#filters=${encodeListFilter(ROCK)}&page=2`);
    await quiet();
    expect(calls).toHaveLength(2);
    expect(last().query).toMatchObject({ filter: ROCK, page: 2 });
    expect(parseListHash(window.location.hash).page).toBe(2);
    // A later change by the page still goes to page 1.
    await settle(last(), { rows: fruits(50), total: 120 });
    act(() => page.setFilter(APPLE));
    await quiet();
    expect(last().query).toMatchObject({ filter: APPLE, page: 1 });
  });

  it('a page turn, a sort and a page size leave the filter and search as they are', async () => {
    open(`#filters=${encodeListFilter(ROCK)}&q=x`);
    const { source, last } = serverSource();
    render(<Page source={source} />);
    await settle(last(), { rows: fruits(50), total: 120 });
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    expect(last().query).toMatchObject({ filter: ROCK, search: 'x', page: 2 });
    fireEvent.click(screen.getByTestId('fruit-list-table-sort-kind'));
    expect(last().query).toMatchObject({ filter: ROCK, search: 'x', page: 1, sort: { key: 'kind', dir: 'asc' } });
    expect(parseListHash(window.location.hash)).toMatchObject({ filter: ROCK, search: 'x' });
  });

  it('"Clear filters" with no match, and the toolbar, call the page\'s setters', async () => {
    const setters = { setFilter: vi.fn(), setSearch: vi.fn(), clearFilters: vi.fn(), replace: vi.fn() };
    const held: ListFilterHashState = { filter: ROCK, search: 'x', unreadable: false, held: false, ready: true, ...setters };
    open('#page=3');
    const { source, last } = serverSource();
    renderList({ source, filterState: held, toolbar: (next) => ((toolbarApi = next), null) });
    await settle(last(), { rows: [], total: 0 });
    const before = window.location.hash;
    // Nothing of the page's filter is written by the list.
    expect(before).not.toMatch(/filters=|q=/);
    fireEvent.click(screen.getByTestId('fruit-list-state-clear-filters'));
    expect(setters.clearFilters).toHaveBeenCalledTimes(1);
    act(() => toolbarApi.setFilter(APPLE, { stored: true }));
    act(() => toolbarApi.setSearch('y'));
    act(() => toolbarApi.clearFilters());
    expect(setters.setFilter).toHaveBeenCalledWith(APPLE, { stored: true });
    expect(setters.setSearch).toHaveBeenCalledWith('y');
    expect(setters.clearFilters).toHaveBeenCalledTimes(2);
    expect(window.location.hash).toBe(before);
    expect(toolbarApi).toMatchObject({ filter: ROCK, search: 'x' });
  });

  it('"Clear filters" also clears the class and groups the list holds itself', async () => {
    open(`#class=agent&group=g1&filters=${encodeListFilter(ROCK)}`);
    const { source, last } = serverSource();
    render(<Page source={source} />);
    await settle(last(), { rows: [], total: 0 });
    fireEvent.click(screen.getByTestId('fruit-list-state-clear-filters'));
    await quiet();
    expect(last().query).toMatchObject({ filter: null, search: '', cls: undefined, groupIds: undefined });
    expect(parseListHash(window.location.hash)).toMatchObject({ filter: null, cls: null, groupIds: [] });
  });

  it.each<[string, string, typeof supports]>([
    ['the page cannot send', `#filters=${encodeListFilter(ROCK)}`, () => ({ ok: false, unsupported: [{ path: [], reason: 'No' }] })],
    ['cannot be read', '#filters=broken', supports],
  ])('a filter that %s loads nothing and draws no rows and no checkboxes', async (_name, hash, pageSupports) => {
    open(hash);
    const { source } = serverSource();
    const view = render(<Page source={source} pageSupports={pageSupports} actions={[action({ id: 'Peel' })]} />);
    await quiet();
    expect(source.load).not.toHaveBeenCalled();
    expect(screen.getByTestId('fruit-list-state-unreadable')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(toolbarApi.held).toBe(true);
    // The link's own value stays until it is cleared.
    expect(window.location.hash).toContain(hash.slice(1));
    fireEvent.click(screen.getByTestId('fruit-list-state-clear-filters'));
    expect(source.load).toHaveBeenCalledTimes(1);
    expect(window.location.hash).not.toContain('filters=');
    view.unmount();
    open(hash);
    render(<Page source={staticSource(fruits(3))} pageSupports={pageSupports} />);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByTestId('fruit-list-state-unreadable')).toBeInTheDocument();
  });

  it('a filter only the source refuses holds the list too', async () => {
    open(`#filters=${encodeListFilter(ROCK)}`);
    const { source } = serverSource(() => ({ ok: false, unsupported: [{ path: [], reason: 'No' }] }));
    render(<Page source={source} />);
    await quiet();
    expect(source.load).not.toHaveBeenCalled();
    expect(screen.getByTestId('fruit-list-state-unreadable')).toBeInTheDocument();
  });

  it('asks for nothing, draws nothing and reports no rows until the page is ready, and keeps the link\'s page', async () => {
    const state = (over: Partial<ListFilterHashState>): ListFilterHashState => ({
      filter: null, search: '', unreadable: false, held: false, ready: false,
      setFilter: vi.fn(), setSearch: vi.fn(), clearFilters: vi.fn(), replace: vi.fn(), ...over,
    });
    open('#page=2');
    const { source, calls } = serverSource();
    const view = renderList({ source, filterState: state({}) });
    await quiet();
    expect(calls).toHaveLength(0);
    view.rerender(<ObjectList {...view.props} filterState={state({ ready: true, filter: ROCK })} />);
    await quiet();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toMatchObject({ filter: ROCK, page: 2 });
    view.unmount();

    open('');
    const onSortedRows = vi.fn();
    const rows = staticSource([...fruits(2), ...fruits(1, 2, 'rock')]);
    const still = renderList({ source: rows, filterState: state({}), onSortedRows });
    expect(screen.queryByRole('table')).toBeNull();
    expect(onSortedRows).not.toHaveBeenCalled();
    still.rerender(<ObjectList {...still.props} filterState={state({ ready: true, filter: ROCK })} />);
    expect(drawnIds()).toEqual(['f2']);
    expect(onSortedRows).toHaveBeenCalledTimes(1);
  });
});
