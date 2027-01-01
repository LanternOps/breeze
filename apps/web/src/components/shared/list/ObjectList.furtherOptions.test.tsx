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
