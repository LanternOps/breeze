import { StrictMode } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthSessionExpiredError, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { ObjectList, type ObjectListProps } from './ObjectList';
import type { ListColumn, ListLoadError, ListQueryState, Page } from './types';

vi.mock('../Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

interface Pear { id: string; name: string }
const pears = (count: number, from = 0): Pear[] =>
  Array.from({ length: count }, (_, i) => ({ id: `p${from + i}`, name: `Pear ${from + i}` }));

const COLUMNS: ListColumn<Pear>[] = [{ id: 'name', label: 'Name', cell: (row) => row.name, sortKey: 'name', locked: true, card: 'title' }];

interface Call { query: ListQueryState; resolve(page: Page<Pear>): void; reject(err: unknown): void }

function serverSource() {
  const calls: Call[] = [];
  return {
    calls,
    source: {
      kind: 'server' as const,
      supports: () => ({ ok: true as const }),
      toServerQuery: (state: ListQueryState) => state,
      load: (query: ListQueryState) => new Promise<Page<Pear>>((resolve, reject) => { calls.push({ query, resolve, reject }); }),
    },
  };
}

const answer = (call: Call, page: Page<Pear>) => act(async () => { call.resolve(page); });
const fail = (call: Call, err: unknown = { kind: 'network', message: 'offline' } satisfies ListLoadError) =>
  act(async () => { call.reject(err); });

type Props = ObjectListProps<Pear, ListQueryState>;
function renderList(overrides: Partial<Props>, strict = false) {
  const props: Props = {
    listId: 'pears', label: 'Pears', object: 'pears', columns: COLUMNS, defaultColumns: ['name'],
    source: serverSource().source, getRowId: (row) => row.id, testId: 'pears', ...overrides,
  };
  const draw = (more: Partial<Props>) => (strict ? <StrictMode><ObjectList {...props} {...more} /></StrictMode> : <ObjectList {...props} {...more} />);
  const view = render(draw({}));
  return { change: (more: Partial<Props>) => view.rerender(draw(more)) };
}

const table = () => screen.getByRole('table', { name: 'Pears' });
const stale = () => screen.queryByTestId('pears-stale');

beforeEach(() => {
  window.history.replaceState(null, '', '/pears');
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('an empty list whose re-read failed', () => {
  it.each([
    ['nothing is there', '', 'pears-state-empty'],
    ['nothing matches', '#q=kiwi', 'pears-state-no-match'],
  ])('says that it could not be refreshed when %s, and Retry reads it again', async (_name, hash, state) => {
    window.history.replaceState(null, '', `/pears${hash}`);
    const { source, calls } = serverSource();
    const { change } = renderList({ source, refreshToken: 0 });
    await answer(calls[0]!, { rows: [], total: 0 });
    expect(stale()).toBeNull();

    change({ refreshToken: 1 });
    await fail(calls[1]!);
    expect(screen.getByTestId(state)).toBeInTheDocument();
    expect(stale()).toHaveTextContent('This could not be refreshed. What is shown may be out of date.');

    fireEvent.click(screen.getByTestId('pears-stale-retry'));
    expect(calls).toHaveLength(3);
    await answer(calls[2]!, { rows: pears(1), total: 1 });
    expect(stale()).toBeNull();
    expect(within(table()).getByText('Pear 0')).toBeInTheDocument();
  });

  it('is not said beside an error, a refusal or the loading state', async () => {
    const { source, calls } = serverSource();
    const { change } = renderList({ source, refreshToken: 0 });
    await answer(calls[0]!, { rows: [], total: 0 });
    change({ refreshToken: 1 });
    await fail(calls[1]!);
    expect(stale()).toBeInTheDocument();

    change({ refreshToken: 1, narrowKey: 'x', source: { ...source, toServerQuery: (s: ListQueryState) => ({ ...s, search: 'x' }) } });
    await fail(calls[2]!);
    expect(screen.getByTestId('pears-state-error')).toBeInTheDocument();
    expect(stale()).toBeNull();

    fireEvent.click(screen.getByTestId('pears-state-retry'));
    await fail(calls[3]!, { kind: 'forbidden', message: 'No access' });
    expect(screen.getByTestId('pears-state-forbidden')).toBeInTheDocument();
    expect(stale()).toBeNull();

    change({ refreshToken: 1, sourceKey: 'other' });
    expect(await screen.findByTestId('pears-state-loading')).toBeInTheDocument();
    expect(stale()).toBeNull();
  });
});

describe('a page that could not be read', () => {
  /** 120 pears, page 2 shown, page 3 refused. */
  const failedPage3 = async (overrides: Partial<Props> = {}, err?: unknown) => {
    const { source, calls } = serverSource();
    const list = renderList({ source, ...overrides });
    await answer(calls[0]!, { rows: pears(50), total: 120 });
    fireEvent.click(screen.getByTestId('pears-pager-page-2'));
    await answer(calls[1]!, { rows: pears(50, 50), total: null });
    fireEvent.click(screen.getByTestId('pears-pager-page-3'));
    await fail(calls[2]!, err);
    return { calls, ...list };
  };

  it.each([
    ['the table', {}],
    ['a body of its own', { renderBody: (rows: Pear[]) => <ul>{rows.map((r) => <li key={r.id}>{r.name}</li>)}</ul> }],
  ])('keeps the pager: Previous goes back to the page before, with %s', async (_name, overrides) => {
    const { calls } = await failedPage3(overrides);
    expect(screen.getByTestId('pears-state-error')).toBeInTheDocument();
    // No row of page 3 is on screen, so no range of them is named.
    expect(screen.getByTestId('pears-pager-range')).toHaveTextContent(/^Page 3$/);
    expect(calls).toHaveLength(3);

    fireEvent.click(screen.getByTestId('pears-pager-prev'));
    expect(window.location.hash).toContain('page=2');
    expect(calls).toHaveLength(4);
    expect(calls[3]!.query.page).toBe(2);
    await answer(calls[3]!, { rows: pears(50, 50), total: null });
    expect(screen.queryByTestId('pears-state-error')).toBeNull();
    expect(screen.getAllByText('Pear 50').length).toBeGreaterThan(0);
    expect(screen.getByTestId('pears-pager-range')).toHaveTextContent('51–100 of 120');
  });

  it('the page numbers work too', async () => {
    const { calls } = await failedPage3();
    fireEvent.click(screen.getByTestId('pears-pager-page-1'));
    expect(calls.at(-1)!.query.page).toBe(1);
  });

  it('a timeout keeps it, a refusal for the whole list does not', async () => {
    const { calls } = await failedPage3({}, { kind: 'timeout', message: '' });
    expect(screen.getByTestId('pears-pager-prev')).not.toHaveAttribute('aria-disabled');
    fireEvent.click(screen.getByTestId('pears-state-retry'));
    await fail(calls[3]!, { kind: 'forbidden', message: 'No access' });
    expect(screen.queryByTestId('pears-pager-range')).toBeNull();
  });

  it('without a known total it offers the way back, not a page after the one that failed', async () => {
    const { source, calls } = serverSource();
    renderList({ source });
    await answer(calls[0]!, { rows: pears(50), total: null });
    fireEvent.click(screen.getByTestId('pears-pager-next'));
    await fail(calls[1]!);
    expect(screen.getByTestId('pears-pager-prev')).not.toHaveAttribute('aria-disabled');
    expect(screen.getByTestId('pears-pager-next')).toHaveAttribute('aria-disabled', 'true');
  });

  it('a list whose first read failed has none, nor one whose first read of another set failed', async () => {
    const { source, calls } = serverSource();
    renderList({ source, toolbar: (api) => <button type="button" onClick={() => api.setClass('green')}>Green</button> });
    await fail(calls[0]!);
    expect(screen.queryByTestId('pears-pager-prev')).toBeNull();
    fireEvent.click(screen.getByTestId('pears-state-retry'));
    await answer(calls[1]!, { rows: pears(50), total: 120 });
    fireEvent.click(screen.getByRole('button', { name: 'Green' }));
    await fail(calls.at(-1)!);
    // 120 was the number of another set of rows.
    expect(screen.queryByTestId('pears-pager-prev')).toBeNull();
  });
});

describe('a change while a page is being read', () => {
  it.each([['', false], [' (StrictMode)', true]])('reads the list once more, quietly, when that page has arrived%s', async (_name, strict) => {
    const { source, calls } = serverSource();
    const { change } = renderList({ source, refreshToken: 0 }, strict);
    const first = calls.length;
    await answer(calls[first - 1]!, { rows: pears(50), total: 120 });
    fireEvent.click(screen.getByTestId('pears-pager-page-2'));
    change({ refreshToken: 1 });
    change({ refreshToken: 2 });
    // The page on its way is not asked for twice.
    expect(calls).toHaveLength(first + 1);
    await answer(calls[first]!, { rows: pears(50, 50), total: null });
    expect(calls).toHaveLength(first + 2);
    expect(calls[first + 1]!.query.page).toBe(2);
    expect(table()).not.toHaveAttribute('aria-busy');
    expect(within(table()).getByText('Pear 50')).toBeInTheDocument();

    await answer(calls[first + 1]!, { rows: [{ id: 'p50', name: 'Renamed' }], total: 101 });
    expect(within(table()).getByText('Renamed')).toBeInTheDocument();
    expect(calls).toHaveLength(first + 2);
  });

  it('also while the first page is being read', async () => {
    const { source, calls } = serverSource();
    const { change } = renderList({ source, refreshToken: 0 });
    change({ refreshToken: 1 });
    expect(calls).toHaveLength(1);
    await answer(calls[0]!, { rows: pears(2), total: 2 });
    expect(calls).toHaveLength(2);
  });

  it('a page asked for after the change has it: no further read', async () => {
    const { source, calls } = serverSource();
    const { change } = renderList({ source, refreshToken: 0 });
    await answer(calls[0]!, { rows: pears(50), total: 120 });
    fireEvent.click(screen.getByTestId('pears-pager-page-2'));
    change({ refreshToken: 1 });
    fireEvent.click(screen.getByTestId('pears-pager-page-3'));
    expect(calls).toHaveLength(3);
    await answer(calls[2]!, { rows: pears(20, 100), total: null });
    expect(calls).toHaveLength(3);
  });

  it('a change that comes with another set of rows sends one request', async () => {
    const { source, calls } = serverSource();
    const { change } = renderList({ source, refreshToken: 0, sourceKey: 'a' });
    await answer(calls[0]!, { rows: pears(2), total: 2 });
    change({ refreshToken: 1, sourceKey: 'b' });
    expect(calls).toHaveLength(2);
    await answer(calls[1]!, { rows: pears(3), total: 3 });
    expect(calls).toHaveLength(2);
    expect(within(table()).getByText('Pear 2')).toBeInTheDocument();
  });

  it('a change that comes with another query of the same rows sends one request', async () => {
    const { source, calls } = serverSource();
    const { change } = renderList({ source, refreshToken: 0 });
    await answer(calls[0]!, { rows: pears(2), total: 2 });
    change({ refreshToken: 1, source: { ...source, toServerQuery: (s: ListQueryState) => ({ ...s, search: 'x' }) } });
    expect(calls).toHaveLength(2);
    await answer(calls[1]!, { rows: pears(3), total: 3 });
    expect(calls).toHaveLength(2);
  });

  it('when the page fails, Retry has the change; no read follows it, nor a failed one', async () => {
    const { source, calls } = serverSource();
    const { change } = renderList({ source, refreshToken: 0 });
    await answer(calls[0]!, { rows: pears(50), total: 120 });
    fireEvent.click(screen.getByTestId('pears-pager-page-2'));
    change({ refreshToken: 1 });
    await fail(calls[1]!);
    expect(calls).toHaveLength(2);
    // A change while the error stands waits for Retry as well.
    change({ refreshToken: 2 });
    expect(calls).toHaveLength(2);
    fireEvent.click(screen.getByTestId('pears-state-retry'));
    await fail(calls[2]!);
    expect(calls).toHaveLength(3);
    fireEvent.click(screen.getByTestId('pears-state-retry'));
    await answer(calls[3]!, { rows: pears(50, 50), total: 120 });
    expect(calls).toHaveLength(4);
  });

  it('a re-read that fails is said, and is not sent again by itself', async () => {
    const { source, calls } = serverSource();
    const { change } = renderList({ source, refreshToken: 0 });
    change({ refreshToken: 1 });
    await answer(calls[0]!, { rows: pears(2), total: 2 });
    await fail(calls[1]!);
    expect(stale()).toBeInTheDocument();
    change({ refreshToken: 1 });
    expect(calls).toHaveLength(2);
  });

  it('nothing is read after a session that ended', async () => {
    const { source, calls } = serverSource();
    const { change } = renderList({ source, refreshToken: 0 });
    await answer(calls[0]!, { rows: pears(50), total: 120 });
    fireEvent.click(screen.getByTestId('pears-pager-page-2'));
    change({ refreshToken: 1 });
    await fail(calls[1]!, new AuthSessionExpiredError());
    expect(calls).toHaveLength(2);
  });

  it('Retry above old rows pressed during a page turn is that page turn: one request', async () => {
    const { source, calls } = serverSource();
    const { change } = renderList({ source, refreshToken: 0 });
    await answer(calls[0]!, { rows: pears(50), total: 120 });
    change({ refreshToken: 1 });
    await fail(calls[1]!);
    fireEvent.click(screen.getByTestId('pears-pager-page-2'));
    fireEvent.click(screen.getByTestId('pears-stale-retry'));
    await answer(calls[2]!, { rows: pears(50, 50), total: null });
    expect(calls).toHaveLength(3);
    expect(stale()).toBeNull();
  });

  it('two lists on one page each read for their own change', async () => {
    const a = serverSource();
    const b = serverSource();
    const one = (id: string, source: Props['source'], refreshToken: number) => (
      <ObjectList listId={id} hashPrefix={id} label={id} object="pears" columns={COLUMNS} defaultColumns={['name']} source={source}
        getRowId={(row: Pear) => row.id} testId={id} refreshToken={refreshToken} />
    );
    const view = render(<>{one('a', a.source, 0)}{one('b', b.source, 0)}</>);
    view.rerender(<>{one('a', a.source, 1)}{one('b', b.source, 0)}</>);
    await answer(a.calls[0]!, { rows: pears(2), total: 2 });
    await answer(b.calls[0]!, { rows: pears(2), total: 2 });
    expect([a.calls.length, b.calls.length]).toEqual([2, 1]);
  });
});

describe('the page size in the address', () => {
  const size = () => new URLSearchParams(window.location.hash.slice(1)).get('size');
  const UNSORTED: ListColumn<Pear>[] = [{ id: 'name', label: 'Name', cell: (row) => row.name, locked: true, card: 'title' }];

  it('comes back in a list without a sort after something took it out, with no request', async () => {
    const { source, calls } = serverSource();
    renderList({ source, columns: UNSORTED });
    await answer(calls[0]!, { rows: pears(50), total: 120 });
    expect(size()).toBe('50');
    // A link opened on the page.
    await act(async () => {
      window.history.replaceState(null, '', '/pears#tab=all');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(size()).toBe('50');
    expect(window.location.hash).toContain('tab=all');
    expect(calls).toHaveLength(1);
  });

  it('a list with one page size still does not name it', async () => {
    const { source, calls } = serverSource();
    renderList({ source, pageSizes: [50], columns: UNSORTED });
    await answer(calls[0]!, { rows: pears(50), total: 120 });
    await act(async () => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(window.location.hash).toBe('');
  });

  it('a list with one page size names its own sort again', async () => {
    const { source, calls } = serverSource();
    renderList({ source, pageSizes: [50], defaultSort: { key: 'name', dir: 'asc' } });
    await answer(calls[0]!, { rows: pears(50), total: 120 });
    await act(async () => {
      window.history.replaceState(null, '', '/pears');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(window.location.hash).toContain('sort=name.asc');
  });
});

describe('a re-read that the server refuses', () => {
  const REFUSAL: ListLoadError = { kind: 'forbidden', message: 'Your role cannot see pears' };
  const peel = { id: 'peel', label: 'Peel', surfaces: ['bulk' as const], appliesTo: () => true as const, run: async () => {} };
  /** Three pears on screen, the first ticked. */
  const start = async () => {
    const { source, calls } = serverSource();
    const onForbiddenChange = vi.fn();
    const { change } = renderList({ source, refreshToken: 0, actions: [peel], toolbar: <p>Toolbar</p>, onForbiddenChange });
    await answer(calls[0]!, { rows: pears(3), total: 120 });
    fireEvent.click(screen.getByTestId('pears-table-select-p0'));
    expect(screen.getByTestId('pears-bulk')).toBeInTheDocument();
    return { calls, change, onForbiddenChange };
  };

  it('takes the rows, the ticks and the bulk bar away and says why, without a Retry', async () => {
    const { calls, change, onForbiddenChange } = await start();
    change({ refreshToken: 1 });
    await fail(calls[1]!, REFUSAL);
    expect(screen.getByTestId('pears-state-forbidden')).toHaveTextContent('Your role cannot see pears');
    expect(screen.queryAllByText(/^Pear \d/)).toHaveLength(0);
    expect(screen.queryByText('Toolbar')).toBeNull();
    expect(screen.queryByTestId('pears-bulk')).toBeNull();
    expect(screen.queryByTestId('pears-pager-range')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    expect(stale()).toBeNull();
    expect(onForbiddenChange.mock.calls).toEqual([[true]]);
  });

  it('keeps the rows and the ticks when it fails for another reason', async () => {
    const { calls, change, onForbiddenChange } = await start();
    change({ refreshToken: 1 });
    await fail(calls[1]!);
    expect(within(table()).getAllByText(/^Pear \d/)).toHaveLength(3);
    expect(screen.getByTestId('pears-table-select-p0')).toBeChecked();
    expect(stale()).not.toBeNull();
    expect(onForbiddenChange).not.toHaveBeenCalled();
  });

  it('draws the rows again, none of them ticked, once a later one succeeds', async () => {
    const { calls, change, onForbiddenChange } = await start();
    change({ refreshToken: 1 });
    await fail(calls[1]!, REFUSAL);
    change({ refreshToken: 2 });
    expect(calls).toHaveLength(3);
    await answer(calls[2]!, { rows: pears(3), total: 120 });
    expect(within(table()).getAllByText(/^Pear \d/)).toHaveLength(3);
    expect(screen.queryByTestId('pears-state-forbidden')).toBeNull();
    expect(screen.getByTestId('pears-table-select-p0')).not.toBeChecked();
    expect(screen.queryByTestId('pears-bulk')).toBeNull();
    expect(screen.getByTestId('pears-pager-range')).toBeInTheDocument();
    expect(onForbiddenChange.mock.calls).toEqual([[true], [false]]);
    expect(calls).toHaveLength(3);
  });

  it('an answer that no second try can change, as for a site that is gone, does the same', async () => {
    const { calls, change } = await start();
    change({ refreshToken: 1 });
    await fail(calls[1]!, { kind: 'invalid', message: 'This site is not there' } satisfies ListLoadError);
    expect(screen.getByTestId('pears-state-error')).toHaveTextContent('This site is not there');
    expect(screen.queryAllByText(/^Pear \d/)).toHaveLength(0);
    expect(screen.queryByTestId('pears-bulk')).toBeNull();
    expect(screen.queryByTestId('pears-pager-range')).toBeNull();
    expect(stale()).toBeNull();

    change({ refreshToken: 2 });
    expect(calls).toHaveLength(3);
    await answer(calls[2]!, { rows: pears(3), total: 120 });
    expect(screen.getByTestId('pears-table-select-p0')).not.toBeChecked();
    expect(screen.queryByTestId('pears-bulk')).toBeNull();
  });

  it('the total of the filter before is not taken for the one that was refused first', async () => {
    const { source, calls } = serverSource();
    const { change } = renderList({ source, refreshToken: 0 });
    await answer(calls[0]!, { rows: pears(50), total: 120 });
    change({ narrowKey: 'ripe', source: { ...source, toServerQuery: (s: ListQueryState) => ({ ...s, search: 'ripe' }) } });
    await fail(calls[1]!, REFUSAL);
    change({ refreshToken: 1, narrowKey: 'ripe', source: { ...source, toServerQuery: (s: ListQueryState) => ({ ...s, search: 'ripe' }) } });
    await answer(calls[2]!, { rows: pears(3), total: null });
    expect(within(table()).getAllByText(/^Pear \d/)).toHaveLength(3);
    expect(screen.getByTestId('pears-pager-range')).not.toHaveTextContent('120');
  });
});

describe('a list whose page holds all rows, read again in vain', () => {
  const held = (more: object) => ({ kind: 'static' as const, rows: pears(2), ...more });
  const offline = { kind: 'error', retryable: true } as const;

  it('keeps the rows and says above them that they may be old, with Retry', async () => {
    let done = () => {};
    const onRetry = vi.fn(() => new Promise<void>((resolve) => { done = resolve; }));
    const { change } = renderList({ source: held({ staleError: offline, onRetry }) });
    expect(stale()).toHaveTextContent('This could not be refreshed. What is shown may be out of date.');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByTestId('pears-table-row-p1')).toBeInTheDocument();
    const retry = screen.getByTestId('pears-stale-retry');
    fireEvent.click(retry);
    // One press, one read.
    expect(retry).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
    await act(async () => done());
    change({ source: held({ staleError: null, onRetry }) });
    expect(stale()).toBeNull();
  });

  it('Retry waits while the page says that it is reading', () => {
    renderList({ source: held({ staleError: offline, loading: true }) });
    expect(screen.getByTestId('pears-stale-retry')).toHaveAttribute('aria-disabled', 'true');
  });

  it('a list that was read empty says so too', () => {
    renderList({ source: { ...held({ staleError: offline }), rows: [] } });
    expect(stale()).toBeInTheDocument();
    expect(screen.getByTestId('pears-state-empty')).toBeInTheDocument();
  });

  it('a refusal takes the rows away, as it does from a list that the server pages', () => {
    renderList({ source: held({ staleError: { kind: 'forbidden', retryable: false } }) });
    expect(screen.queryByTestId('pears-table-row-p1')).toBeNull();
    expect(screen.getByTestId('pears-state-forbidden')).toBeInTheDocument();
    expect(stale()).toBeNull();
  });
});

describe('the box that ticks a whole page', () => {
  it.each(['pears-table-select-page', 'pears-cards-select-page'])('%s waits while the next page is read: the rows are still those before', async (box) => {
    const { source, calls } = serverSource();
    const peel = { id: 'peel', label: 'Peel', surfaces: ['bulk' as const], appliesTo: () => true as const, run: async () => {} };
    renderList({ source, actions: [peel] });
    await answer(calls[0]!, { rows: pears(50), total: 120 });
    expect(screen.getByTestId(box)).toBeEnabled();

    fireEvent.click(screen.getByTestId('pears-pager-next'));
    expect(calls).toHaveLength(2);
    expect(screen.getByTestId(box)).toBeDisabled();

    await answer(calls[1]!, { rows: pears(50, 50), total: 120 });
    fireEvent.click(screen.getByTestId(box));
    expect(screen.getByTestId('pears-table-select-p50')).toBeChecked();
  });

  const peel = { id: 'peel', label: 'Peel', surfaces: ['bulk' as const], appliesTo: () => true as const, run: async () => {} };
  const boxes = ['pears-table-select-page', 'pears-cards-select-page'];
  it.each(boxes)('%s is off when no row can be ticked, and says why as the rows do', async (box) => {
    const { source, calls } = serverSource();
    const { change } = renderList({ source, actions: [peel], isSelectable: () => ({ reason: 'Eaten already' }) });
    await answer(calls[0]!, { rows: pears(3), total: 3 });
    expect(screen.getByTestId(box)).toBeDisabled();
    expect(screen.getByTestId(box)).toHaveAccessibleDescription('Eaten already');
    expect(screen.getByTestId(box)).toHaveAccessibleName('Select all on this page');

    // One that can be ticked is enough.
    change({ isSelectable: (row) => (row.id === 'p1' ? true : { reason: 'Eaten already' }) });
    expect(screen.getByTestId(box)).toBeEnabled();
    expect(screen.getByTestId(box)).not.toHaveAttribute('title');
    fireEvent.click(screen.getByTestId(box));
    expect(screen.getByTestId('pears-table-select-p1')).toBeChecked();
  });

  it('says it in one sentence when each row has a reason of its own', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [peel], isSelectable: (row) => ({ reason: `${row.id} is eaten` }) });
    await answer(calls[0]!, { rows: pears(3), total: 3 });
    for (const box of boxes) expect(screen.getByTestId(box)).toHaveAccessibleDescription('No row on this page can be selected');
  });

  it('is off above a body of the page’s own too', async () => {
    const { source, calls } = serverSource();
    renderList({ source, actions: [peel], isSelectable: () => ({ reason: 'Eaten already' }), renderBody: (rows) => <p>{rows.length} pears</p> });
    await answer(calls[0]!, { rows: pears(3), total: 3 });
    expect(screen.getByTestId('pears-body-select-page')).toBeDisabled();
    expect(screen.getByTestId('pears-body-select-page')).toHaveAccessibleDescription('Eaten already');
  });
});
