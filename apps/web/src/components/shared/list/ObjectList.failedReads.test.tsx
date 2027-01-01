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
    expect(screen.getByTestId('pears-pager-prev')).toBeEnabled();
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
    expect(screen.getByTestId('pears-pager-prev')).toBeEnabled();
    expect(screen.getByTestId('pears-pager-next')).toBeDisabled();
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
