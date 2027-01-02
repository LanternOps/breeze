/**
 * Rows are memoized: a change draws only the rows it touches. These tests count
 * what is drawn, then check that everything a row shows still reaches it.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyLocale, i18n } from '../../../lib/i18n';
import { formatLastSeen } from '../../../lib/formatTime';
import { formatNumber } from '../../../lib/i18n/format';
import { useOrgStore } from '../../../stores/orgStore';
import { useAuthStore } from '../../../stores/auth';
import { ObjectList, type ObjectListProps } from './ObjectList';
import type { ListColumn, ListQueryState, ObjectAction, Page } from './types';

vi.mock('../Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

interface Fruit {
  id: string;
  name: string;
  weight: number;
  seenAt: string;
}

const NOW = new Date('2026-12-01T10:00:30.000Z');
const fruits = (count: number): Fruit[] =>
  Array.from({ length: count }, (_, i) => ({ id: `f${i}`, name: `Fruit ${i}`, weight: 1000.5 + i, seenAt: '2026-12-01T09:55:00.000Z' }));

/** Row ids whose name cell was drawn, in order: once by the table, once by the card. */
let drawn: string[] = [];
const COLUMNS: ListColumn<Fruit>[] = [
  {
    id: 'name',
    label: 'Name',
    cell: (row) => {
      drawn.push(row.id);
      return <a href={`#fruit-${row.id}`}>{row.name}</a>;
    },
    sortKey: 'name',
    locked: true,
    card: 'title',
  },
  { id: 'weight', label: 'Weight', cell: (row) => formatNumber(row.weight), sortKey: 'weight' },
  { id: 'seen', label: 'Seen', cell: (row) => formatLastSeen(row.seenAt) },
];

const peel: ObjectAction<Fruit, ListQueryState> = {
  id: 'peel',
  label: 'Peel',
  permission: 'fruit:peel',
  appliesTo: () => true,
  appliesToFacts: () => true,
  run: vi.fn().mockResolvedValue(undefined),
  surfaces: ['row', 'bulk'],
};
const ACTIONS = [peel];
const getRowId = (row: Fruit) => row.id;
const getRowLabel = (row: Fruit) => row.name;

async function renderList(overrides: Partial<ObjectListProps<Fruit, ListQueryState>> = {}) {
  const load = vi.fn((query: ListQueryState): Promise<Page<Fruit>> => {
    const rows = fruits(5);
    return Promise.resolve({ rows: query.sort?.dir === 'desc' ? rows.reverse() : rows, total: 5 });
  });
  const props: ObjectListProps<Fruit, ListQueryState> = {
    listId: 'fruit',
    label: 'Fruit',
    object: 'fruits',
    columns: COLUMNS,
    defaultColumns: ['name', 'weight', 'seen'],
    source: { kind: 'server', supports: () => ({ ok: true }), toServerQuery: (state) => state, load },
    getRowId,
    getRowLabel,
    actions: ACTIONS,
    testId: 'fruit-list',
    ...overrides,
  };
  const view = render(<ObjectList {...props} />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  drawn = [];
  return { ...view, props, again: (next: Partial<typeof props> = {}) => view.rerender(<ObjectList {...props} {...next} />) };
}

const permit = (...actions: string[]) =>
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: actions.map((action) => ({ resource: 'fruit', action })) },
  } as never);
const row = (id: string) => screen.getByTestId(`fruit-list-table-row-${id}`);
const card = (id: string) => screen.getByTestId(`fruit-list-cards-card-${id}`);
const box = (id: string) => screen.getByTestId(`fruit-list-table-select-${id}`) as HTMLInputElement;
const cardBox = (id: string) => screen.getByTestId(`fruit-list-cards-card-select-${id}`) as HTMLInputElement;
const ids = ['f0', 'f1', 'f2', 'f3', 'f4'];
const ticked = () => ids.filter((id) => box(id).checked);

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
  window.history.replaceState(null, '', '/fruit');
  window.localStorage.clear();
  permit('peel');
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

afterEach(async () => {
  vi.useRealTimers();
  if (i18n.language !== 'en') await act(() => applyLocale('en'));
});

describe('ObjectList draws only the rows that changed', () => {
  it('a tick draws the box of its row, and no cell of any row', async () => {
    await renderList();
    fireEvent.click(box('f2'));
    expect(ticked()).toEqual(['f2']);
    expect(cardBox('f2')).toBeChecked();
    expect(drawn).toEqual([]);
  });

  it('another order of the same rows draws no cell again', async () => {
    const rows = fruits(5);
    const { again } = await renderList({ source: { kind: 'static', rows } });
    again({ source: { kind: 'static', rows: [...rows].reverse() } });
    expect(row('f4')).toHaveAttribute('data-row-index', '0');
    expect(row('f0')).toHaveAttribute('data-row-index', '4');
    expect(row('f4')).toHaveTextContent('Fruit 4');
    expect(drawn).toEqual([]);
  });

  it('a selection leaves the class of the list and what stands beside it as they are', async () => {
    await renderList();
    const list = screen.getByTestId('fruit-list');
    const before = { className: list.className, children: [...list.children] };
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    expect(screen.getByTestId('fruit-list-bulk')).toBeInTheDocument();
    expect(list).toHaveAttribute('data-ticks');
    expect(list.className).toBe(before.className);
    expect([...list.children]).toEqual(before.children);
  });

  it('a parent that renders again with the same props draws no row', async () => {
    const { again } = await renderList();
    again();
    expect(drawn).toEqual([]);
  });

  it('a column made anew is drawn in every row, and the others are kept', async () => {
    const { again } = await renderList();
    again({ columns: COLUMNS.map((c) => (c.id === 'weight' ? { ...c, cell: (r: Fruit) => `${r.weight} g` } : c)) });
    expect(drawn).toEqual([]);
    for (const id of ids) expect(row(id)).toHaveTextContent(/100\d\.5 g/);
    expect(row('f1')).toHaveTextContent('1001.5 g');
    expect(card('f1')).toHaveTextContent('1001.5 g');
  });
});

describe('ObjectList rows still follow', () => {
  it('the column of the actions stands only while a row on the page has one', async () => {
    const onlyHeavy: ObjectAction<Fruit, ListQueryState> = { ...peel, visibleFor: (fruit) => fruit.weight > 1002 };
    const light = fruits(1);
    const { again } = await renderList({ actions: [onlyHeavy], source: { kind: 'static', rows: light } });
    const columns = () => within(screen.getByRole('table')).getAllByRole('columnheader').length;
    const without = columns();
    again({ actions: [onlyHeavy], source: { kind: 'static', rows: fruits(5) } });
    expect(columns()).toBe(without + 1);
    again({ actions: [onlyHeavy], source: { kind: 'static', rows: light } });
    expect(columns()).toBe(without);
  });

  it('a shift range counted from the last tick, and the page checkbox', async () => {
    await renderList();
    fireEvent.click(box('f1'));
    fireEvent.click(box('f3'), { shiftKey: true });
    expect(ticked()).toEqual(['f1', 'f2', 'f3']);
    // From a row that was not drawn again since the first tick.
    fireEvent.click(box('f4'), { shiftKey: true });
    expect(ticked()).toEqual(['f1', 'f2', 'f3', 'f4']);
    fireEvent.click(screen.getByTestId('fruit-list-table-select-page'));
    expect(ticked()).toEqual(ids);
    expect(ids.every((id) => cardBox(id).checked)).toBe(true);
    fireEvent.click(box('f0'));
    expect(ticked()).toEqual(['f1', 'f2', 'f3', 'f4']);
  });

  it('a shift range over the order the list has now', async () => {
    await renderList();
    fireEvent.click(screen.getByTestId('fruit-list-table-sort-name'));
    fireEvent.click(screen.getByTestId('fruit-list-table-sort-name'));
    await vi.waitFor(() => expect(row('f4')).toHaveAttribute('aria-rowindex', '2'));
    expect(row('f0')).toHaveAttribute('aria-rowindex', '6');
    expect(row('f4')).toHaveAttribute('data-row-index', '0');
    fireEvent.click(box('f4'));
    fireEvent.click(box('f3'), { shiftKey: true });
    expect(ticked()).toEqual(['f3', 'f4']);
  });

  it('a column turned off', async () => {
    await renderList();
    expect(row('f1')).toHaveTextContent('1,001.5');
    fireEvent.click(screen.getByTestId('fruit-list-columns-trigger'));
    fireEvent.click(within(screen.getByTestId('fruit-list-columns-option-weight')).getByRole('checkbox'));
    expect(row('f1')).not.toHaveTextContent('1,001.5');
    expect(card('f1')).not.toHaveTextContent('1,001.5');
  });

  it('a permission taken away and given back', async () => {
    await renderList();
    expect(within(row('f1')).getByRole('button', { name: /Fruit 1/ })).toBeInTheDocument();
    act(() => permit());
    expect(within(row('f1')).queryByRole('button')).toBeNull();
    expect(within(card('f1')).queryByRole('button')).toBeNull();
    act(() => permit('peel'));
    expect(within(row('f1')).getByRole('button', { name: /Fruit 1/ })).toBeInTheDocument();
  });

  it('the language', async () => {
    await renderList();
    const label = box('f1').getAttribute('aria-label');
    await act(() => applyLocale('de-DE'));
    expect(row('f1')).toHaveTextContent('1.001,5');
    expect(card('f1')).toHaveTextContent('1.001,5');
    expect(box('f1').getAttribute('aria-label')).not.toBe(label);
  });

  it('the clock: a relative time moves on when the list renders in a later minute', async () => {
    const { again } = await renderList();
    expect(row('f1')).toHaveTextContent('5 min. ago');
    vi.setSystemTime(new Date(NOW.getTime() + 2 * 60_000));
    // The tick itself draws its row; the others follow in the same act.
    fireEvent.click(box('f3'));
    for (const id of ids) {
      expect(row(id)).toHaveTextContent('7 min. ago');
      expect(card(id)).toHaveTextContent('7 min. ago');
    }
    again();
    expect(ticked()).toEqual(['f3']);
  });

  it('new row data for one row', async () => {
    const rows = fruits(5);
    const { again } = await renderList({ source: { kind: 'static', rows } });
    again({ source: { kind: 'static', rows: rows.map((r, i) => (i === 1 ? { ...r, name: 'Pear' } : r)) } });
    expect(new Set(drawn)).toEqual(new Set(['f1']));
    expect(row('f1')).toHaveTextContent('Pear');
    expect(card('f1')).toHaveTextContent('Pear');
    expect(box('f1')).toHaveAccessibleName('Select Pear');
  });
});

describe('ObjectList rows keep their place', () => {
  it('a row menu stays open while another row is ticked, and runs its action', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await renderList();
    await user.click(within(row('f1')).getByRole('button', { name: /Fruit 1/ }));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    // Not a pointer event, which would close the menu.
    fireEvent.click(box('f3'));
    expect(ticked()).toEqual(['f3']);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'Peel' }));
    await vi.waitFor(() => expect(peel.run).toHaveBeenCalledWith(expect.objectContaining({ mode: 'ids', ids: ['f1'] }), expect.anything()));
  });

  it('the keyboard: focus, one tab stop and the row state survive a tick', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await renderList();
    const tabStops = () => ids.filter((id) => row(id).querySelector('[tabindex="0"]'));
    box('f1').focus();
    expect(tabStops()).toEqual(['f1']);
    await user.keyboard(' ');
    expect(box('f1')).toHaveFocus();
    expect(box('f1')).toBeChecked();
    expect(tabStops()).toEqual(['f1']);
    await user.keyboard('{ArrowDown}');
    expect(within(row('f2')).getByRole('link')).toHaveFocus();
    expect(tabStops()).toEqual(['f2']);
    expect(row('f2')).toHaveAttribute('aria-rowindex', '4');
  });

  it('both layouts are drawn and agree, so crossing the breakpoint needs no render', async () => {
    await renderList();
    fireEvent.click(cardBox('f2'));
    expect(ids.map((id) => cardBox(id).checked)).toEqual(ids.map((id) => box(id).checked));
    expect(box('f2')).toBeChecked();
    drawn = [];
    act(() => {
      window.innerWidth = 400;
      window.dispatchEvent(new Event('resize'));
    });
    expect(drawn).toEqual([]);
    expect(card('f2')).toHaveTextContent('Fruit 2');
    expect(row('f2')).toHaveTextContent('Fruit 2');
  });
});
