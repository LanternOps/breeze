import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FilterConditionGroup } from '@breeze/shared';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { useOrgStore } from '../../../stores/orgStore';
import { AuthSessionExpiredError, useAuthStore } from '../../../stores/auth';
import { HttpError } from '../../../lib/httpError';
import { loadErrorFromStatus, loadErrorFromThrown } from '../states/loadError';
import { showToast } from '../Toast';
import { ObjectList, type ListSelectionStore, type ListToolbarApi, type ObjectListProps } from './ObjectList';
import { encodeListFilter, parseListHash } from './useListHashState';
import type { BodyRowSelection } from './parts';
import type { FilterSupport } from '../filter/types';
import type { ListColumn, ListLoadError, ListQueryState, ObjectAction, Page, RowFacts } from './types';

vi.mock('../Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

interface Fruit {
  id: string;
  name: string;
  kind: 'apple' | 'rock';
}

type Query = ListQueryState & { preset: string };

const fruits = (count: number, from = 0, kind: Fruit['kind'] = 'apple'): Fruit[] =>
  Array.from({ length: count }, (_, i) => ({ id: `f${from + i}`, name: `Fruit ${from + i}`, kind }));

const COLUMNS: ListColumn<Fruit>[] = [
  { id: 'name', label: 'Name', cell: (row) => <a href={`#fruit-${row.id}`}>{row.name}</a>, sortKey: 'name', locked: true, card: 'title' },
  { id: 'kind', label: 'Kind', cell: (row) => row.kind, sortKey: 'kind' },
  { id: 'secret', label: 'Secret', cell: () => 'x', available: () => ({ reason: 'Fleet view only' }) },
];

const factsOf = (row: Fruit): RowFacts => ({
  class: row.kind === 'apple' ? 'agent' : 'network',
  status: 'online',
  orgId: 'org-a',
  siteId: null,
  decommissioned: false,
});

interface Deferred {
  query: Query;
  signal: AbortSignal;
  resolve(page: Page<Fruit>): void;
  reject(error: unknown): void;
}

function serverSource() {
  const calls: Deferred[] = [];
  const source = {
    kind: 'server' as const,
    supports: (): FilterSupport => ({ ok: true }),
    toServerQuery: (state: ListQueryState): Query => ({ ...state, preset: 'ripe' }),
    load: vi.fn(
      (query: Query, signal: AbortSignal) =>
        new Promise<Page<Fruit>>((resolve, reject) => {
          calls.push({ query, signal, resolve, reject });
        }),
    ),
  };
  return { source, calls, last: () => calls[calls.length - 1]! };
}

function action(overrides: Partial<ObjectAction<Fruit, Query>> & { id: string }): ObjectAction<Fruit, Query> {
  return {
    label: overrides.id,
    appliesTo: (row) => (row.kind === 'apple' ? true : { reason: 'Apples only' }),
    appliesToFacts: (f) => (f.class === 'agent' ? true : { reason: 'Apples only' }),
    run: vi.fn().mockResolvedValue(undefined),
    surfaces: ['row', 'bulk'],
    ...overrides,
  };
}

function renderList(overrides: Partial<ObjectListProps<Fruit, Query>> = {}) {
  const props: ObjectListProps<Fruit, Query> = {
    listId: 'fruit',
    label: 'Fruit',
    object: 'fruits',
    columns: COLUMNS,
    defaultColumns: ['name', 'kind', 'secret'],
    source: serverSource().source,
    getRowId: (row) => row.id,
    getRowLabel: (row) => row.name,
    getRowFacts: factsOf,
    testId: 'fruit-list',
    ...overrides,
  };
  return { ...render(<ObjectList {...props} />), props };
}

async function settle(deferred: Deferred, page: Page<Fruit>) {
  await act(async () => {
    deferred.resolve(page);
    await Promise.resolve();
  });
}

const table = () => screen.getByRole('table', { name: 'Fruit' });

beforeEach(() => {
  window.history.replaceState(null, '', '/fruit');
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ObjectList: loading, states and paging', () => {
  it('loads the first page, then draws the table with its columns and the pager', async () => {
    const { source, last } = serverSource();
    renderList({ source });
    expect(last().query).toMatchObject({ page: 1, pageSize: 50, includeTotal: true, preset: 'ripe', columns: ['name', 'kind'] });
    // A page that answers within 300 ms never shows the skeleton.
    expect(screen.queryByTestId('fruit-list-state-loading')).toBeNull();
    expect(await screen.findByTestId('fruit-list-state-loading')).toBeInTheDocument();
    await settle(last(), { rows: fruits(50), total: 3214 });
    expect(table()).toHaveAttribute('aria-rowcount', '3215');
    expect(within(table()).getAllByRole('columnheader').map((th) => th.textContent?.trim())).toEqual(['', 'Name', 'Kind']);
    expect(screen.getByTestId('fruit-list-pager-range')).toHaveTextContent('1–50 of 3,214');
  });

  it('the first request already carries the state in the URL, and is the only one', async () => {
    const { source, calls } = serverSource();
    window.history.replaceState(null, '', '/fruit#q=kiwi&page=2&size=25&sort=kind.desc');
    renderList({ source });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toMatchObject({ search: 'kiwi', page: 2, pageSize: 25, sort: { key: 'kind', dir: 'desc' } });
  });

  it('keeps one request in flight: a new query aborts the old one and its late answer is ignored', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(50), total: 120 });
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-3'));
    expect(calls).toHaveLength(3);
    expect(calls[1]!.signal.aborted).toBe(true);
    await settle(calls[2]!, { rows: fruits(20, 100), total: null });
    await settle(calls[1]!, { rows: fruits(50, 50), total: null });
    expect(within(table()).getByText('Fruit 100')).toBeInTheDocument();
    expect(within(table()).queryByText('Fruit 50')).toBeNull();
  });

  it('reuses the last total for 30 s across page turns of the same query and asks for none meanwhile', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-pager-next'));
    expect(calls[1]!.query.includeTotal).toBe(false);
    await settle(calls[1]!, { rows: fruits(50, 50), total: null });
    expect(screen.getByTestId('fruit-list-pager-range')).toHaveTextContent('51–100 of 3,214');
    vi.setSystemTime(new Date('2026-12-01T00:00:31Z'));
    fireEvent.click(screen.getByTestId('fruit-list-pager-next'));
    expect(calls[2]!.query.includeTotal).toBe(true);
  });

  it('keeps focus on the pager control across a page turn', async () => {
    const user = userEvent.setup();
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    await user.click(screen.getByTestId('fruit-list-pager-next'));
    expect(screen.getByTestId('fruit-list-pager-next')).toHaveFocus();
    await settle(calls[1]!, { rows: fruits(50, 50), total: null });
    expect(screen.getByTestId('fruit-list-pager-next')).toHaveFocus();
    await user.click(screen.getByTestId('fruit-list-pager-page-3'));
    await settle(calls[2]!, { rows: fruits(50, 100), total: null });
    expect(screen.getByTestId('fruit-list-pager-page-3')).toHaveFocus();
  });

  it('a changed sort is written to the hash and the server query', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(5), total: 5 });
    fireEvent.click(screen.getByTestId('fruit-list-table-sort-kind'));
    expect(window.location.hash).toContain('sort=kind.asc');
    expect(calls[1]!.query.sort).toEqual({ key: 'kind', dir: 'asc' });
    fireEvent.click(screen.getByTestId('fruit-list-table-sort-kind'));
    expect(calls[2]!.query.sort).toEqual({ key: 'kind', dir: 'desc' });
  });

  it('a sort changed from a later page goes back to page 1, in one request (#14316)', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(50), total: 120 });
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    await settle(calls[1]!, { rows: fruits(50, 50), total: null });
    fireEvent.click(screen.getByTestId('fruit-list-table-sort-kind'));
    expect(calls).toHaveLength(3);
    expect(calls[2]!.query).toMatchObject({ page: 1, sort: { key: 'kind', dir: 'asc' } });
    expect(window.location.hash).not.toContain('page=');
  });

  it('a sort chosen in the cards from a later page goes back to page 1 (#14316)', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(50), total: 120 });
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    await settle(calls[1]!, { rows: fruits(50, 50), total: null });
    fireEvent.change(screen.getByTestId('fruit-list-cards-sort'), { target: { value: 'kind:desc' } });
    expect(calls).toHaveLength(3);
    expect(calls[2]!.query).toMatchObject({ page: 1, sort: { key: 'kind', dir: 'desc' } });
    expect(window.location.hash).not.toContain('page=');
  });

  it('a deep link to page 2 with a saved sort still opens page 2 (#14316)', async () => {
    window.localStorage.setItem(
      'breeze.list.u1.fruit',
      JSON.stringify({ v: 1, columns: [{ id: 'name', visible: true }, { id: 'kind', visible: true }], pageSize: 50, sort: { key: 'kind', dir: 'desc' } }),
    );
    window.history.replaceState(null, '', '/fruit#page=2');
    const { source, calls } = serverSource();
    renderList({ source });
    await new Promise((resolve) => setTimeout(resolve, 350));
    // The saved sort is written into the link, and the page it named is kept.
    expect(window.location.hash).toContain('sort=kind.desc');
    expect(window.location.hash).toContain('page=2');
    expect(calls.every((c) => c.query.page === 2)).toBe(true);
    expect(calls.at(-1)!.query).toMatchObject({ page: 2, sort: { key: 'kind', dir: 'desc' } });
  });

  it('writes the effective page size into the hash so a copied link carries it', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(5), total: 5 });
    expect(window.location.hash).toContain('size=50');
  });

  it('debounces filter and search by 300 ms', async () => {
    vi.useFakeTimers();
    const { source, calls } = serverSource();
    let api: ListToolbarApi | null = null;
    renderList({
      source,
      toolbar: (toolbarApi) => {
        api = toolbarApi;
        return <input aria-label="Search fruit" value={toolbarApi.search} onChange={(e) => toolbarApi.setSearch(e.target.value)} />;
      },
    });
    await settle(calls[0]!, { rows: fruits(5), total: 5 });
    const box = screen.getByLabelText('Search fruit');
    fireEvent.change(box, { target: { value: 'a' } });
    fireEvent.change(box, { target: { value: 'ap' } });
    fireEvent.change(box, { target: { value: 'app' } });
    expect(box).toHaveValue('app');
    expect(calls).toHaveLength(1);
    await act(async () => {
      vi.advanceTimersByTime(299);
    });
    expect(calls).toHaveLength(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.query).toMatchObject({ search: 'app', page: 1 });
    const filter: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'kind', operator: 'equals', value: 'apple' }] } as FilterConditionGroup;
    act(() => api!.setFilter(filter));
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(calls[2]!.query.filter).toEqual(filter);
  });

  it.each([['a search', 'q=apple'], ['a class', 'class=failed']])('with no row at all it says so, also under %s in the link', (_name, hash) => {
    window.history.replaceState(null, '', `/fruit#${hash}`);
    renderList({ source: { kind: 'static', rows: [], matches: () => false, supports: () => ({ ok: true }) } });
    expect(screen.getByTestId('fruit-list-state-empty')).toHaveTextContent('Nothing here yet');
    expect(screen.queryByTestId('fruit-list-state-no-match')).toBeNull();
  });

  it('empty and no-match differ, and Clear filters clears the user filter', async () => {
    const { source, calls } = serverSource();
    window.history.replaceState(null, '', '/fruit#q=kiwi');
    renderList({ source });
    await settle(calls[0]!, { rows: [], total: 0 });
    expect(screen.getByTestId('fruit-list-state-no-match')).toHaveTextContent('No fruits match');
    fireEvent.click(screen.getByTestId('fruit-list-state-clear-filters'));
    expect(window.location.hash).not.toContain('q=');
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.query.search).toBe('');
    await settle(calls[1]!, { rows: [], total: 0 });
    expect(screen.getByTestId('fruit-list-state-empty')).toBeInTheDocument();
  });

  it('a page override replaces the empty state', async () => {
    const { source, calls } = serverSource();
    renderList({ source, states: { empty: <p>Add your first fruit</p> } });
    await settle(calls[0]!, { rows: [], total: 0 });
    expect(screen.getByText('Add your first fruit')).toBeInTheDocument();
  });

  it('a 403 draws AccessDenied alone: no toolbar, chips or Columns, and tells the page (#14049)', async () => {
    const { source, calls } = serverSource();
    const onForbiddenChange = vi.fn();
    renderList({
      source,
      onForbiddenChange,
      toolbar: <button type="button">Filters</button>,
      presetChip: { label: 'Ripe only' },
    });
    expect(onForbiddenChange).not.toHaveBeenCalledWith(true);
    await act(async () => {
      calls[0]!.reject({ kind: 'forbidden', message: 'No access' } satisfies ListLoadError);
    });
    expect(screen.getByTestId('fruit-list-state-forbidden')).toHaveTextContent('No access');
    expect(screen.queryByRole('button', { name: 'Filters' })).toBeNull();
    expect(screen.queryByTestId('fruit-list-preset')).toBeNull();
    expect(screen.queryByTestId('fruit-list-columns-trigger')).toBeNull();
    expect(onForbiddenChange).toHaveBeenLastCalledWith(true);
  });

  it('an error shows the server message and Retry reloads; the toolbar stays', async () => {
    const { source, calls } = serverSource();
    renderList({ source, toolbar: <button type="button">Filters</button> });
    await act(async () => {
      calls[0]!.reject({ kind: 'network', message: 'Bad gateway' } satisfies ListLoadError);
    });
    expect(screen.getByTestId('fruit-list-state-error')).toHaveTextContent('Bad gateway');
    expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('fruit-list-state-retry'));
    expect(calls).toHaveLength(2);
  });

  it('a 400 shows the server message without Retry: the same request fails again', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await act(async () => {
      calls[0]!.reject({ kind: 'invalid', message: 'Unknown filter field' } satisfies ListLoadError);
    });
    expect(screen.getByTestId('fruit-list-state-error')).toHaveTextContent('Unknown filter field');
    expect(screen.queryByTestId('fruit-list-state-retry')).toBeNull();
  });

  it('a timeout asks to narrow the filter and makes bulk actions unavailable', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Peel' })] });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f1'));
    fireEvent.click(screen.getByTestId('fruit-list-table-sort-kind'));
    await act(async () => {
      calls[1]!.reject({ kind: 'timeout', message: 'Took too long' } satisfies ListLoadError);
    });
    expect(screen.getByTestId('fruit-list-state-timeout')).toHaveTextContent('Narrow the filter or retry.');
    expect(screen.getByTestId('fruit-list-bulk-action-Peel')).toHaveAttribute('title', 'Bulk actions are unavailable until the list loads.');
  });

  it('a list that requires an organization prompts for one in fleet view and does not load', () => {
    const { source } = serverSource();
    renderList({ source, requiresOrg: true });
    expect(screen.getByTestId('fruit-list-state-org-required')).toBeInTheDocument();
    expect(source.load).not.toHaveBeenCalled();
  });

  it('a list that requires an organization loads once one is chosen', () => {
    useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false } as never);
    const { source } = serverSource();
    renderList({ source, requiresOrg: true });
    expect(screen.queryByTestId('fruit-list-state-org-required')).toBeNull();
    expect(source.load).toHaveBeenCalledTimes(1);
  });

  it('never shows the rows of the previous organization while the new one loads', async () => {
    useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false } as never);
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(2), total: 2 });
    expect(within(table()).getByText('Fruit 0')).toBeInTheDocument();
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    expect(calls).toHaveLength(2);
    expect(screen.queryByText('Fruit 0')).toBeNull();
    await settle(calls[1]!, { rows: fruits(1, 7), total: 1 });
    expect(within(table()).getByText('Fruit 7')).toBeInTheDocument();
  });

  it('dims the table only for a refetch that runs past 300 ms', async () => {
    vi.useFakeTimers();
    const { source, calls } = serverSource();
    renderList({ source });
    expect(screen.queryByRole('table')).toBeNull();
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    expect(table()).not.toHaveAttribute('aria-busy');
    fireEvent.click(screen.getByTestId('fruit-list-pager-next'));
    act(() => vi.advanceTimersByTime(299));
    expect(table()).not.toHaveAttribute('aria-busy');
    act(() => vi.advanceTimersByTime(1));
    expect(table()).toHaveAttribute('aria-busy', 'true');
    await settle(calls[1]!, { rows: fruits(50, 50), total: null });
    expect(table()).not.toHaveAttribute('aria-busy');
  });

  it('Retry counts the total again, so a refresh after a change is not stale', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-pager-next'));
    expect(calls[1]!.query.includeTotal).toBe(false);
    await act(async () => {
      calls[1]!.reject({ kind: 'network', message: 'down' } satisfies ListLoadError);
      await Promise.resolve();
    });
    fireEvent.click(screen.getByTestId('fruit-list-state-retry'));
    expect(calls[2]!.query.includeTotal).toBe(true);
  });

  it('the pager is a labelled navigation landmark with named icon buttons', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    const nav = screen.getByRole('navigation', { name: 'Pagination' });
    for (const name of ['First page', 'Previous page', 'Next page', 'Last page']) {
      expect(within(nav).getByRole('button', { name })).toBeInTheDocument();
    }
  });

  it('a static source with more rows than the page size warns once in development', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { rerender, props } = renderList({ source: { kind: 'static', rows: fruits(60) } });
    rerender(<ObjectList {...props} source={{ kind: 'static', rows: fruits(61) }} />);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('fruit-list-pager-range')).toHaveTextContent('1–50 of 61');
    warn.mockRestore();
  });

  it('a column whose available() gives a reason is not drawn and is listed in the chooser with it', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(2), total: 2 });
    expect(within(table()).queryByText('Secret')).toBeNull();
    fireEvent.click(screen.getByTestId('fruit-list-columns-trigger'));
    expect(screen.getByTestId('fruit-list-columns-option-secret')).toHaveTextContent('Fleet view only');
  });

  it('shows the locked preset as a chip that cannot be removed', async () => {
    renderList({ presetChip: { label: 'Has Chrome' } });
    const chip = screen.getByTestId('fruit-list-preset');
    expect(chip).toHaveTextContent('Has Chrome');
    expect(within(chip).queryByRole('button')).toBeNull();
  });
});

describe('ObjectList: a change of the source (sourceKey, #13852)', () => {
  /** A source whose query carries a projection argument, as the patch ring or the posture product. */
  function ringSource(ring: string, calls: Deferred[]) {
    return {
      kind: 'server' as const,
      toServerQuery: (state: ListQueryState): Query => ({ ...state, preset: ring }),
      load: vi.fn(
        (query: Query, signal: AbortSignal) =>
          new Promise<Page<Fruit>>((resolve, reject) => {
            calls.push({ query, signal, resolve, reject });
          }),
      ),
    };
  }

  function renderRing(calls: Deferred[], extra: Partial<ObjectListProps<Fruit, Query>> = {}) {
    const props = (ring: string): ObjectListProps<Fruit, Query> => ({
      listId: 'fruit',
      label: 'Fruit',
      object: 'fruits',
      columns: COLUMNS,
      defaultColumns: ['name', 'kind', 'secret'],
      source: ringSource(ring, calls),
      sourceKey: ring,
      getRowId: (row) => row.id,
      getRowLabel: (row) => row.name,
      getRowFacts: factsOf,
      testId: 'fruit-list',
      ...extra,
    });
    const view = render(<ObjectList {...props('ring-a')} />);
    return { ...view, switchTo: (ring: string) => view.rerender(<ObjectList {...props(ring)} />) };
  }

  it('never shows the rows or the total of the previous source while the next one loads', async () => {
    const calls: Deferred[] = [];
    const { switchTo } = renderRing(calls);
    await settle(calls[0]!, { rows: fruits(2), total: 2 });
    expect(within(table()).getByText('Fruit 0')).toBeInTheDocument();
    expect(screen.getByTestId('fruit-list-pager-range')).toHaveTextContent('1–2 of 2');

    switchTo('ring-b');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.query.preset).toBe('ring-b');
    expect(screen.queryByText('Fruit 0')).toBeNull();
    expect(screen.queryByTestId('fruit-list-pager')).toBeNull();
    expect(screen.queryByTestId('fruit-list-pager-range')).toBeNull();
    expect(await screen.findByTestId('fruit-list-state-loading')).toBeInTheDocument();

    await settle(calls[1]!, { rows: fruits(1, 7), total: 1 });
    expect(within(table()).getByText('Fruit 7')).toBeInTheDocument();
    expect(screen.getByTestId('fruit-list-pager-range')).toHaveTextContent('1–1 of 1');
  });

  it('one change of the source sends one request, from page 1 as well as from a later page', async () => {
    const calls: Deferred[] = [];
    const { switchTo } = renderRing(calls);
    await settle(calls[0]!, { rows: fruits(50), total: 120 });
    switchTo('ring-b');
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls).toHaveLength(2);

    await settle(calls[1]!, { rows: fruits(50), total: 120 });
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    expect(calls).toHaveLength(3);
    await settle(calls[2]!, { rows: fruits(50, 50), total: null });
    switchTo('ring-c');
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls).toHaveLength(4);
    expect(calls[3]!.query).toMatchObject({ preset: 'ring-c', page: 1, includeTotal: true });
  });

  it('one change of a narrowing key from a later page sends one request, for page 1 (#14506)', async () => {
    const calls: Deferred[] = [];
    // A narrowing, as the review of a group's members: the query carries it, the source key does not change.
    const narrowed = (narrow: string) => ({
      ...ringSource('ring-a', calls),
      toServerQuery: (state: ListQueryState): Query => ({ ...state, preset: `ring-a:${narrow}` }),
    });
    const props = (narrow: string): ObjectListProps<Fruit, Query> => ({
      listId: 'fruit',
      label: 'Fruit',
      object: 'fruit',
      columns: COLUMNS,
      defaultColumns: ['name', 'kind'],
      source: narrowed(narrow),
      sourceKey: 'ring-a',
      narrowKey: narrow,
      getRowId: (row) => row.id,
      testId: 'fruit-list',
    });
    const view = render(<ObjectList {...props('')} />);
    await settle(calls[0]!, { rows: fruits(50), total: 120 });
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    expect(calls).toHaveLength(2);
    await settle(calls[1]!, { rows: fruits(50, 50), total: null });

    view.rerender(<ObjectList {...props('pending')} />);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls.slice(2).map((c) => c.query.page)).toEqual([1]);
    expect(calls[2]!.query).toMatchObject({ preset: 'ring-a:pending', page: 1, includeTotal: true });
    expect(window.location.hash).not.toContain('page=');
  });

  it('a late answer for the previous source is dropped, never shown under the next one', async () => {
    const calls: Deferred[] = [];
    const { switchTo } = renderRing(calls);
    await settle(calls[0]!, { rows: fruits(2), total: 2 });
    fireEvent.click(screen.getByTestId('fruit-list-pager-next'));
    // Page 2 of ring A is still on its way when the ring changes.
    const slow = calls[calls.length - 1]!;
    switchTo('ring-b');
    expect(slow.signal.aborted).toBe(true);
    await settle(slow, { rows: fruits(2, 40), total: 2 });
    expect(screen.queryByText('Fruit 40')).toBeNull();
    expect(await screen.findByTestId('fruit-list-state-loading')).toBeInTheDocument();
    await settle(calls[calls.length - 1]!, { rows: fruits(1, 7), total: 1 });
    expect(within(table()).getByText('Fruit 7')).toBeInTheDocument();
    expect(screen.queryByText('Fruit 40')).toBeNull();
  });

  it('clears the selection and goes back to page 1 when the source changes', async () => {
    const calls: Deferred[] = [];
    const { switchTo } = renderRing(calls);
    await settle(calls[0]!, { rows: fruits(50), total: 120 });
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    await settle(calls[1]!, { rows: fruits(50, 50), total: null });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f60'));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('1 selected');

    switchTo('ring-b');
    expect(screen.queryByRole('toolbar', { name: 'Bulk actions' })).toBeNull();
    expect(window.location.hash).not.toContain('page=');
    await settle(calls[calls.length - 1]!, { rows: fruits(50, 200), total: 300 });
    expect(screen.getByTestId('fruit-list-pager-range')).toHaveTextContent('1–50 of 300');
    expect(within(table()).getByText('Fruit 200')).toBeInTheDocument();
  });

  it('a list remounted per source (a key on the list) loads the new source once, from the loading state', async () => {
    const calls: Deferred[] = [];
    const props = (ring: string): ObjectListProps<Fruit, Query> => ({
      listId: 'fruit',
      label: 'Fruit',
      object: 'fruit',
      columns: COLUMNS,
      defaultColumns: ['name', 'kind'],
      source: ringSource(ring, calls),
      sourceKey: ring,
      getRowId: (row) => row.id,
      testId: 'fruit-list',
    });
    const view = render(<ObjectList key="ring-a" {...props('ring-a')} />);
    await settle(calls[0]!, { rows: fruits(2), total: 2 });
    view.rerender(<ObjectList key="ring-b" {...props('ring-b')} />);
    expect(await screen.findByTestId('fruit-list-state-loading')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls).toHaveLength(2);
    await settle(calls[1]!, { rows: fruits(1, 7), total: 1 });
    expect(within(table()).getByText('Fruit 7')).toBeInTheDocument();
    expect(screen.queryByText('Fruit 0')).toBeNull();
  });

  it('an error of the previous source is cleared when the source changes, and the page is told', async () => {
    const calls: Deferred[] = [];
    const onForbiddenChange = vi.fn();
    const { switchTo } = renderRing(calls, { onForbiddenChange });
    await act(async () => {
      calls[0]!.reject({ kind: 'forbidden', message: '' } satisfies ListLoadError);
      await Promise.resolve();
    });
    expect(onForbiddenChange).toHaveBeenLastCalledWith(true);
    switchTo('ring-b');
    expect(onForbiddenChange).toHaveBeenLastCalledWith(false);
    expect(await screen.findByTestId('fruit-list-state-loading')).toBeInTheDocument();
    await settle(calls[1]!, { rows: fruits(1, 7), total: 1 });
    expect(within(table()).getByText('Fruit 7')).toBeInTheDocument();
  });

  it('a source whose query does not carry the argument still loads the next source, once', async () => {
    const calls: Deferred[] = [];
    // The argument lives only in the load closure, not in the server query.
    const sourceFor = (ring: string) => ({
      kind: 'server' as const,
      toServerQuery: (state: ListQueryState): Query => ({ ...state, preset: 'same' }),
      load: vi.fn(
        (query: Query, signal: AbortSignal) =>
          new Promise<Page<Fruit>>((resolve, reject) => {
            calls.push({ query: { ...query, preset: ring }, signal, resolve, reject });
          }),
      ),
    });
    const props = (ring: string): ObjectListProps<Fruit, Query> => ({
      listId: 'fruit',
      label: 'Fruit',
      object: 'fruit',
      columns: COLUMNS,
      defaultColumns: ['name', 'kind'],
      source: sourceFor(ring),
      sourceKey: ring,
      getRowId: (row) => row.id,
      testId: 'fruit-list',
    });
    const view = render(<ObjectList {...props('ring-a')} />);
    await settle(calls[0]!, { rows: fruits(2), total: 2 });
    view.rerender(<ObjectList {...props('ring-b')} />);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.query.preset).toBe('ring-b');
    // A new key counts the total again rather than reusing the previous source's.
    expect(calls[1]!.query.includeTotal).toBe(true);
    expect(screen.queryByText('Fruit 0')).toBeNull();
  });

  it('a page turn of the same source keeps its rows on screen while the next page loads', async () => {
    const calls: Deferred[] = [];
    renderRing(calls);
    await settle(calls[0]!, { rows: fruits(50), total: 120 });
    fireEvent.click(screen.getByTestId('fruit-list-pager-next'));
    expect(within(table()).getByText('Fruit 0')).toBeInTheDocument();
    expect(screen.queryByTestId('fruit-list-state-loading')).toBeNull();
  });
});

describe('ObjectList: selection and the bulk bar', () => {
  it('announces the selection and shows the count in a labelled toolbar', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Peel' })] });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f0'));
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f1'));
    expect(screen.getByRole('toolbar', { name: 'Bulk actions' })).toHaveTextContent('2 selected');
    expect(screen.getByTestId('fruit-list-live')).toHaveTextContent('2 selected');
  });

  it('shows three bulk actions inline by default, and as many as the host asks with bulkInlineCount (#14316)', async () => {
    const five = ['Peel', 'Wash', 'Slice', 'Dry', 'Pack'].map((id) => action({ id }));
    const inlineIds = () =>
      Array.from(screen.getByTestId('fruit-list-bulk').querySelectorAll<HTMLElement>(':scope > [data-testid^="fruit-list-bulk-action-"]')).map(
        (el) => el.dataset.testid,
      );
    const { source, calls } = serverSource();
    const { rerender, props } = renderList({ source, actions: five });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f0'));
    expect(inlineIds()).toEqual(['Peel', 'Wash', 'Slice'].map((id) => `fruit-list-bulk-action-${id}`));
    expect(screen.getByTestId('fruit-list-bulk-more')).toBeInTheDocument();
    rerender(<ObjectList {...props} bulkInlineCount={5} />);
    expect(inlineIds()).toEqual(['Peel', 'Wash', 'Slice', 'Dry', 'Pack'].map((id) => `fruit-list-bulk-action-${id}`));
    expect(screen.queryByTestId('fruit-list-bulk-more')).toBeNull();
  });

  it('docks its bulk bar to the window on a phone, or keeps it inside the list when the host asks with bulkBarInList', async () => {
    const { source, calls } = serverSource();
    const { rerender, props } = renderList({ source, actions: [action({ id: 'Peel' })] });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f0'));
    expect(screen.getByTestId('fruit-list-bulk')).toHaveClass('fixed');
    rerender(<ObjectList {...props} bulkBarInList />);
    expect(screen.getByTestId('fruit-list-bulk')).toHaveClass('sticky');
    expect(screen.getByTestId('fruit-list-bulk')).not.toHaveClass('fixed');
  });

  it('offers all matching after a full page, captures the effective query, and counts exclusions', async () => {
    const { source, calls } = serverSource();
    const peel = action({ id: 'Peel' });
    renderList({ source, actions: [peel] });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    expect(screen.queryByTestId('fruit-list-select-all-matching')).toBeNull();
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    const offer = screen.getByTestId('fruit-list-select-all-matching');
    expect(offer).toHaveAccessibleName('Select all 3,214 matching');
    fireEvent.click(offer);
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('All 3,214 matching selected');
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f3'));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('All 3,213 matching selected');
    fireEvent.click(screen.getByTestId('fruit-list-bulk-action-Peel'));
    await waitFor(() =>
      expect(peel.run).toHaveBeenCalledWith({ mode: 'matching', query: calls[0]!.query, excluded: ['f3'] }, undefined, expect.anything()),
    );
  });

  it('gates bulk actions on the eligible count from row facts', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Run script', maxTargets: 2 })] });
    await settle(calls[0]!, { rows: [...fruits(3), ...fruits(2, 10, 'rock')], total: 5 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    expect(screen.getByTestId('fruit-list-bulk-action-Run script')).toHaveAttribute(
      'title',
      'Run script takes up to 2; 3 are eligible. Narrow the filter.',
    );
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f0'));
    expect(screen.getByTestId('fruit-list-bulk-action-Run script')).toHaveAttribute('title', '2 of 4 selected will be skipped.');
  });

  it('asks the server to count an all-matching selection and disables an over-cap action with the reason', async () => {
    const { source, calls } = serverSource();
    const onMatchingPreflight = vi.fn().mockResolvedValue({ 'Run script': { eligible: 3000, overCap: true, blockReason: null } });
    const run = action({ id: 'Run script', maxTargets: 500 });
    renderList({ source, actions: [run, action({ id: 'Peel', surfaces: ['row'] })], onMatchingPreflight });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    fireEvent.click(screen.getByTestId('fruit-list-select-all-matching'));
    expect(screen.getByTestId('fruit-list-bulk-action-Run script')).toHaveAttribute('title', 'Counting eligible rows…');
    await waitFor(() =>
      expect(screen.getByTestId('fruit-list-bulk-action-Run script')).toHaveAttribute(
        'title',
        'Run script takes up to 500; 3,000 are eligible. Narrow the filter.',
      ),
    );
    expect(onMatchingPreflight).toHaveBeenCalledWith([run], calls[0]!.query, []);
  });

  it('when counting the matching selection fails, bulk actions stay disabled with the reason', async () => {
    const { source, calls } = serverSource();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onMatchingPreflight = vi.fn().mockRejectedValue(new Error('down'));
    renderList({ source, actions: [action({ id: 'Export' })], onMatchingPreflight });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    fireEvent.click(screen.getByTestId('fruit-list-select-all-matching'));
    await waitFor(() =>
      expect(screen.getByTestId('fruit-list-bulk-action-Export')).toHaveAttribute(
        'title',
        'The eligible count could not be loaded. Clear the selection and choose it again.',
      ),
    );
    expect(screen.getByTestId('fruit-list-bulk-action-Export')).toHaveAttribute('aria-disabled', 'true');
  });

  it('an action the count does not answer for stays disabled', async () => {
    const { source, calls } = serverSource();
    const onMatchingPreflight = vi.fn().mockResolvedValue({});
    renderList({ source, actions: [action({ id: 'Export' })], onMatchingPreflight });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    fireEvent.click(screen.getByTestId('fruit-list-select-all-matching'));
    await waitFor(() =>
      expect(screen.getByTestId('fruit-list-bulk-action-Export')).toHaveAttribute(
        'title',
        'The eligible count could not be loaded. Clear the selection and choose it again.',
      ),
    );
  });

  it('counts the matching selection once even when the parent passes new actions each render', async () => {
    const { source, calls } = serverSource();
    const onMatchingPreflight = vi.fn().mockResolvedValue({ Export: { eligible: 3214, overCap: false, blockReason: null } });
    const { rerender, props } = renderList({ source, actions: [action({ id: 'Export' })], onMatchingPreflight });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    fireEvent.click(screen.getByTestId('fruit-list-select-all-matching'));
    await waitFor(() => expect(onMatchingPreflight).toHaveBeenCalledTimes(1));
    rerender(<ObjectList {...props} actions={[action({ id: 'Export' })]} onMatchingPreflight={(...a) => onMatchingPreflight(...a)} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(onMatchingPreflight).toHaveBeenCalledTimes(1);
  });

  it('ticking a phone card selects the row', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Export' })] });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    fireEvent.click(screen.getByTestId('fruit-list-cards-card-select-f1'));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('1 selected');
    expect(within(table()).getByTestId('fruit-list-table-select-f1')).toBeChecked();
  });

  it('on a phone the whole page is ticked above the cards, which offers all matching', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Export' })] });
    await settle(calls[0]!, { rows: fruits(50), total: 120 });
    const cards = within(screen.getByTestId('fruit-list-cards'));
    fireEvent.click(cards.getByRole('checkbox', { name: 'Select all on this page' }));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('50 selected');
    expect(screen.getByTestId('fruit-list-table-select-page')).toBeChecked();
    fireEvent.click(screen.getByTestId('fruit-list-cards-card-select-f1'));
    expect((cards.getByRole('checkbox', { name: 'Select all on this page' }) as HTMLInputElement).indeterminate).toBe(true);
    fireEvent.click(screen.getByTestId('fruit-list-cards-card-select-f1'));
    expect(screen.getByTestId('fruit-list-select-all-matching')).toBeInTheDocument();
    expect(calls).toHaveLength(1);
  });

  it('a list without row selection has no box for the page on its cards', async () => {
    const { source, calls } = serverSource();
    renderList({ source, rowSelection: false });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    expect(within(screen.getByTestId('fruit-list-cards')).queryByRole('checkbox')).toBeNull();
  });

  it('a filter change clears the selection and announces it', async () => {
    const { source, calls } = serverSource();
    let api: ListToolbarApi | null = null;
    renderList({
      source,
      toolbar: (toolbarApi) => {
        api = toolbarApi;
        return null;
      },
    });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f0'));
    act(() => api!.setClass('rock'));
    expect(screen.queryByRole('toolbar', { name: 'Bulk actions' })).toBeNull();
    expect(screen.getByTestId('fruit-list-live')).toHaveTextContent('Selection cleared because the filter changed');
  });

  it('ticks survive a page turn', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(50), total: 120 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f1'));
    fireEvent.click(screen.getByTestId('fruit-list-pager-next'));
    await settle(calls[1]!, { rows: fruits(50, 50), total: null });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f60'));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('2 selected');
  });

  it('with allMatching={false} a fully ticked page offers no "select all matching"', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Peel' })], allMatching: false });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('50 selected');
    expect(screen.getByTestId('fruit-list-bulk-action-Peel')).toBeInTheDocument();
    expect(screen.queryByTestId('fruit-list-page-selected')).toBeNull();
    expect(screen.queryByTestId('fruit-list-select-all-matching')).toBeNull();
  });

  it.each([{}, { allMatching: true }])('without the prop the offer is still there (%j)', async (overrides) => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Peel' })], ...overrides });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    expect(screen.getByTestId('fruit-list-select-all-matching')).toHaveAccessibleName('Select all 3,214 matching');
  });

  it('with allMatching={false} ticks stay when the page changes, and the action gets exactly those rows', async () => {
    const { source, calls } = serverSource();
    const peel = action({ id: 'Peel' });
    renderList({ source, actions: [peel], allMatching: false });
    await settle(calls[0]!, { rows: fruits(50), total: 100 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    fireEvent.click(screen.getByTestId('fruit-list-pager-next'));
    await settle(calls[1]!, { rows: fruits(50, 50), total: null });
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('50 selected');
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('100 selected');
    expect(screen.queryByTestId('fruit-list-select-all-matching')).toBeNull();
    fireEvent.click(screen.getByTestId('fruit-list-bulk-action-Peel'));
    await waitFor(() => expect(peel.run).toHaveBeenCalledTimes(1));
    const targets = vi.mocked(peel.run).mock.calls[0]![0];
    expect(targets.mode).toBe('ids');
    expect(targets).toMatchObject({ ids: fruits(100).map((row) => row.id) });
  });

  it('each row carries its menu and its inline primary action; an action without its permission is absent', async () => {
    const user = userEvent.setup();
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'fruit', action: 'read' }] } } as never);
    const { source, calls } = serverSource();
    renderList({
      source,
      actions: [action({ id: 'Open', primary: true }), action({ id: 'Peel' }), action({ id: 'Compost', permission: 'fruit:delete' })],
    });
    await settle(calls[0]!, { rows: fruits(2), total: 2 });
    expect(within(table()).getByTestId('fruit-list-inline-Open-f0')).toBeInTheDocument();
    await user.click(within(table()).getByTestId('fruit-list-menu-f0'));
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['Peel']);
  });

  it('only the first row is a tab stop and arrow keys move between rows', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Peel' })] });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    const rowLink = (id: string) => within(screen.getByTestId(`fruit-list-table-row-${id}`)).getByRole('link');
    expect(rowLink('f0')).toHaveAttribute('tabindex', '0');
    expect(rowLink('f1')).toHaveAttribute('tabindex', '-1');
    act(() => rowLink('f0').focus());
    fireEvent.keyDown(rowLink('f0'), { key: 'ArrowDown' });
    expect(rowLink('f1')).toHaveFocus();
  });

  it('every control in the active row is a tab stop together, and none in the other rows', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Open', primary: true }), action({ id: 'Peel' })] });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    const controls = (id: string) => [
      within(table()).getByTestId(`fruit-list-table-select-${id}`),
      within(screen.getByTestId(`fruit-list-table-row-${id}`)).getByRole('link'),
      within(table()).getByTestId(`fruit-list-inline-Open-${id}`),
      within(table()).getByTestId(`fruit-list-menu-${id}`),
    ];
    for (const el of controls('f0')) expect(el).toHaveAttribute('tabindex', '0');
    for (const el of controls('f1')) expect(el).toHaveAttribute('tabindex', '-1');
    act(() => controls('f0')[1]!.focus());
    fireEvent.keyDown(controls('f0')[1]!, { key: 'ArrowDown' });
    for (const el of controls('f1')) expect(el).toHaveAttribute('tabindex', '0');
    for (const el of controls('f0')) expect(el).toHaveAttribute('tabindex', '-1');
  });
});

describe('ObjectList: action contract members', () => {
  it('a matching: false action is offered on ticked rows and left out of an all-matching selection and its count', async () => {
    const { source, calls } = serverSource();
    const onMatchingPreflight = vi.fn().mockResolvedValue({ Peel: { eligible: 3214, overCap: false, blockReason: null } });
    const peel = action({ id: 'Peel' });
    const compare = action({ id: 'Compare', matching: false });
    renderList({ source, actions: [peel, compare], onMatchingPreflight });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    expect(screen.getByTestId('fruit-list-bulk-action-Compare')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('fruit-list-select-all-matching'));
    expect(screen.queryByTestId('fruit-list-bulk-action-Compare')).toBeNull();
    expect(screen.getByTestId('fruit-list-bulk-action-Peel')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('fruit-list-bulk-action-Peel')).not.toHaveAttribute('aria-disabled'));
    expect(onMatchingPreflight).toHaveBeenCalledWith([peel], calls[0]!.query, []);
  });

  it('an all-matching selection with no action allowed for it asks for no count', async () => {
    const { source, calls } = serverSource();
    const onMatchingPreflight = vi.fn().mockResolvedValue({});
    renderList({ source, actions: [action({ id: 'Compare', matching: false })], onMatchingPreflight });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    fireEvent.click(screen.getByTestId('fruit-list-select-all-matching'));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('All 3,214 matching selected');
    expect(screen.queryByTestId('fruit-list-bulk-action-Compare')).toBeNull();
    expect(screen.queryByTestId('fruit-list-bulk-more')).toBeNull();
    expect(onMatchingPreflight).not.toHaveBeenCalled();
  });

  it('a sameOrg action is disabled with the reason when the ticked rows span two organizations', async () => {
    const { source, calls } = serverSource();
    renderList({
      source,
      getRowFacts: (row) => ({ ...factsOf(row), orgId: row.id === 'f2' ? 'org-b' : 'org-a' }),
      actions: [action({ id: 'Move', sameOrg: true })],
    });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f0'));
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f1'));
    expect(screen.getByTestId('fruit-list-bulk-action-Move')).not.toHaveAttribute('aria-disabled');
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f2'));
    const move = screen.getByTestId('fruit-list-bulk-action-Move');
    expect(move).toHaveAttribute('aria-disabled', 'true');
    expect(move).toHaveAttribute('title', 'The selection spans more than one organization.');
  });

  it('a row action whose visibleFor excludes the row is left out of that row only, in the table and the cards', async () => {
    const user = userEvent.setup();
    const { source, calls } = serverSource();
    const applesOnly = (row: Fruit) => row.kind === 'apple';
    renderList({
      source,
      actions: [action({ id: 'Connect', primary: true, visibleFor: applesOnly }), action({ id: 'Open', primary: true, visibleFor: (row) => !applesOnly(row) }), action({ id: 'Peel', visibleFor: applesOnly })],
    });
    await settle(calls[0]!, { rows: [...fruits(1), ...fruits(1, 1, 'rock')], total: 2 });
    expect(within(table()).getByTestId('fruit-list-inline-Connect-f0')).toBeInTheDocument();
    expect(within(table()).queryByTestId('fruit-list-inline-Open-f0')).toBeNull();
    expect(within(table()).getByTestId('fruit-list-inline-Open-f1')).toBeInTheDocument();
    expect(within(table()).queryByTestId('fruit-list-inline-Connect-f1')).toBeNull();
    expect(within(table()).queryByTestId('fruit-list-menu-f1')).toBeNull();
    await user.click(within(table()).getByTestId('fruit-list-menu-f0'));
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['Peel']);
  });

  it('a row with no visible action keeps its table cell empty and draws no card action bar', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Peel', visibleFor: (row) => row.kind === 'apple' })] });
    await settle(calls[0]!, { rows: [...fruits(1), ...fruits(1, 1, 'rock')], total: 2 });
    const rockRow = screen.getByTestId('fruit-list-table-row-f1');
    expect(within(rockRow).queryAllByRole('button')).toHaveLength(0);
    expect(within(rockRow).getAllByRole('cell')).toHaveLength(within(screen.getByTestId('fruit-list-table-row-f0')).getAllByRole('cell').length);
    expect(screen.getByTestId('fruit-list-cards-card-actions-f0')).toBeInTheDocument();
    expect(screen.queryByTestId('fruit-list-cards-card-actions-f1')).toBeNull();
  });

  it('when no row of the list may show an action, no row has an action control', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Peel', visibleFor: () => false })] });
    await settle(calls[0]!, { rows: fruits(2), total: 2 });
    expect(within(table()).queryByTestId('fruit-list-menu-f0')).toBeNull();
    expect(screen.queryByTestId('fruit-list-cards-card-actions-f0')).toBeNull();
  });
});

describe('ObjectList: a sort the server refuses (#14049)', () => {
  const PREFS_KEY = 'breeze.list.u1.fruit';
  const savedSort = () => (JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? '{}') as { sort?: unknown }).sort;
  const refused: ListLoadError = { kind: 'invalid', message: 'Sort key kind is not valid', refused: 'sort' };
  const storeSort = (sort: { key: string; dir: 'asc' | 'desc' }) =>
    window.localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({ v: 1, columns: [{ id: 'name', visible: true }, { id: 'kind', visible: true }], pageSize: 50, sort }),
    );

  it('saves a clicked sort only once its page has loaded', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    fireEvent.click(screen.getByTestId('fruit-list-table-sort-kind'));
    expect(calls[1]!.query.sort).toEqual({ key: 'kind', dir: 'asc' });
    expect(savedSort()).toBeUndefined();
    await settle(calls[1]!, { rows: fruits(3), total: 3 });
    expect(savedSort()).toEqual({ key: 'kind', dir: 'asc' });
  });

  it('never saves a clicked sort the server refuses, and shows the list in its default order', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    fireEvent.click(screen.getByTestId('fruit-list-table-sort-kind'));
    await act(async () => {
      calls[1]!.reject(refused);
    });
    expect(calls).toHaveLength(3);
    expect(calls[2]!.query.sort).toBeNull();
    expect(window.location.hash).not.toContain('sort=');
    expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: "This list can't be sorted that way here, so it is shown in its default order.",
    });
    await settle(calls[2]!, { rows: fruits(3), total: 3 });
    expect(table()).toBeInTheDocument();
    expect(savedSort()).toBeUndefined();
  });

  it('a saved sort the server refuses falls back to the default order once and is cleared', async () => {
    storeSort({ key: 'kind', dir: 'desc' });
    const { source, calls } = serverSource();
    renderList({ source });
    expect(calls[0]!.query.sort).toEqual({ key: 'kind', dir: 'desc' });
    await act(async () => {
      calls[0]!.reject(refused);
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.query.sort).toBeNull();
    expect(savedSort()).toBeUndefined();
    expect(window.location.hash).not.toContain('sort=');
    await settle(calls[1]!, { rows: fruits(3), total: 3 });
    expect(table()).toBeInTheDocument();
  });

  it('a sort in the URL the server refuses falls back once; a refusal without a sort shows the error, no loop', async () => {
    window.history.replaceState(null, '', '/fruit#sort=kind.asc');
    const { source, calls } = serverSource();
    renderList({ source });
    expect(calls[0]!.query.sort).toEqual({ key: 'kind', dir: 'asc' });
    await act(async () => {
      calls[0]!.reject(refused);
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.query.sort).toBeNull();
    await act(async () => {
      calls[1]!.reject(refused);
    });
    expect(calls).toHaveLength(2);
    expect(screen.getByTestId('fruit-list-state-error')).toBeInTheDocument();
  });

  it('a refusal shown for one sort never reverts the next sort the user picks', async () => {
    window.history.replaceState(null, '', '/fruit#sort=kind.asc');
    const { source, calls } = serverSource();
    renderList({ source });
    await act(async () => {
      calls[0]!.reject(refused);
    });
    // Fallen back once; choosing the refused sort again shows the error (no second fallback).
    await settle(calls[1]!, { rows: fruits(3), total: 3 });
    fireEvent.click(screen.getByTestId('fruit-list-table-sort-kind'));
    await act(async () => {
      calls[2]!.reject(refused);
    });
    expect(screen.getByTestId('fruit-list-state-error')).toBeInTheDocument();
    // A different sort, chosen while that error is on screen, is loaded, not reverted.
    window.history.replaceState(null, '', '/fruit#sort=name.asc');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await waitFor(() => expect(calls.at(-1)!.query.sort).toEqual({ key: 'name', dir: 'asc' }));
    expect(window.location.hash).toContain('sort=name.asc');
  });

  it('a refused URL sort leaves a different saved sort alone', async () => {
    storeSort({ key: 'name', dir: 'desc' });
    window.history.replaceState(null, '', '/fruit#sort=kind.asc');
    const { source, calls } = serverSource();
    renderList({ source });
    expect(calls[0]!.query.sort).toEqual({ key: 'kind', dir: 'asc' });
    await act(async () => {
      calls[0]!.reject(refused);
    });
    expect(savedSort()).toEqual({ key: 'name', dir: 'desc' });
    // The URL loses the refused sort; the list then reads with the saved one.
    await waitFor(() => expect(calls.at(-1)!.query.sort).toEqual({ key: 'name', dir: 'desc' }));
  });

  it('Columns → Reset to defaults clears a saved sort', async () => {
    storeSort({ key: 'kind', dir: 'desc' });
    const { source, calls } = serverSource();
    renderList({ source });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    fireEvent.click(screen.getByTestId('fruit-list-columns-trigger'));
    fireEvent.click(screen.getByTestId('fruit-list-columns-reset'));
    expect(savedSort()).toBeUndefined();
    expect(window.location.hash).not.toContain('sort=');
    expect(calls.at(-1)!.query.sort).toBeNull();
  });

  it('after a reset the address names the sort of the list again, as it does on load', async () => {
    const { source, calls } = serverSource();
    renderList({ source, defaultSort: { key: 'kind', dir: 'asc' } });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    expect(window.location.hash).toContain('sort=kind.asc');
    fireEvent.click(screen.getByTestId('fruit-list-columns-trigger'));
    fireEvent.click(screen.getByTestId('fruit-list-columns-reset'));
    expect(window.location.hash).toContain('sort=kind.asc');
  });
});

describe('ObjectList: columns for one visit (visitColumns, #15690)', () => {
  const security = { id: 'security', label: 'Security' };
  const VISIT_COLUMNS: ListColumn<Fruit>[] = [
    ...COLUMNS,
    { id: 'firewall', label: 'Firewall', cell: (row) => `fw ${row.id}`, chooserGroup: security },
    { id: 'encryption', label: 'Encryption', cell: (row) => `enc ${row.id}`, chooserGroup: security },
  ];
  const headers = () => within(table()).getAllByRole('columnheader').map((th) => th.textContent?.trim());
  const STORED = 'breeze.list.u1.fruit';

  it('columns of the visit are drawn, asked for and exported, and nothing is saved', async () => {
    const { source, calls, last } = serverSource();
    renderList({ source, columns: VISIT_COLUMNS, visitColumns: ['firewall'] });
    // The export of a shared list writes the columns the source was last asked for.
    expect(last().query.columns).toEqual(['name', 'kind', 'firewall']);
    await settle(last(), { rows: fruits(2), total: 2 });
    expect(headers()).toEqual(['', 'Name', 'Kind', 'Firewall']);
    expect(within(table()).getByText('fw f0')).toBeInTheDocument();
    expect(calls).toHaveLength(1);
    expect(window.localStorage.getItem(STORED)).toBeNull();

    // Unticked in the chooser: gone for this visit, still not saved.
    fireEvent.click(screen.getByTestId('fruit-list-columns-trigger'));
    expect(screen.queryByTestId('fruit-list-columns-move-up-firewall')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide Firewall' }));
    expect(headers()).toEqual(['', 'Name', 'Kind']);
    expect(within(screen.getByTestId('fruit-list-columns-group-security')).getByRole('checkbox', { name: 'Show Firewall' })).toHaveFocus();
    expect(calls.at(-1)!.query.columns).toEqual(['name', 'kind']);
    expect(window.localStorage.getItem(STORED)).toBeNull();
  });

  it("Reset clears the visit's choice too", async () => {
    const { source, last } = serverSource();
    renderList({ source, columns: VISIT_COLUMNS, visitColumns: ['firewall'] });
    await settle(last(), { rows: fruits(2), total: 2 });
    fireEvent.click(screen.getByTestId('fruit-list-columns-trigger'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show Encryption' }));
    expect(headers()).toEqual(['', 'Name', 'Kind', 'Encryption', 'Firewall']);
    fireEvent.click(screen.getByTestId('fruit-list-columns-reset'));
    expect(headers()).toEqual(['', 'Name', 'Kind']);
  });

  it('one that is not available yet is not drawn or asked for, and is once it becomes available', async () => {
    const { source, calls, last } = serverSource();
    const waiting = VISIT_COLUMNS.map((c) => (c.id === 'firewall' ? { ...c, available: () => ({ reason: 'Not offered yet' }) } : c));
    const { rerender, props } = renderList({ source, columns: waiting, visitColumns: ['firewall'] });
    expect(last().query.columns).toEqual(['name', 'kind']);
    await settle(last(), { rows: fruits(2), total: 2 });
    fireEvent.click(screen.getByTestId('fruit-list-columns-trigger'));
    const group = screen.getByTestId('fruit-list-columns-group-security');
    expect(within(group).getByTestId('fruit-list-columns-option-firewall')).toHaveTextContent('Not offered yet');
    rerender(<ObjectList {...props} columns={VISIT_COLUMNS} />);
    expect(headers()).toEqual(['', 'Name', 'Kind', 'Firewall']);
    expect(calls.at(-1)!.query.columns).toEqual(['name', 'kind', 'firewall']);
    expect(window.localStorage.getItem(STORED)).toBeNull();
  });

  it('one the list learns of after its first render is shown then', async () => {
    const { source, last } = serverSource();
    const { rerender, props } = renderList({ source, visitColumns: ['firewall'] });
    await settle(last(), { rows: fruits(2), total: 2 });
    expect(headers()).toEqual(['', 'Name', 'Kind']);
    rerender(<ObjectList {...props} columns={VISIT_COLUMNS} />);
    expect(headers()).toEqual(['', 'Name', 'Kind', 'Firewall']);
    expect(window.localStorage.getItem(STORED)).toBeNull();
  });

  it('a list without them is unchanged: same request, table and chooser', async () => {
    const { source, last } = serverSource();
    renderList({ source });
    expect(last().query.columns).toEqual(['name', 'kind']);
    await settle(last(), { rows: fruits(2), total: 2 });
    expect(headers()).toEqual(['', 'Name', 'Kind']);
    fireEvent.click(screen.getByTestId('fruit-list-columns-trigger'));
    const chooser = screen.getByTestId('fruit-list-columns');
    expect(within(chooser).getAllByRole('group').map((g) => g.getAttribute('data-testid'))).toEqual([
      'fruit-list-columns-shown', 'fruit-list-columns-hidden',
    ]);
    expect(within(chooser).getAllByTestId(/-move-(up|down)-/)).toHaveLength(4);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide Kind' }));
    const saved = JSON.parse(window.localStorage.getItem(STORED)!) as { columns: unknown };
    expect(saved.columns).toEqual([
      { id: 'name', visible: true }, { id: 'kind', visible: false }, { id: 'secret', visible: true },
    ]);
  });
});

describe('ObjectList: a sort the host says is not usable now (sortAllowed, #14316)', () => {
  const PREFS_KEY = 'breeze.list.u1.fruit';
  const savedSort = () => (JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? '{}') as { sort?: unknown }).sort;
  const noKind = (key: string) => key !== 'kind';

  it('a sort in the URL the host cannot use is not sent and leaves the URL, in one request', async () => {
    vi.mocked(showToast).mockClear();
    window.history.replaceState(null, '', '/fruit#sort=kind.desc');
    const { source, calls } = serverSource();
    renderList({ source, sortAllowed: noKind });
    expect(calls[0]!.query.sort).toBeNull();
    await waitFor(() => expect(window.location.hash).not.toContain('sort='));
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    expect(calls).toHaveLength(1);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('a sort that stops being usable leaves the URL and the next request', async () => {
    window.history.replaceState(null, '', '/fruit#sort=kind.asc');
    const { source, calls } = serverSource();
    const { rerender, props } = renderList({ source, sortAllowed: () => true });
    expect(calls[0]!.query.sort).toEqual({ key: 'kind', dir: 'asc' });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    rerender(<ObjectList {...props} sortAllowed={noKind} />);
    await waitFor(() => expect(window.location.hash).not.toContain('sort='));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.query.sort).toBeNull();
    await settle(calls[1]!, { rows: fruits(3), total: 3 });
    expect(calls).toHaveLength(2);
  });

  it('a sort in the URL the host cannot use gives way to the saved sort, which the URL then carries', async () => {
    window.localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({ v: 1, columns: [{ id: 'name', visible: true }, { id: 'kind', visible: true }], pageSize: 50, sort: { key: 'name', dir: 'asc' } }),
    );
    window.history.replaceState(null, '', '/fruit#sort=kind.desc');
    const { source, calls } = serverSource();
    renderList({ source, sortAllowed: noKind });
    expect(calls[0]!.query.sort).toEqual({ key: 'name', dir: 'asc' });
    await waitFor(() => expect(window.location.hash).toContain('sort=name.asc'));
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    expect(calls).toHaveLength(1);
    expect(savedSort()).toEqual({ key: 'name', dir: 'asc' });
  });

  it('a saved sort the host cannot use stays saved, is not written into the URL, and applies again once usable', async () => {
    window.localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({ v: 1, columns: [{ id: 'name', visible: true }, { id: 'kind', visible: true }], pageSize: 50, sort: { key: 'kind', dir: 'desc' } }),
    );
    const { source, calls } = serverSource();
    const { rerender, props } = renderList({ source, sortAllowed: noKind });
    expect(calls[0]!.query.sort).toBeNull();
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    expect(window.location.hash).not.toContain('sort=');
    expect(savedSort()).toEqual({ key: 'kind', dir: 'desc' });
    rerender(<ObjectList {...props} sortAllowed={() => true} />);
    await waitFor(() => expect(window.location.hash).toContain('sort=kind.desc'));
    expect(calls.at(-1)!.query.sort).toEqual({ key: 'kind', dir: 'desc' });
  });

  it('a saved sort the host cannot use gives way to the default one, and applies again once usable', async () => {
    window.localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({ v: 1, columns: [{ id: 'name', visible: true }, { id: 'kind', visible: true }], pageSize: 50, sort: { key: 'kind', dir: 'desc' } }),
    );
    const { source, calls } = serverSource();
    const { rerender, props } = renderList({ source, defaultSort: { key: 'name', dir: 'asc' }, sortAllowed: noKind });
    expect(calls[0]!.query.sort).toEqual({ key: 'name', dir: 'asc' });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    expect(window.location.hash).toContain('sort=name.asc');
    expect(savedSort()).toEqual({ key: 'kind', dir: 'desc' });
    rerender(<ObjectList {...props} sortAllowed={() => true} />);
    await waitFor(() => expect(window.location.hash).toContain('sort=kind.desc'));
    expect(calls.at(-1)!.query.sort).toEqual({ key: 'kind', dir: 'desc' });
  });

  it('a chosen sort stays when the saved one can be used again', async () => {
    window.localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({ v: 1, columns: [{ id: 'name', visible: true }, { id: 'kind', visible: true }], pageSize: 50, sort: { key: 'kind', dir: 'desc' } }),
    );
    window.history.replaceState(null, '', '/fruit#sort=name.asc');
    const { source, calls } = serverSource();
    const { rerender, props } = renderList({ source, defaultSort: { key: 'name', dir: 'asc' }, sortAllowed: noKind });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    rerender(<ObjectList {...props} sortAllowed={() => true} />);
    expect(window.location.hash).toContain('sort=name.asc');
    expect(calls.at(-1)!.query.sort).toEqual({ key: 'name', dir: 'asc' });
  });
});

describe('ObjectList: a static source the page loads', () => {
  const row = (id: string) => screen.queryByTestId(`fruit-list-table-row-${id}`);
  const bulkAssign = () => action({ id: 'peel', surfaces: ['bulk'] });

  it('shows the loading state until the first rows arrive, then the empty state when there are none', async () => {
    const { rerender, props } = renderList({ source: { kind: 'static', rows: [], loading: true } });
    expect(await screen.findByTestId('fruit-list-state-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('fruit-list-pager')).toBeNull();
    rerender(<ObjectList {...props} source={{ kind: 'static', rows: [], loading: false }} />);
    expect(screen.getByTestId('fruit-list-state-empty')).toBeInTheDocument();
  });

  it('keeps the rows and the ticks while the page loads again', () => {
    const { rerender, props } = renderList({ source: { kind: 'static', rows: fruits(3) } });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f1'));
    rerender(<ObjectList {...props} source={{ kind: 'static', rows: fruits(3), loading: true }} />);
    expect(row('f1')).not.toBeNull();
    expect(screen.getByTestId('fruit-list-table-select-f1')).toBeChecked();
  });

  it('shows a load error with Retry, turns bulk actions off, and Retry asks the page to load', () => {
    const onRetry = vi.fn();
    const { rerender, props } = renderList({ source: { kind: 'static', rows: fruits(3) }, actions: [bulkAssign()] });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f1'));
    const error: ListLoadError = { kind: 'network', message: 'Out of reach' };
    rerender(<ObjectList {...props} source={{ kind: 'static', rows: fruits(3), error, onRetry }} />);
    expect(screen.getByTestId('fruit-list-state-error')).toHaveTextContent('Out of reach');
    expect(row('f1')).toBeNull();
    expect(screen.getByTestId('fruit-list-bulk-action-peel')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('fruit-list-state-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('unticks a row that has left the source, and keeps the ticks of the rows still there', async () => {
    const peel = bulkAssign();
    const { rerender, props } = renderList({ source: { kind: 'static', rows: fruits(3) }, actions: [peel] });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f0'));
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f2'));
    rerender(<ObjectList {...props} source={{ kind: 'static', rows: fruits(2, 1) }} />);
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('1 selected');
    fireEvent.click(screen.getByTestId('fruit-list-bulk-action-peel'));
    await waitFor(() => expect(peel.run).toHaveBeenCalledWith(expect.objectContaining({ mode: 'ids', ids: ['f2'] }), [expect.objectContaining({ id: 'f2' })], expect.anything()));
  });

  it('the toolbar reads the ticked row ids also when the list gives no row facts', () => {
    const seen: string[][] = [];
    renderList({
      source: { kind: 'static', rows: fruits(3) },
      getRowFacts: undefined,
      toolbar: (api: ListToolbarApi) => {
        if (api.selection.mode === 'ids') seen.push(api.selection.rowIds);
        return null;
      },
    });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f0'));
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f2'));
    expect(seen[seen.length - 1]).toEqual(['f0', 'f2']);
  });

  it('a tick on another page of the source is not dropped', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    window.history.replaceState(null, '', '/fruit#size=10');
    renderList({ source: { kind: 'static', rows: fruits(15) } });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f1'));
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    expect(row('f1')).toBeNull();
    expect(row('f12')).not.toBeNull();
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('1 selected');
    vi.mocked(console.warn).mockRestore();
  });
});

describe('ObjectList: arranged rows (#14460)', () => {
  const drawnIds = () =>
    Array.from(table().querySelectorAll('tbody tr[data-row-index]')).map((tr) =>
      tr.getAttribute('data-testid')!.replace('fruit-list-table-row-', ''),
    );
  /** f2 drawn right after f0; `hide` left out. */
  const nest = (hide: string[] = []) => (rows: Fruit[]) => {
    const f2 = rows.find((r) => r.id === 'f2')!;
    const ordered = rows.flatMap((r) => (r.id === 'f2' ? [] : r.id === 'f0' ? [r, f2] : [r]));
    return ordered.filter((r) => !hide.includes(r.id)).map((row) => ({ row }));
  };

  it('draws the rows in the arranged order, and only those', async () => {
    const { source, calls } = serverSource();
    renderList({ source, arrangeRows: nest(['f1']) });
    await settle(calls[0]!, { rows: fruits(4), total: 4 });
    expect(drawnIds()).toEqual(['f0', 'f2', 'f3']);
    // The pager still counts the page the server sent.
    expect(screen.getByTestId('fruit-list-pager-range')).toHaveTextContent('1–4 of 4');
  });

  it('a list that orders its page itself keeps the page, asks nothing again, and saves no order', async () => {
    window.location.hash = '#page=2&size=25';
    const { source, calls } = serverSource();
    const ownOrder = { ...source, toServerQuery: (state: ListQueryState): Query => ({ ...state, sort: null, preset: 'ripe' }) };
    const byName = (rows: Fruit[], sort: { dir: string } | null) =>
      (sort?.dir === 'asc' ? [...rows].sort((a, b) => a.name.localeCompare(b.name)) : rows).map((row) => ({ row }));
    renderList({ source: ownOrder, arrangeRows: byName, sortsPageOnly: true });
    await settle(calls[0]!, { rows: fruits(3).reverse(), total: 60 });
    expect(drawnIds()).toEqual(['f2', 'f1', 'f0']);
    fireEvent.click(screen.getByTestId('fruit-list-table-sort-name').closest('button') ?? within(screen.getByTestId('fruit-list-table-sort-name')).getByRole('button'));
    expect(drawnIds()).toEqual(['f0', 'f1', 'f2']);
    expect(calls).toHaveLength(1);
    expect(parseListHash(window.location.hash)).toMatchObject({ page: 2, sort: { key: 'name', dir: 'asc' } });
    expect(Object.keys(window.localStorage).join()).not.toContain('fruit');
  });

  it('offers and takes only the page sizes that the source gives', async () => {
    window.location.hash = '#size=200';
    const { source, calls } = serverSource();
    renderList({ source, pageSizes: [25, 50, 100] });
    await settle(calls[0]!, { rows: fruits(3), total: 60 });
    expect(calls[0]!.query.pageSize).toBe(50);
    expect(within(screen.getByTestId('fruit-list-pager-size')).getAllByRole('option').map((option) => option.textContent)).toEqual(['25', '50', '100']);
  });

  it('with one page size there is none to choose, and the address does not name it', async () => {
    const { source, calls } = serverSource();
    renderList({ source, pageSizes: [50] });
    await settle(calls[0]!, { rows: fruits(3), total: 3 });
    expect(screen.queryByTestId('fruit-list-pager-size')).toBeNull();
    expect(window.location.hash).toBe('');
  });

  it('says what the page says when every row of it is left out, and keeps the pager', async () => {
    const { source, calls } = serverSource();
    renderList({ source, arrangeRows: () => [], nothingDrawn: <p>None on this page</p> });
    await settle(calls[0]!, { rows: fruits(3), total: 60 });
    expect(screen.getByText('None on this page')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByTestId('fruit-list-pager-next')).toBeInTheDocument();
  });

  it('"select page" ticks only the drawn rows, and arrow keys skip a row left out', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Peel' })], arrangeRows: nest(['f1']) });
    await settle(calls[0]!, { rows: fruits(4), total: 4 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('3 selected');
    expect(screen.getByTestId('fruit-list-table-select-page')).toBeChecked();
    const rowLink = (id: string) => within(screen.getByTestId(`fruit-list-table-row-${id}`)).getByRole('link');
    act(() => rowLink('f0').focus());
    fireEvent.keyDown(rowLink('f0'), { key: 'ArrowDown' });
    expect(rowLink('f2')).toHaveFocus();
    fireEvent.keyDown(rowLink('f2'), { key: 'ArrowDown' });
    expect(rowLink('f3')).toHaveFocus();
  });

  it('a ticked row the page stops drawing is unticked; drawing it again does not tick it', async () => {
    const { source, calls } = serverSource();
    const { rerender, props } = renderList({ source, actions: [action({ id: 'Peel' })], arrangeRows: nest() });
    await settle(calls[0]!, { rows: fruits(4), total: 4 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f1'));
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f3'));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('2 selected');
    rerender(<ObjectList {...props} arrangeRows={nest(['f1'])} />);
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('1 selected');
    rerender(<ObjectList {...props} arrangeRows={nest()} />);
    expect(screen.getByTestId('fruit-list-table-select-f1')).not.toBeChecked();
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('1 selected');
  });

  it('with hiddenMatchingNote, the "all matching" offer and the bar name the rows left out; "select page" still takes only the drawn (#14316)', async () => {
    const { source, calls } = serverSource();
    const note = (count: number) => `${count} out of view`;
    const { rerender, props } = renderList({ source, actions: [action({ id: 'Peel' })], arrangeRows: nest(['f1']), hiddenMatchingNote: note });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('49 selected');
    expect(screen.queryByTestId('fruit-list-bulk-note')).toBeNull();
    expect(screen.getByTestId('fruit-list-page-selected')).toHaveTextContent('All 49 on this page are selected.');
    expect(screen.getByTestId('fruit-list-matching-note')).toHaveTextContent('1 out of view');
    fireEvent.click(screen.getByTestId('fruit-list-select-all-matching'));
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('All 3,214 matching selected');
    expect(screen.getByTestId('fruit-list-bulk-note')).toHaveTextContent('1 out of view');
    // Drawn again, the row is in the set and in view: nothing to name.
    rerender(<ObjectList {...props} arrangeRows={nest()} />);
    expect(screen.getByTestId('fruit-list-table-select-f1')).toBeChecked();
    expect(screen.queryByTestId('fruit-list-bulk-note')).toBeNull();
  });

  it('without hiddenMatchingNote, the offer and the bar say nothing of the rows left out', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [action({ id: 'Peel' })], arrangeRows: nest(['f1']) });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    expect(screen.queryByTestId('fruit-list-matching-note')).toBeNull();
    fireEvent.click(screen.getByTestId('fruit-list-select-all-matching'));
    expect(screen.queryByTestId('fruit-list-bulk-note')).toBeNull();
  });

  it('an "all matching" selection keeps the rows the page stops drawing', async () => {
    const { source, calls } = serverSource();
    const { rerender, props } = renderList({ source, actions: [action({ id: 'Peel' })], arrangeRows: nest() });
    await settle(calls[0]!, { rows: fruits(50), total: 3214 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    fireEvent.click(screen.getByTestId('fruit-list-select-all-matching'));
    rerender(<ObjectList {...props} arrangeRows={nest(['f1'])} />);
    expect(screen.getByTestId('fruit-list-bulk-count')).toHaveTextContent('All 3,214 matching selected');
  });

  it('the grid body gets the arranged rows', async () => {
    const { source, calls } = serverSource();
    renderList({
      source,
      arrangeRows: nest(['f1']),
      renderBody: (rows) => <ol data-testid="grid">{rows.map((r) => <li key={r.id}>{r.id}</li>)}</ol>,
    });
    await settle(calls[0]!, { rows: fruits(4), total: 4 });
    expect(within(screen.getByTestId('grid')).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['f0', 'f2', 'f3']);
  });

  describe('the grid body and the selection', () => {
    const grid = (rows: Fruit[], selection?: BodyRowSelection<Fruit>) => (
      <ol data-testid="grid">{rows.map((r) => <li key={r.id}>{selection?.box(r)}{r.id}</li>)}</ol>
    );
    const box = (id: string) => screen.getByTestId(`fruit-list-body-select-${id}`) as HTMLInputElement;
    const count = () => screen.queryByTestId('fruit-list-bulk-count');

    it('ticks rows one by one, by range and as a page, into the bulk bar of the table', async () => {
      const { source, calls } = serverSource();
      const { rerender, props } = renderList({ source, actions: [action({ id: 'Peel' })], renderBody: grid });
      await settle(calls[0]!, { rows: fruits(5), total: 3214 });
      const page = screen.getByRole('checkbox', { name: 'Select all on this page' }) as HTMLInputElement;
      fireEvent.click(box('f1'));
      expect(count()).toHaveTextContent('1 selected');
      expect(page.indeterminate).toBe(true);
      fireEvent.click(box('f3'), { shiftKey: true });
      expect(count()).toHaveTextContent('3 selected');
      fireEvent.click(page);
      expect(count()).toHaveTextContent('5 selected');
      expect(page).toBeChecked();
      expect(screen.getByTestId('fruit-list-select-all-matching')).toBeInTheDocument();
      // The same rows are ticked when the page goes back to the table.
      rerender(<ObjectList {...props} renderBody={undefined} />);
      expect(screen.getByTestId('fruit-list-table-select-f3')).toBeChecked();
      expect(count()).toHaveTextContent('5 selected');
    });

    it('is worked with the keyboard', async () => {
      const user = userEvent.setup();
      const { source, calls } = serverSource();
      renderList({ source, actions: [action({ id: 'Peel' })], renderBody: grid });
      await settle(calls[0]!, { rows: fruits(2), total: 2 });
      box('f0').focus();
      await user.keyboard(' ');
      expect(box('f0')).toBeChecked();
      await user.tab();
      expect(box('f1')).toHaveFocus();
    });

    it('says why a row cannot be ticked', async () => {
      const { source, calls } = serverSource();
      renderList({ source, isSelectable: (row) => row.id !== 'f1' || { reason: 'Not ripe' }, renderBody: grid });
      await settle(calls[0]!, { rows: fruits(2), total: 2 });
      expect(box('f0')).toBeEnabled();
      expect(box('f1')).toBeDisabled();
      expect(box('f1')).toHaveAttribute('title', 'Not ripe');
    });

    it('draws no checkbox in a list that takes no selection', async () => {
      const { source, calls } = serverSource();
      renderList({ source, rowSelection: false, renderBody: grid });
      await settle(calls[0]!, { rows: fruits(2), total: 2 });
      expect(screen.getByTestId('grid')).toBeInTheDocument();
      expect(screen.queryByRole('checkbox')).toBeNull();
    });
  });

  it('passes each arranged row\'s lead and line to the table', async () => {
    const { source, calls } = serverSource();
    renderList({
      source,
      arrangeRows: (rows) =>
        rows.map((row) =>
          row.id === 'f0' ? { row, grouped: true, lead: <span>LEAD</span>, after: <span>LINE</span> } : { row },
        ),
    });
    await settle(calls[0]!, { rows: fruits(2), total: 2 });
    expect(screen.getByTestId('fruit-list-table-row-f0')).toHaveTextContent('LEAD');
    expect(screen.getByTestId('fruit-list-table-after-f0')).toHaveTextContent('LINE');
  });
});

describe('ObjectList and the shared load error', () => {
  const reject = async (error: unknown) => {
    const { source, calls } = serverSource();
    renderList({ source });
    await waitFor(() => expect(calls).toHaveLength(1));
    await act(async () => {
      calls[0]!.reject(error);
      await Promise.resolve();
    });
  };

  it("shows the server's message and no Retry for a refused request", async () => {
    await reject(loadErrorFromStatus(400, { error: 'Unknown filter field' }));
    expect(screen.getByTestId('fruit-list-state-error')).toHaveTextContent('Unknown filter field');
    expect(screen.queryByTestId('fruit-list-state-retry')).toBeNull();
  });

  it("offers no Retry for a 404, and Retry with the message for a 500", async () => {
    await reject(loadErrorFromStatus(404, { error: 'No such group' }));
    expect(screen.getByTestId('fruit-list-state-error')).toHaveTextContent('No such group');
    expect(screen.queryByTestId('fruit-list-state-retry')).toBeNull();
    cleanup();
    await reject(loadErrorFromStatus(500, { error: 'The queue is busy' }));
    expect(screen.getByTestId('fruit-list-state-error')).toHaveTextContent('The queue is busy');
    expect(screen.getByTestId('fruit-list-state-retry')).toBeInTheDocument();
  });

  it('draws a 403 and a timeout as their own states', async () => {
    await reject(loadErrorFromStatus(403));
    expect(screen.getByTestId('fruit-list-state-forbidden')).toBeInTheDocument();
    cleanup();
    await reject(loadErrorFromStatus(503, { error: 'Took too long', code: 'DB_STATEMENT_TIMEOUT' }));
    expect(screen.getByTestId('fruit-list-state-timeout')).toHaveTextContent('Took too long');
  });

  it('classifies a thrown response error a source did not map', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await reject(new HttpError(403, 'Forbidden'));
    const denied = screen.getByTestId('fruit-list-state-forbidden');
    expect(denied).toBeInTheDocument();
    expect(denied).not.toHaveTextContent('403');
  });

  it('shows no error when the session has ended', async () => {
    await reject(new AuthSessionExpiredError());
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    await reject(loadErrorFromThrown(new AuthSessionExpiredError()));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('takes the same error from a static source', () => {
    const onRetry = vi.fn();
    renderList({
      source: { kind: 'static', rows: [], error: loadErrorFromStatus(400, { error: 'Unknown filter field' }), onRetry },
    });
    expect(screen.getByTestId('fruit-list-state-error')).toHaveTextContent('Unknown filter field');
    expect(screen.queryByTestId('fruit-list-state-retry')).toBeNull();
  });
});

describe('ObjectList: a quiet re-read (refreshToken)', () => {
  it('replaces the rows in place: ticks stay, nothing is busy, and a failure leaves the rows', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { source, calls } = serverSource();
    const { props, rerender } = renderList({ source, refreshToken: 0 });
    await settle(calls[0]!, { rows: fruits(2), total: 2 });
    fireEvent.click(screen.getByTestId('fruit-list-table-select-f0'));

    rerender(<ObjectList {...props} refreshToken={1} />);
    expect(calls).toHaveLength(2);
    expect(table()).not.toHaveAttribute('aria-busy');
    await settle(calls[1]!, { rows: [{ ...fruits(1)[0]!, name: 'Renamed' }, fruits(1, 1)[0]!], total: 2 });
    expect(within(table()).getByText('Renamed')).toBeInTheDocument();
    expect(screen.getByTestId('fruit-list-table-select-f0')).toBeChecked();

    rerender(<ObjectList {...props} refreshToken={2} />);
    await act(async () => { calls[2]!.reject(new Error('offline')); });
    expect(within(table()).getByText('Renamed')).toBeInTheDocument();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('ObjectList: a quiet re-read that failed', () => {
  const stale = () => screen.queryByTestId('fruit-list-stale');
  const fail = (call: { reject(err: unknown): void }, err: unknown = new Error('offline')) => act(async () => { call.reject(err); });
  /** A list whose re-read after an action failed. */
  const showStale = async () => {
    const { source, calls } = serverSource();
    const { props, rerender } = renderList({ source, refreshToken: 0 });
    await settle(calls[0]!, { rows: fruits(2), total: 2 });
    expect(stale()).toBeNull();
    rerender(<ObjectList {...props} refreshToken={1} />);
    expect(stale()).toBeNull();
    await fail(calls[1]!);
    return { calls, rerender, props };
  };
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.mocked(console.warn).mockRestore(); });

  it('is said above the rows, which stay; Retry reads them again in place', async () => {
    const { calls } = await showStale();
    expect(stale()).toHaveTextContent('This could not be refreshed. What is shown may be out of date.');
    expect(within(table()).getAllByRole('row').length).toBeGreaterThan(1);
    const retry = screen.getByTestId('fruit-list-stale-retry');
    fireEvent.click(retry);
    expect(calls).toHaveLength(3);
    // Still there, and it takes no second press, until the answer comes.
    expect(retry).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(retry);
    expect(calls).toHaveLength(3);
    expect(table()).toBeInTheDocument();
    expect(table()).not.toHaveAttribute('aria-busy');
    await settle(calls[2]!, { rows: [{ ...fruits(1)[0]!, name: 'Renamed' }], total: 1 });
    expect(within(table()).getByText('Renamed')).toBeInTheDocument();
    expect(stale()).toBeNull();
  });

  it('a Retry that fails too can be pressed again', async () => {
    const { calls } = await showStale();
    fireEvent.click(screen.getByTestId('fruit-list-stale-retry'));
    await fail(calls[2]!);
    expect(screen.getByTestId('fruit-list-stale-retry')).not.toHaveAttribute('aria-disabled');
    fireEvent.click(screen.getByTestId('fruit-list-stale-retry'));
    expect(calls).toHaveLength(4);
  });

  it('is gone after the next action whose re-read works, and after another read of the list', async () => {
    const { calls, rerender, props } = await showStale();
    rerender(<ObjectList {...props} refreshToken={2} />);
    await settle(calls[2]!, { rows: fruits(2), total: 2 });
    expect(stale()).toBeNull();

    rerender(<ObjectList {...props} refreshToken={3} />);
    await fail(calls[3]!);
    expect(stale()).toBeInTheDocument();
    rerender(<ObjectList {...props} refreshToken={3} sourceKey="other" />);
    expect(stale()).toBeNull();
    await settle(calls[4]!, { rows: fruits(1), total: 1 });
    expect(stale()).toBeNull();
  });

  it('a read that starts while Retry is on its way ends it, and the button is free again', async () => {
    const { calls } = await showStale();
    fireEvent.click(screen.getByTestId('fruit-list-stale-retry'));
    fireEvent.click(within(table()).getByRole('button', { name: /Name/ }));
    await waitFor(() => expect(calls).toHaveLength(4));
    expect(screen.queryByTestId('fruit-list-stale-retry')?.getAttribute('aria-disabled') ?? null).toBeNull();
    await settle(calls[3]!, { rows: fruits(2), total: 2 });
    expect(stale()).toBeNull();
  });

  it('says nothing for a session that ended: the login page is on its way', async () => {
    const { source, calls } = serverSource();
    const { props, rerender } = renderList({ source, refreshToken: 0 });
    await settle(calls[0]!, { rows: fruits(2), total: 2 });
    rerender(<ObjectList {...props} refreshToken={1} />);
    await fail(calls[1]!, new AuthSessionExpiredError());
    expect(stale()).toBeNull();
  });
});

describe('ObjectList after Retry', () => {
  it('shows the loading state at once and keeps focus in the list', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await waitFor(() => expect(calls).toHaveLength(1));
    await act(async () => {
      calls[0]!.reject({ kind: 'network', message: 'down' } satisfies ListLoadError);
      await Promise.resolve();
    });
    const retry = screen.getByTestId('fruit-list-state-retry');
    retry.focus();
    await act(async () => void fireEvent.click(retry));
    expect(screen.getByTestId('fruit-list-state-loading')).toBeInTheDocument();
    const region = screen.getByRole('group', { name: 'Fruit' });
    expect(region).toHaveFocus();
    await settle(calls[1]!, { rows: fruits(2), total: 2 });
    expect(within(region).getByRole('table')).toBeInTheDocument();
    expect(region).toHaveFocus();
  });
});

describe('ObjectList: a filter that cannot be applied', () => {
  const RIPE = { operator: 'AND', conditions: [{ field: 'ripe', operator: 'equals', value: 'yes' }] } as unknown as FilterConditionGroup;
  const BAD = encodeListFilter({ operator: 'AND', conditions: [{ nope: true }] } as unknown as FilterConditionGroup);
  const open = (hash: string) => window.history.replaceState(null, '', `/fruit${hash}`);
  const goTo = (hash: string) =>
    act(() => {
      open(hash);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
  const probe = (): { api: () => ListToolbarApi; toolbar: (api: ListToolbarApi) => null } => {
    let seen: ListToolbarApi | null = null;
    return { api: () => seen!, toolbar: (api) => ((seen = api), null) };
  };

  it('an unreadable filter sends no request and draws no rows', async () => {
    open(`#filters=${BAD}`);
    const { source } = serverSource();
    renderList({ source });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(source.load).not.toHaveBeenCalled();
    expect(screen.getByTestId('fruit-list-state-unreadable')).toHaveTextContent("This link's filter cannot be applied here");
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByTestId('fruit-list-pager')).toBeNull();
    // The sort and page size a copied link carries are still written, beside the untouched filter.
    expect(parseListHash(window.location.hash)).toMatchObject({ unreadableFilter: BAD, pageSize: 50 });
  });

  it('a static source draws no rows either', async () => {
    open(`#filters=${BAD}`);
    renderList({ source: { kind: 'static', rows: fruits(3) } });
    expect(screen.getByTestId('fruit-list-state-unreadable')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    await userEvent.click(screen.getByTestId('fruit-list-state-clear-filters'));
    expect(within(table()).getByText('Fruit 0')).toBeInTheDocument();
  });

  it('the bulk bar and "all matching" are unavailable', async () => {
    const { source, last, calls } = serverSource();
    const { api, toolbar } = probe();
    renderList({ source, toolbar, actions: [action({ id: 'wash' })] });
    await settle(last(), { rows: fruits(50), total: 120 });
    await userEvent.click(within(table()).getAllByRole('checkbox')[0]!);
    expect(screen.getByTestId('fruit-list-select-all-matching')).toBeInTheDocument();
    expect(screen.getByTestId('fruit-list-bulk')).toBeInTheDocument();
    goTo(`#filters=${BAD}`);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByTestId('fruit-list-select-all-matching')).toBeNull();
    expect(screen.queryByTestId('fruit-list-bulk')).toBeNull();
    expect(api()).toMatchObject({ filter: null, unreadable: true, held: true, selection: { mode: 'ids', rowIds: [] } });
    expect(calls).toHaveLength(1);
  });

  it('Clear loads the list', async () => {
    open(`#filters=${BAD}&q=kiwi`);
    const { source, calls, last } = serverSource();
    renderList({ source });
    await userEvent.click(screen.getByTestId('fruit-list-state-clear-filters'));
    expect(calls).toHaveLength(1);
    expect(last().query).toMatchObject({ filter: null, search: '' });
    expect(window.location.hash).not.toContain('filters=');
    await settle(last(), { rows: fruits(2), total: 2 });
    expect(table()).toBeInTheDocument();
    // The button is gone; keyboard focus stays in the list.
    expect(document.activeElement).not.toBe(document.body);
  });

  it('an edit loads the list with the new filter', async () => {
    open(`#filters=${BAD}`);
    const { source, last, calls } = serverSource();
    const { api, toolbar } = probe();
    renderList({ source, toolbar });
    act(() => api().setSearch('kiwi'));
    expect(calls).toHaveLength(0);
    act(() => api().setFilter(RIPE));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(last().query).toMatchObject({ filter: RIPE, search: 'kiwi' });
  });

  it('a filter supports refuses is held the same way', async () => {
    open(`#filters=${encodeListFilter(RIPE)}`);
    const { source, calls } = serverSource();
    const { api, toolbar } = probe();
    const supports = vi.fn(() => ({ ok: false as const, unsupported: [{ path: [0], reason: 'Not here' }] }));
    renderList({ source: { ...source, supports }, toolbar });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls).toHaveLength(0);
    expect(supports).toHaveBeenCalledWith(RIPE);
    expect(screen.getByTestId('fruit-list-state-unreadable')).toBeInTheDocument();
    expect(api()).toMatchObject({ filter: RIPE, unreadable: false, held: true });
    await userEvent.click(screen.getByTestId('fruit-list-state-clear-filters'));
    expect(calls).toHaveLength(1);
  });

  it('a source that does not say what it supports takes no filter at all', async () => {
    open(`#filters=${encodeListFilter(RIPE)}`);
    const { source, calls } = serverSource();
    const { supports: _none, ...silent } = source;
    renderList({ source: silent });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls).toHaveLength(0);
    expect(screen.getByTestId('fruit-list-state-unreadable')).toBeInTheDocument();
    cleanup();
    renderList({ source: { kind: 'static', rows: fruits(3) } });
    expect(screen.getByTestId('fruit-list-state-unreadable')).toBeInTheDocument();
    // Saying yes without a way to apply it is not enough for rows held in the browser.
    cleanup();
    renderList({ source: { kind: 'static', rows: fruits(3), supports: () => ({ ok: true }) } });
    expect(screen.getByTestId('fruit-list-state-unreadable')).toBeInTheDocument();
  });

  const LEGACY = {
    ripe: (values: string[]) =>
      values[0] === '1' ? { field: 'ripe', operator: 'equals' as const, value: 'yes' } : null,
  };

  it('the first request uses the translated filter', async () => {
    open('#ripe=1&page=2&keep=x');
    const { source, calls } = serverSource();
    renderList({ source, legacyFilterKeys: LEGACY });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toMatchObject({ filter: RIPE, page: 2 });
    expect(window.location.hash).not.toContain('ripe=');
    expect(window.location.hash).toContain('keep=x');
  });

  it('an organization switch or Back translates again', async () => {
    const { source, calls, last } = serverSource();
    renderList({ source, legacyFilterKeys: LEGACY });
    await settle(last(), { rows: fruits(1), total: 1 });
    goTo('#ripe=1');
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(last().query).toMatchObject({ filter: RIPE });
    expect(window.location.hash).not.toContain('ripe=');
    // The switch keeps the page mounted, writes the kept hash and announces it.
    act(() => {
      useOrgStore.setState({ currentOrgId: 'org-b', allOrgs: false } as never);
      open('#ripe=maybe');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.getByTestId('fruit-list-state-unreadable')).toBeInTheDocument();
    expect(parseListHash(window.location.hash).unreadableFilter).toBeTruthy();
  });
});

describe('ObjectList: rows of an earlier filter are not acted on', () => {
  const RIPE = { operator: 'AND', conditions: [{ field: 'ripe', operator: 'equals', value: 'yes' }] } as unknown as FilterConditionGroup;
  const open = (hash: string) => window.history.replaceState(null, '', `/fruit${hash}`);
  let api: ListToolbarApi;
  const toolbar = (next: ListToolbarApi) => ((api = next), null);
  const pageBox = () => within(table()).getAllByRole('checkbox')[0]!;
  const offered = () => screen.queryByTestId('fruit-list-select-all-matching');

  it('after a link that cannot be read, a new filter offers nothing until its own rows arrive', async () => {
    const { source, calls, last } = serverSource();
    renderList({ source, toolbar, actions: [action({ id: 'wash' })] });
    await settle(last(), { rows: fruits(50), total: 5000 });
    act(() => {
      open('#filters=broken');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    act(() => api.setFilter(RIPE));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(api.rowsCurrent).toBe(false);
    fireEvent.click(pageBox());
    fireEvent.click(within(table()).getAllByRole('checkbox')[1]!);
    expect(offered()).toBeNull();
    expect(screen.queryByTestId('fruit-list-bulk')).toBeNull();
    await settle(last(), { rows: fruits(50, 100), total: 80 });
    expect(api.rowsCurrent).toBe(true);
    expect(api.selection).toEqual({ mode: 'ids', rowIds: [] });
    fireEvent.click(pageBox());
    expect(offered()).toHaveTextContent('80');
  });

  it.each<[string, () => void]>([
    ['filter', () => api.setFilter(RIPE)],
    ['search', () => api.setSearch('kiwi')],
    ['class', () => api.setClass('green')],
    ['groups', () => api.setGroupIds(['g1'])],
  ])('a changed %s drops "all matching" at once and offers it again with the new query', async (_name, change) => {
    const { source, calls, last } = serverSource();
    renderList({ source, toolbar, actions: [action({ id: 'wash' })] });
    await settle(last(), { rows: fruits(50), total: 5000 });
    fireEvent.click(pageBox());
    fireEvent.click(offered()!);
    expect(api.selection.mode).toBe('matching');
    act(change);
    expect(api.selection).toEqual({ mode: 'ids', rowIds: [] });
    expect(api.rowsCurrent).toBe(false);
    // Before the request is even sent, and while it runs.
    fireEvent.click(pageBox());
    expect(offered()).toBeNull();
    await waitFor(() => expect(calls).toHaveLength(2));
    fireEvent.click(pageBox());
    expect(offered()).toBeNull();
    expect(api.selection).toEqual({ mode: 'ids', rowIds: [] });
    await settle(last(), { rows: fruits(50), total: 70 });
    fireEvent.click(pageBox());
    expect(offered()).toHaveTextContent('70');
  });

  it('a page turn, a sort and a change the query does not see keep the actions', async () => {
    const { source, calls, last } = serverSource();
    const trimmed = { ...source, toServerQuery: (s: ListQueryState) => source.toServerQuery({ ...s, search: s.search.trim() }) };
    renderList({ source: trimmed, toolbar, actions: [action({ id: 'wash' })] });
    await settle(last(), { rows: fruits(50), total: 5000 });
    act(() => api.setSearch(' '));
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls).toHaveLength(1);
    expect(api.rowsCurrent).toBe(true);
    fireEvent.click(pageBox());
    expect(offered()).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(api.rowsCurrent).toBe(true);
    expect(screen.getByTestId('fruit-list-bulk')).toBeInTheDocument();
  });

  it('another organization shows none of the last one’s rows', async () => {
    const { source, last } = serverSource();
    renderList({ source, toolbar });
    await settle(last(), { rows: fruits(50), total: 5000 });
    act(() => useOrgStore.setState({ currentOrgId: 'org-b', allOrgs: false } as never));
    expect(api.rowsCurrent).toBe(false);
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('the filter object stays the same while its content does', async () => {
    open(`#filters=${encodeListFilter(RIPE)}`);
    renderList({ toolbar });
    const first = api.filter;
    expect(first).toEqual(RIPE);
    act(() => api.setSearch('kiwi'));
    act(() => window.dispatchEvent(new HashChangeEvent('hashchange')));
    act(() => api.setFilter(structuredClone(RIPE)));
    expect(api.filter).toBe(first);
  });
});

describe('ObjectList: a static source that filters by its own rule (matches)', () => {
  const rows = [...fruits(2), ...fruits(1, 2, 'rock')];
  const KIND = { operator: 'AND', conditions: [{ field: 'kind', operator: 'equals', value: 'rock' }] } as unknown as FilterConditionGroup;
  const source = {
    kind: 'static' as const,
    rows,
    supports: (): FilterSupport => ({ ok: true }),
    matches: (row: Fruit, state: ListQueryState) => {
      const first = state.filter?.conditions[0];
      return (!first || !('field' in first) || row.kind === first.value) && row.name.includes(state.search);
    },
  };

  it('draws, counts and pages only the rows that match filter and search', async () => {
    let api!: ListToolbarApi;
    renderList({ source, toolbar: (next) => ((api = next), null) });
    expect(within(table()).getAllByRole('row')).toHaveLength(4);
    act(() => api.setFilter(KIND));
    expect(within(table()).getAllByRole('row')).toHaveLength(2);
    expect(table()).toHaveAttribute('aria-rowcount', '2');
    act(() => api.setSearch('none of them'));
    expect(screen.getByTestId('fruit-list-state-no-match')).toBeInTheDocument();
  });

  it('a ticked row that stops matching is unticked', async () => {
    let api!: ListToolbarApi;
    const props = { toolbar: (next: ListToolbarApi) => ((api = next), null) };
    const view = renderList({ source: { ...source, matches: (r: Fruit) => r.kind === 'apple' }, ...props });
    fireEvent.click(within(table()).getAllByRole('checkbox')[1]!);
    expect(api.selection).toEqual({ mode: 'ids', rowIds: ['f0'] });
    const changed = rows.map((r) => (r.id === 'f0' ? { ...r, kind: 'rock' as const } : r));
    view.rerender(<ObjectList {...view.props} source={{ ...source, rows: changed, matches: (r: Fruit) => r.kind === 'apple' }} />);
    expect(api.selection).toEqual({ mode: 'ids', rowIds: [] });
  });
});

describe('ObjectList: ticks that come back (#15675)', () => {
  const makeStore = (value: unknown = null) => {
    const store: ListSelectionStore<Fruit, Query> & { read: Mock; onRestored: Mock; onChanged: Mock } = {
      read: vi.fn(() => value), ref: { current: null }, onRestored: vi.fn(), onChanged: vi.fn(),
    };
    return store;
  };
  const box = (id: string) => screen.queryByTestId(`fruit-list-table-select-${id}`);
  const count = () => screen.queryByTestId('fruit-list-bulk-count')?.textContent;
  /** Two ticks on page 1 and one on page 2, as the store of the browser gives them back. */
  async function storedTicks(hash = '') {
    window.history.replaceState(null, '', `/fruit${hash}`);
    const { source, last } = serverSource();
    const store = makeStore();
    const view = renderList({ source, selectionStore: store, actions: [action({ id: 'eat' })] });
    await settle(last(), { rows: fruits(50), total: 60 });
    fireEvent.click(box('f1')!);
    fireEvent.click(box('f0')!);
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    await settle(last(), { rows: fruits(10, 50), total: null });
    fireEvent.click(box('f55')!);
    const value = JSON.parse(JSON.stringify(store.ref.current!()));
    view.unmount();
    expect(store.ref.current).toBeNull();
    window.history.replaceState(null, '', `/fruit${hash}`);
    return value;
  }

  it('ticks rows of two pages again after the first answer, once', async () => {
    const value = await storedTicks();
    const { source, last } = serverSource();
    const store = makeStore(value);
    const eat = action({ id: 'eat' });
    renderList({ source, selectionStore: store, actions: [eat] });
    expect(store.read).not.toHaveBeenCalled();
    await settle(last(), { rows: fruits(50), total: 60 });
    expect(count()).toBe('3 selected');
    expect(box('f0')).toBeChecked();
    expect(screen.getByTestId('fruit-list-live')).toHaveTextContent('3 selected');
    fireEvent.click(screen.getByTestId('fruit-list-bulk-action-eat'));
    expect(vi.mocked(eat.run).mock.calls[0]![0]).toMatchObject({ mode: 'ids', ids: ['f1', 'f0', 'f55'] });
    expect(store.onRestored).toHaveBeenCalledTimes(1);
    expect(store.onChanged).not.toHaveBeenCalled();
    // Cleared by the person: it stays so, and the page hears of it.
    fireEvent.click(screen.getByTestId('fruit-list-bulk-clear'));
    expect(store.onChanged).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    await settle(last(), { rows: fruits(10, 50), total: null });
    expect(count()).toBeUndefined();
    expect(store.read).toHaveBeenCalledTimes(1);
  });

  it('restores after the address was read, not before: under the filter in the hash', async () => {
    const value = await storedTicks('#q=fruit');
    const { source, last } = serverSource();
    const store = makeStore(value);
    renderList({ source, selectionStore: store });
    expect(last().query).toMatchObject({ search: 'fruit' });
    await settle(last(), { rows: fruits(50), total: 60 });
    expect(count()).toBe('3 selected');
  });

  it('ticks nothing under another search, and the list works as always', async () => {
    const value = await storedTicks();
    window.history.replaceState(null, '', '/fruit#q=pear');
    const { source, last } = serverSource();
    const store = makeStore(value);
    renderList({ source, selectionStore: store });
    await settle(last(), { rows: fruits(50), total: 60 });
    expect(count()).toBeUndefined();
    expect(store.onRestored).not.toHaveBeenCalled();
    fireEvent.click(box('f3')!);
    expect(count()).toBe('1 selected');
    // Those are the person's own now: nothing stored takes their place later.
    expect(store.onChanged).toHaveBeenCalledTimes(1);
  });

  it('the bar and the action count a row as it is now', async () => {
    const value = await storedTicks();
    const { source, last } = serverSource();
    renderList({ source, selectionStore: makeStore(value), actions: [action({ id: 'eat', minTargets: 3 })] });
    // f1 is no apple any more: the action does not take it, so two are left of the three it needs.
    await settle(last(), { rows: fruits(50).map((f) => (f.id === 'f1' ? { ...f, kind: 'rock' as const } : f)), total: 60 });
    expect(count()).toBe('3 selected');
    expect(screen.getByTestId('fruit-list-bulk-action-eat')).toHaveAttribute('aria-disabled', 'true');
  });

  it('a row that the page does not draw is not ticked in secret', async () => {
    const value = await storedTicks();
    const { source, last } = serverSource();
    renderList({ source, selectionStore: makeStore(value), arrangeRows: (rows) => rows.filter((r) => r.id !== 'f1').map((row) => ({ row })) });
    await settle(last(), { rows: fruits(50), total: 60 });
    expect(count()).toBe('2 selected');
  });

  it('waits for what the list learns after its first rows (a review list its group)', async () => {
    const { source, last } = serverSource();
    const store = makeStore();
    const view = renderList({ source, selectionStore: store, selectionKey: 'group-1' });
    await settle(last(), { rows: fruits(50), total: 60 });
    fireEvent.click(box('f1')!);
    const value = JSON.parse(JSON.stringify(store.ref.current!()));
    view.unmount();
    const again = serverSource();
    const next = makeStore(value);
    const { rerender, props } = renderList({ source: again.source, selectionStore: next });
    await settle(again.last(), { rows: fruits(50), total: 60 });
    expect(count()).toBeUndefined();
    rerender(<ObjectList {...props} selectionKey="group-1" />);
    expect(count()).toBe('1 selected');
    expect(next.read).toHaveBeenCalledTimes(1);
  });

  it('a selection that waits is not ticked once the page says that it is over', async () => {
    const { source, last } = serverSource();
    const store = makeStore();
    const view = renderList({ source, selectionStore: store, selectionKey: 'group-1' });
    await settle(last(), { rows: fruits(50), total: 60 });
    fireEvent.click(box('f1')!);
    const value = JSON.parse(JSON.stringify(store.ref.current!()));
    view.unmount();
    const again = serverSource();
    const stillStored = vi.fn(() => false);
    const next = { ...makeStore(value), stillStored };
    const { rerender, props } = renderList({ source: again.source, selectionStore: next });
    await settle(again.last(), { rows: fruits(50), total: 60 });
    rerender(<ObjectList {...props} selectionKey="group-1" />);
    expect(stillStored).toHaveBeenCalledTimes(1);
    expect(count()).toBeUndefined();
    // Over for good.
    stillStored.mockReturnValue(true);
    rerender(<ObjectList {...props} selectionKey="group-2" />);
    rerender(<ObjectList {...props} selectionKey="group-1" />);
    expect(count()).toBeUndefined();
    expect(next.onRestored).not.toHaveBeenCalled();
  });

  it('a change after the selection was handed out is told: the stored one is no longer this one', async () => {
    const { source, last } = serverSource();
    const store = makeStore();
    renderList({ source, selectionStore: store });
    await settle(last(), { rows: fruits(50), total: 60 });
    fireEvent.click(box('f1')!);
    fireEvent.click(box('f2')!);
    expect(store.onChanged).not.toHaveBeenCalled();
    store.ref.current!();
    expect(store.onChanged).not.toHaveBeenCalled();
    fireEvent.click(box('f2')!);
    expect(store.onChanged).toHaveBeenCalledTimes(1);
  });

  it('nothing takes the place of ticks made before the store was there', async () => {
    const value = await storedTicks();
    const { source, last } = serverSource();
    const { rerender, props } = renderList({ source });
    await settle(last(), { rows: fruits(50), total: 60 });
    fireEvent.click(box('f7')!);
    const store = makeStore(value);
    rerender(<ObjectList {...props} selectionStore={store} />);
    expect(count()).toBe('1 selected');
    expect(store.read).not.toHaveBeenCalled();
    expect(store.onChanged).toHaveBeenCalledTimes(1);
  });

  it('a list without row selection reads nothing', async () => {
    const { source, last } = serverSource();
    const store = makeStore(await storedTicks());
    renderList({ source, selectionStore: store, rowSelection: false });
    await settle(last(), { rows: fruits(50), total: 60 });
    expect(store.read).not.toHaveBeenCalled();
  });
});

describe('what the live region says of the rows', () => {
  const live = () => screen.getByTestId('fruit-list-live');

  it('the range after a change of page, and not at the first read', async () => {
    const user = userEvent.setup();
    const { source, last } = serverSource();
    renderList({ source });
    await act(async () => last().resolve({ rows: fruits(50), total: 120 }));
    expect(live()).toBeEmptyDOMElement();
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    expect(live()).toBeEmptyDOMElement();
    await act(async () => last().resolve({ rows: fruits(50, 50), total: 120 }));
    expect(live()).toHaveTextContent('51–100 of 120');
    // Once: the pager of a list with a live region of its own only shows the range.
    expect(screen.getByTestId('fruit-list-pager-range')).toHaveTextContent('51–100 of 120');
    expect(screen.getAllByRole('status')).toEqual([live()]);
  });

  it('that nothing was found after a search', async () => {
    const { source, last } = serverSource();
    renderList({ source });
    await act(async () => last().resolve({ rows: fruits(3), total: 3 }));
    act(() => { window.location.hash = '#q=kiwi'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await waitFor(() => expect(last().query.search).toBe('kiwi'));
    await act(async () => last().resolve({ rows: [], total: 0 }));
    expect(live()).toHaveTextContent('No fruits match');
  });
});
