import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { FilterBar } from '../filter/FilterBar';
import { ObjectList, type ObjectListProps } from './ObjectList';
import type { ListColumn, ListQueryState, ObjectAction, Page } from './types';

vi.mock('../Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

interface Fruit { id: string; name: string; weight: number }
const fruits = (count: number, word = 'Fruit'): Fruit[] =>
  Array.from({ length: count }, (_, i) => ({ id: `f${i + 1}`, name: `${word} ${i + 1}`, weight: count - i }));

const COLUMNS: ListColumn<Fruit>[] = [
  { id: 'name', label: 'Name', cell: (row) => row.name, sortKey: 'name', locked: true, card: 'title', exportValue: (row) => row.name },
  { id: 'weight', label: 'Weight', cell: (row) => `${row.weight} g`, sortKey: 'weight', exportValue: (row) => row.weight },
];

const matches = (row: Fruit, state: ListQueryState) => row.name.toLowerCase().includes(state.search.trim().toLowerCase());

// Saved settings are kept per list for the visit: each test has lists of its own.
let visit = 0;
function List({ id = 'fruit', rows = fruits(60), ...more }: { id?: string; rows?: Fruit[] } & Partial<ObjectListProps<Fruit, unknown>>) {
  return (
    <ObjectList<Fruit, unknown>
      listId={`test.${visit}.${id}`}
      label={id}
      object="fruits"
      columns={COLUMNS}
      defaultColumns={['name', 'weight']}
      source={{ kind: 'static', whole: true, rows, matches }}
      getRowId={(row) => row.id}
      getRowLabel={(row) => row.name}
      toolbar={(api) => <FilterBar state={api} fields={[]} search={{ scope: id, wait: false }} advanced={false} testId={`${id}-filters`} />}
      testId={id}
      {...more}
    />
  );
}

const table = (id = 'fruit') => screen.getByTestId(`${id}-table`);
const names = (id = 'fruit') => within(table(id)).getAllByText(/^\w+ \d+$/).map((el) => el.textContent);
const search = (text: string, id = 'fruit') => fireEvent.change(screen.getByTestId(`${id}-filters-search`), { target: { value: text } });
const nextPage = (id = 'fruit') => userEvent.click(screen.getByTestId(`${id}-pager-next`));

beforeEach(() => {
  visit += 1;
  window.history.replaceState(null, '', '/fruits');
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
});
afterEach(() => {
  cleanup();
  useAuthStore.setState({ user: null });
  useOrgStore.setState({ currentOrgId: null });
});

describe('a list that is not in the address (inAddress={false})', () => {
  it('pages, sorts, resizes and searches without touching the address', async () => {
    window.history.replaceState(null, '', '/fruits#details');
    render(<List inAddress={false} />);
    await nextPage();
    expect(names()[0]).toBe('Fruit 51');
    expect(window.location.hash).toBe('#details');
    await userEvent.click(screen.getByTestId('fruit-table-sort-weight'));
    expect(names()[0]).toBe('Fruit 60');
    await userEvent.selectOptions(screen.getByTestId('fruit-pager-size'), '25');
    expect(names()).toHaveLength(25);
    search('Fruit 1');
    await waitFor(() => expect(names()).toHaveLength(11));
    expect(window.location.hash).toBe('#details');
  });

  it('reads nothing of its own from an address that names a page, an order and a search', async () => {
    window.history.replaceState(null, '', '/fruits#page=2&sort=weight.asc&q=Fruit+1&size=25');
    render(<List inAddress={false} />);
    expect(names()).toHaveLength(50);
    expect(names()[0]).toBe('Fruit 1');
    expect(window.location.hash).toBe('#page=2&sort=weight.asc&q=Fruit+1&size=25');
  });

  it('keeps its page and search when the address changes', async () => {
    render(<List inAddress={false} />);
    search('Fruit');
    await nextPage();
    act(() => {
      window.history.replaceState(null, '', '/fruits#other');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(names()[0]).toBe('Fruit 51');
    expect(screen.getByTestId('fruit-filters-search')).toHaveValue('Fruit');
  });

  it('two of them on one page do not disturb each other', async () => {
    render(<><List inAddress={false} id="left" /><List inAddress={false} id="right" rows={fruits(60, 'Nut')} /></>);
    await nextPage('left');
    expect(names('left')[0]).toBe('Fruit 51');
    expect(names('right')[0]).toBe('Nut 1');
    search('Nut 2', 'right');
    await waitFor(() => expect(names('right')).toHaveLength(11));
    expect(names('left')[0]).toBe('Fruit 51');
    expect(window.location.hash).toBe('');
  });

  it('beside a list in the address, each keeps its own', async () => {
    window.history.replaceState(null, '', '/fruits#page=2');
    render(<><List id="left" /><List inAddress={false} id="right" rows={fruits(120, 'Nut')} /></>);
    expect(names('left')[0]).toBe('Fruit 51');
    expect(names('right')[0]).toBe('Nut 1');
    await nextPage('right');
    await nextPage('right');
    expect(names('right')[0]).toBe('Nut 101');
    expect(window.location.hash).toContain('page=2');
    await userEvent.click(screen.getByTestId('left-pager-prev'));
    expect(names('left')[0]).toBe('Fruit 1');
    expect(names('right')[0]).toBe('Nut 101');
  });

  it('starts at page 1 for another set of rows, as the address names no page of it', async () => {
    const { rerender } = render(<List inAddress={false} sourceKey="a" />);
    await nextPage();
    // An address that just arrived is of the page around the list, not of the list.
    act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
    rerender(<List inAddress={false} sourceKey="b" rows={fruits(60, 'Nut')} />);
    expect(names()[0]).toBe('Nut 1');
  });
});

describe('ticks that stay over a search (keepSelectionOverSearch)', () => {
  const run = vi.fn<ObjectAction<Fruit, unknown>['run']>().mockResolvedValue(undefined);
  const actions: ObjectAction<Fruit, unknown>[] = [{ id: 'eat', label: 'Eat', appliesTo: () => true, surfaces: ['bulk'], matching: false, run }];
  const tick = (n: number) => userEvent.click(screen.getByTestId(`fruit-table-select-f${n}`));
  beforeEach(() => run.mockClear());

  it('keeps the ticks, says how many are not on screen, and acts on all of them', async () => {
    render(<List keepSelectionOverSearch actions={actions} />);
    await tick(1);
    await tick(30);
    expect(screen.queryByTestId('fruit-bulk-note')).toBeNull();
    search('Fruit 30');
    await waitFor(() => expect(names()).toEqual(['Fruit 30']));
    expect(screen.getByTestId('fruit-bulk-count')).toHaveTextContent('2 selected');
    expect(screen.getByTestId('fruit-bulk-note')).toHaveTextContent('Selected, not shown here: 1');
    await userEvent.click(screen.getByTestId('fruit-bulk-action-eat'));
    expect(run.mock.calls[0]![0]).toMatchObject({ mode: 'ids', ids: ['f1', 'f30'] });
    search('');
    await waitFor(() => expect(names()).toHaveLength(50));
    expect(screen.queryByTestId('fruit-bulk-note')).toBeNull();
    expect(screen.getByTestId('fruit-table-select-f1')).toBeChecked();
  });

  it('counts a ticked row of another page as not shown', async () => {
    render(<List keepSelectionOverSearch actions={actions} />);
    await tick(1);
    await nextPage();
    expect(screen.getByTestId('fruit-bulk-note')).toHaveTextContent('Selected, not shown here: 1');
  });

  it('offers what it kept when nothing matches the search', async () => {
    render(<List keepSelectionOverSearch actions={actions} />);
    await tick(1);
    search('pear');
    await waitFor(() => expect(screen.queryByTestId('fruit-table')).toBeNull());
    expect(screen.getByTestId('fruit-bulk-note')).toHaveTextContent('Selected, not shown here: 1');
  });

  it('unticks a row that left the source, and every row with another set of rows', async () => {
    const { rerender } = render(<List keepSelectionOverSearch actions={actions} sourceKey="a" />);
    await tick(1);
    await tick(2);
    search('Fruit 30');
    rerender(<List keepSelectionOverSearch actions={actions} sourceKey="a" rows={fruits(60).slice(1)} />);
    await waitFor(() => expect(screen.getByTestId('fruit-bulk-count')).toHaveTextContent('1 selected'));
    rerender(<List keepSelectionOverSearch actions={actions} sourceKey="b" rows={fruits(60)} />);
    expect(screen.queryByTestId('fruit-bulk')).toBeNull();
  });

  it('without it a search takes the ticks away, as before', async () => {
    render(<List actions={actions} />);
    await tick(1);
    search('Fruit 30');
    await waitFor(() => expect(names()).toEqual(['Fruit 30']));
    expect(screen.queryByTestId('fruit-bulk')).toBeNull();
  });

  it('on a server source "all matching" ends with its search', async () => {
    const load = vi.fn(async (): Promise<Page<Fruit>> => ({ rows: fruits(50), total: 200 }));
    render(
      <List
        keepSelectionOverSearch
        actions={[{ ...actions[0]!, matching: true }]}
        source={{ kind: 'server', supports: () => ({ ok: true }), toServerQuery: (state) => state, load }}
      />,
    );
    await userEvent.click(await screen.findByTestId('fruit-table-select-page'));
    await userEvent.click(screen.getByTestId('fruit-select-all-matching'));
    expect(screen.getByTestId('fruit-bulk-count')).toHaveTextContent('All 200 matching selected');
    search('x');
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('fruit-bulk')).toBeNull());
  });
});

describe('the box in the head over all pages (selectAllRows), and the rows on the page for the toolbar', () => {
  const actions: ObjectAction<Fruit, unknown>[] = [{ id: 'eat', label: 'Eat', appliesTo: () => true, surfaces: ['bulk'], run: vi.fn() }];
  const every = { label: 'Select all fruits' };

  it('ticks every row of every page, and unticks them all again', async () => {
    render(<List actions={actions} selectAllRows={every} />);
    const box = within(table()).getByRole('checkbox', { name: 'Select all fruits' });
    await userEvent.click(box);
    expect(screen.getByTestId('fruit-bulk-count')).toHaveTextContent('60 selected');
    await nextPage();
    expect(screen.getByTestId('fruit-table-select-f60')).toBeChecked();
    await userEvent.click(screen.getByTestId('fruit-table-select-f60'));
    expect(box).toHaveProperty('indeterminate', true);
    await userEvent.click(box);
    await userEvent.click(box);
    expect(screen.queryByTestId('fruit-bulk')).toBeNull();
  });

  it('takes only the rows that match the search and can be ticked, with the same words on a phone', async () => {
    render(<List actions={actions} selectAllRows={every} isSelectable={(row) => (row.id === 'f10' ? { reason: 'Gone' } : true)} />);
    search('Fruit 1');
    await waitFor(() => expect(names()).toHaveLength(11));
    await userEvent.click(within(screen.getByTestId('fruit-cards')).getByRole('checkbox', { name: 'Select all fruits' }));
    expect(screen.getByTestId('fruit-bulk-count')).toHaveTextContent('10 selected');
  });

  it('without it the box is of the page', async () => {
    render(<List actions={actions} />);
    await userEvent.click(screen.getByTestId('fruit-table-select-page'));
    expect(screen.getByTestId('fruit-bulk-count')).toHaveTextContent('50 selected');
  });

  it('tells the toolbar which rows are on the page', async () => {
    render(<List actions={actions} toolbar={(api) => <p data-testid="where">{api.pageRowIds?.join(' ')}</p>} />);
    await nextPage();
    expect(screen.getByTestId('where')).toHaveTextContent('f51 f52 f53 f54 f55 f56 f57 f58 f59 f60');
  });
});

describe('the rows an action is run for', () => {
  const eat = (run: ObjectAction<Fruit, unknown>['run']): ObjectAction<Fruit, unknown> => ({ id: 'eat', label: 'Eat', appliesTo: () => true, surfaces: ['bulk'], run });

  it('are the ticked ones, also of another page, as they were read last', async () => {
    const run = vi.fn<ObjectAction<Fruit, unknown>['run']>().mockResolvedValue(undefined);
    const { rerender } = render(<List actions={[eat(run)]} />);
    await userEvent.click(screen.getByTestId('fruit-table-select-f1'));
    await nextPage();
    await userEvent.click(screen.getByTestId('fruit-table-select-f51'));
    rerender(<List actions={[eat(run)]} rows={fruits(60).map((row) => (row.id === 'f1' ? { ...row, weight: 999 } : row))} />);
    await userEvent.click(screen.getByTestId('fruit-bulk-action-eat'));
    expect(run.mock.calls[0]![1]!.map((row) => [row.id, row.weight])).toEqual([['f1', 999], ['f51', 10]]);
  });

  it('are not given for "all matching", which the list does not have', async () => {
    const run = vi.fn<ObjectAction<Fruit, unknown>['run']>().mockResolvedValue(undefined);
    const load = async (): Promise<Page<Fruit>> => ({ rows: fruits(50), total: 200 });
    render(<List actions={[eat(run)]} source={{ kind: 'server', supports: () => ({ ok: true }), toServerQuery: (state) => state, load }} />);
    await userEvent.click(await screen.findByTestId('fruit-table-select-page'));
    await userEvent.click(screen.getByTestId('fruit-select-all-matching'));
    await userEvent.click(screen.getByTestId('fruit-bulk-action-eat'));
    await waitFor(() => expect(run).toHaveBeenCalled());
    expect(run.mock.calls[0]![0].mode).toBe('matching');
    expect(run.mock.calls[0]![1]).toBeUndefined();
  });
});

describe('the name of the row in its menu', () => {
  const peel: ObjectAction<Fruit, unknown> = { id: 'peel', label: 'Peel', appliesTo: () => true, surfaces: ['row'], run: async () => undefined };
  it.each([[undefined, true], [true, false]])('with noMenuTitle %s it is a tooltip: %s', (noMenuTitle, tooltip) => {
    render(<List actions={[peel]} noMenuTitle={noMenuTitle} />);
    const menu = within(screen.getByTestId('fruit-table')).getByTestId('fruit-menu-f1');
    expect(menu).toHaveAccessibleName('Actions for Fruit 1');
    expect(menu.hasAttribute('title')).toBe(tooltip);
  });
});

describe('the head says which order the rows on screen are in', () => {
  const sorted = (key: string, dir: string, count = 3) => fruits(count, `${key}-${dir}`.replace('-', ''));
  /** A server that answers when the test lets it. */
  const lateServer = () => {
    const waiting: { asked: ListQueryState; give(): void; refuse(err: unknown): void }[] = [];
    const load = (asked: ListQueryState) => new Promise<Page<Fruit>>((resolve, reject) => {
      const { key, dir } = asked.sort ?? { key: 'own', dir: 'order' };
      waiting.push({ asked, give: () => resolve({ rows: sorted(key, dir), total: 3 }), refuse: reject });
    });
    const answer = async (act_: 'give' | 'refuse' = 'give', err?: unknown) => {
      await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      await act(async () => { waiting.splice(0).at(-1)![act_](err); });
    };
    return { answer, waiting, source: { kind: 'server' as const, supports: () => ({ ok: true as const }), toServerQuery: (state: ListQueryState) => state, load } };
  };
  const head = (id: string) => screen.getByTestId(`fruit-table-sort-${id}`).closest('th')!;
  const choice = () => screen.getByTestId('fruit-cards-sort') as HTMLSelectElement;
  const first = () => within(table()).getAllByRole('row')[1]!.textContent;

  it('keeps the order of the rows until those of the new one are there, and says that they are being read', async () => {
    const server = lateServer();
    render(<List source={server.source} defaultSort={{ key: 'name', dir: 'asc' }} />);
    await server.answer();
    expect(head('name')).toHaveAttribute('aria-sort', 'ascending');
    expect(head('name')).not.toHaveAttribute('aria-busy');

    await userEvent.click(screen.getByTestId('fruit-table-sort-weight'));
    expect(first()).toContain('nameasc 1');
    expect(head('name')).toHaveAttribute('aria-sort', 'ascending');
    expect(head('weight')).toHaveAttribute('aria-sort', 'none');
    expect(head('weight')).toHaveAttribute('aria-busy', 'true');
    expect(choice()).toHaveValue('name:asc');
    expect(choice()).toHaveAttribute('aria-busy', 'true');

    await server.answer();
    expect(first()).toContain('weightasc 1');
    expect(head('weight')).toHaveAttribute('aria-sort', 'ascending');
    expect(head('weight')).not.toHaveAttribute('aria-busy');
    expect(head('name')).toHaveAttribute('aria-sort', 'none');
    expect(choice()).toHaveValue('weight:asc');
    expect(choice()).not.toHaveAttribute('aria-busy');
  });

  it('turns the same column round only with its rows, and a second press counts from the first', async () => {
    const server = lateServer();
    render(<List source={server.source} defaultSort={{ key: 'name', dir: 'asc' }} />);
    await server.answer();
    await userEvent.click(screen.getByTestId('fruit-table-sort-name'));
    expect(head('name')).toHaveAttribute('aria-sort', 'ascending');
    expect(head('name')).toHaveAttribute('aria-busy', 'true');
    await server.answer();
    expect(head('name')).toHaveAttribute('aria-sort', 'descending');

    await userEvent.click(screen.getByTestId('fruit-table-sort-weight'));
    await userEvent.click(screen.getByTestId('fruit-table-sort-weight'));
    await server.answer();
    expect(first()).toContain('weightdesc 1');
    expect(head('weight')).toHaveAttribute('aria-sort', 'descending');
  });

  it('stays as it was when the server refuses the order', async () => {
    const server = lateServer();
    render(<List source={server.source} />);
    await server.answer();
    expect(head('weight')).toHaveAttribute('aria-sort', 'none');
    await userEvent.click(screen.getByTestId('fruit-table-sort-weight'));
    await server.answer('refuse', { kind: 'invalid', message: 'no', refused: 'sort' });
    await server.answer();
    expect(first()).toContain('ownorder 1');
    expect(head('weight')).toHaveAttribute('aria-sort', 'none');
    expect(head('weight')).not.toHaveAttribute('aria-busy');
    expect(choice()).toHaveValue('');
  });

  it('turning the page marks no column', async () => {
    const server = lateServer();
    const source = { ...server.source, load: (asked: ListQueryState) => server.source.load(asked).then((page) => ({ ...page, total: 200 })) };
    render(<List source={source} defaultSort={{ key: 'name', dir: 'asc' }} />);
    await server.answer();
    await nextPage();
    expect(document.querySelectorAll('th[aria-busy], select[aria-busy]')).toHaveLength(0);
    expect(head('name')).toHaveAttribute('aria-sort', 'ascending');
  });

  it('changes at once in a list that has all its rows', async () => {
    render(<List defaultSort={{ key: 'name', dir: 'asc' }} />);
    await userEvent.click(screen.getByTestId('fruit-table-sort-weight'));
    expect(head('weight')).toHaveAttribute('aria-sort', 'ascending');
    expect(names()[0]).toBe('Fruit 60');
    expect(document.querySelector('th[aria-busy]')).toBeNull();
  });
});
