import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ListTable, resolveColumns, type ListTableProps } from './ListTable';
import type { ListColumn, ListContext } from './types';
import { STICKY_HEAD_SHADE, type ListRowSelection } from './parts';

interface Row {
  id: string;
  name: string;
  size: number;
}

const ctx: ListContext = { scope: 'all', orgId: null, permissions: new Set() };

const COLS: ListColumn<Row>[] = [
  { id: 'name', label: 'Name', cell: (r) => r.name, sortKey: 'name', locked: true, defaultVisible: true },
  { id: 'size', label: 'Size', cell: (r) => String(r.size), sortKey: 'size', align: 'right' },
  { id: 'note', label: 'Note', cell: () => 'n/a' },
];

const ROWS: Row[] = [
  { id: 'a', name: 'Alpha', size: 1 },
  { id: 'b', name: 'Beta', size: 2 },
];

function selection(over: Partial<ListRowSelection<Row>> = {}): ListRowSelection<Row> {
  return {
    isSelected: () => false,
    selectableReason: () => null,
    onToggleRow: vi.fn(),
    pageState: 'none',
    onTogglePage: vi.fn(),
    rowLabel: (r) => r.name,
    ...over,
  };
}

function setup(over: Partial<ListTableProps<Row>> = {}) {
  const props: ListTableProps<Row> = {
    label: 'Things',
    columns: COLS,
    rows: ROWS,
    getRowId: (r) => r.id,
    sort: null,
    onSort: vi.fn(),
    total: 2,
    offset: 0,
    cards: <div data-testid="the-cards">cards</div>,
    testId: 'lt',
    ...over,
  };
  return { props, ...render(<ListTable {...props} />) };
}

describe('resolveColumns', () => {
  const all = ['name', 'size', 'note'];

  it('treats a column whose available() returns false as absent', () => {
    const cols: ListColumn<Row>[] = [...COLS, { id: 'x', label: 'X', cell: () => '', available: () => false }];
    const r = resolveColumns(cols, [...all, 'x'], new Set([...all, 'x']), ctx);
    expect(r.shown.map((c) => c.id)).toEqual(all);
    expect(r.chooserItems.map((c) => c.id)).toEqual(all);
  });

  it('lists a column with a {reason} but does not draw it', () => {
    const cols: ListColumn<Row>[] = [
      ...COLS,
      { id: 'org', label: 'Org', cell: () => '', available: () => ({ reason: 'Only in all-org view' }) },
    ];
    const r = resolveColumns(cols, [...all, 'org'], new Set([...all, 'org']), ctx);
    expect(r.shown.map((c) => c.id)).not.toContain('org');
    expect(r.chooserItems.find((i) => i.id === 'org')).toMatchObject({
      label: 'Org',
      unavailableReason: 'Only in all-org view',
    });
  });

  it('passes the context to available()', () => {
    const available = vi.fn(() => true);
    resolveColumns([{ ...COLS[0], available }], ['name'], new Set(['name']), ctx);
    expect(available).toHaveBeenCalledWith(ctx);
  });

  it('always shows a locked column, even when it is not in visibleIds', () => {
    const r = resolveColumns(COLS, all, new Set(['size']), ctx);
    expect(r.shown.map((c) => c.id)).toEqual(['name', 'size']);
    expect(r.chooserItems.find((i) => i.id === 'name')?.locked).toBe(true);
  });

  it('follows the user order; ids missing from the order go last in registry order', () => {
    const r = resolveColumns(COLS, ['note', 'name'], new Set(all), ctx);
    expect(r.shown.map((c) => c.id)).toEqual(['note', 'name', 'size']);
    expect(r.chooserItems.map((c) => c.id)).toEqual(['note', 'name', 'size']);
  });

  it('ignores ids in the order that are not in the registry', () => {
    const r = resolveColumns(COLS, ['ghost', 'size'], new Set(all), ctx);
    expect(r.shown.map((c) => c.id)).toEqual(['size', 'name', 'note']);
  });
});

describe('ListTable', () => {
  it('renders through ResponsiveTable with the cards slot', () => {
    setup();
    expect(screen.getByTestId('responsive-table')).toBeInTheDocument();
    expect(within(screen.getByTestId('responsive-table-cards')).getByTestId('the-cards')).toBeInTheDocument();
    expect(within(screen.getByTestId('responsive-table-desktop')).getByRole('table', { name: 'Things' })).toBeInTheDocument();
  });

  it('draws the resolved columns in order', () => {
    const r = resolveColumns(COLS, ['note', 'size', 'name'], new Set(['note', 'size', 'name']), ctx);
    setup({ columns: r.shown });
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent?.trim());
    expect(heads).toEqual(['Note', 'Size', 'Name']);
  });

  it('draws sortable headers as SortableTh with aria-sort and calls onSort with the sortKey', () => {
    const { props } = setup({ sort: { key: 'size', dir: 'desc' } });
    const heads = screen.getAllByRole('columnheader');
    expect(heads[0]).toHaveAttribute('aria-sort', 'none');
    expect(heads[1]).toHaveAttribute('aria-sort', 'descending');
    fireEvent.click(screen.getByTestId('lt-sort-name'));
    expect(props.onSort).toHaveBeenCalledWith('name');
    fireEvent.click(screen.getByTestId('lt-sort-size'));
    expect(props.onSort).toHaveBeenCalledWith('size');
  });

  it('shows ascending when the active sort is asc', () => {
    setup({ sort: { key: 'name', dir: 'asc' } });
    expect(screen.getAllByRole('columnheader')[0]).toHaveAttribute('aria-sort', 'ascending');
  });

  it('draws a column without a sortKey as a plain header', () => {
    setup();
    const note = screen.getByRole('columnheader', { name: 'Note' });
    expect(note).not.toHaveAttribute('aria-sort');
    expect(within(note).queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('lt-sort-note')).toBeNull();
  });

  // A sort button does not take the row's text-transform or letter-spacing (the
  // browser resets both on a button), so sortable headers read in mixed case. A
  // plain header must read the same: nothing in the header row sets either (#14388).
  it('sets a plain header in the same case and spacing as a sortable one', () => {
    const cols = COLS.map((c) => (c.id === 'size' ? { ...c, sortDisabledReason: 'Not for every class' } : c));
    const { container } = setup({ columns: cols });
    const head = container.querySelector('thead')!;
    for (const el of [head, ...Array.from(head.querySelectorAll('*'))]) {
      expect(el.getAttribute('class') ?? '', el.outerHTML.slice(0, 80)).not.toMatch(/\b(uppercase|tracking-wide)\b/);
    }
  });

  it('draws a column with sortDisabledReason as a header without a sort button that says why', () => {
    const cols = COLS.map((c) => (c.id === 'note' ? { ...c, sortDisabledReason: 'Not for every class' } : c));
    setup({ columns: cols });
    const note = screen.getByTestId('lt-sort-disabled-note');
    expect(note).toHaveAttribute('title', 'Not for every class');
    expect(within(note).queryByRole('button')).toBeNull();
    expect(within(note).getByText('Not for every class')).toHaveClass('sr-only');
  });

  it.each(['size', 'note'])('the header of %s explains its column: by pointer, by keyboard and to a screen reader', async (id) => {
    const onSort = vi.fn();
    setup({ onSort, columns: COLS.map((c) => (c.id === id ? { ...c, hint: 'What this column counts' } : c)) });
    const label = COLS.find((c) => c.id === id)!.label;
    const help = screen.getByRole('button', { name: `About ${label}` });
    expect(help.closest('th')).toHaveTextContent(label);
    expect(screen.queryByRole('tooltip')).toBeNull();

    act(() => help.focus());
    expect(screen.getByRole('tooltip')).toHaveTextContent('What this column counts');
    expect(help).toHaveAccessibleDescription('What this column counts');
    fireEvent.keyDown(help, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.mouseEnter(help);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    // Asking what it means does not sort.
    fireEvent.click(help);
    expect(onSort).not.toHaveBeenCalled();
  });

  it('a column that cannot be sorted says both why and what it is', () => {
    setup({ columns: COLS.map((c) => (c.id === 'note' ? { ...c, hint: 'What this column counts', sortDisabledReason: 'Not for every class' } : c)) });
    const note = screen.getByTestId('lt-sort-disabled-note');
    expect(within(note).getByText('Not for every class')).toHaveClass('sr-only');
    expect(within(note).getByRole('button', { name: 'About Note' })).toBeInTheDocument();
  });

  it('sets aria-rowcount to total + 1, or -1 when the total is unknown', () => {
    const { unmount } = setup({ total: 120 });
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', '121');
    unmount();
    setup({ total: null });
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', '-1');
  });

  it('numbers rows from the page offset: page 2 of size 50 starts at 52', () => {
    setup({ offset: 50, total: 120 });
    expect(screen.getAllByRole('row')[0]).toHaveAttribute('aria-rowindex', '1');
    const first = screen.getByTestId('lt-row-a');
    const second = screen.getByTestId('lt-row-b');
    expect(first).toHaveAttribute('aria-rowindex', '52');
    expect(second).toHaveAttribute('aria-rowindex', '53');
    expect(first).toHaveAttribute('data-row-index', '0');
    expect(second).toHaveAttribute('data-row-index', '1');
  });

  it('marks the name cell, and prefers the column with card: "title"', () => {
    const { unmount } = setup();
    expect(screen.getByTestId('lt-row-a').querySelectorAll('[data-name-cell]')).toHaveLength(1);
    expect(screen.getByTestId('lt-row-a').querySelector('[data-name-cell]')).toHaveTextContent('Alpha');
    unmount();
    const cols = [COLS[1], { ...COLS[0], card: 'title' as const }];
    setup({ columns: cols });
    expect(screen.getByTestId('lt-row-a').querySelector('[data-name-cell]')).toHaveTextContent('Alpha');
  });

  it('right-aligns cells of a right-aligned column', () => {
    setup();
    expect(within(screen.getByTestId('lt-row-a')).getByText('1')).toHaveClass('text-right');
  });

  it('page checkbox: indeterminate for some, checked for all, calls onTogglePage', () => {
    const { unmount } = setup({ selection: selection({ pageState: 'some' }) });
    const box = screen.getByTestId('lt-select-page') as HTMLInputElement;
    expect(box.closest('th')).toHaveClass('print:hidden');
    expect(screen.getByTestId('lt-select-a').closest('td')).toHaveClass('print:hidden');
    expect(box).toHaveAccessibleName('Select all on this page');
    expect(box.indeterminate).toBe(true);
    expect(box.checked).toBe(false);
    unmount();
    const onTogglePage = vi.fn();
    setup({ selection: selection({ pageState: 'all', onTogglePage }) });
    const all = screen.getByTestId('lt-select-page') as HTMLInputElement;
    expect(all.checked).toBe(true);
    expect(all.indeterminate).toBe(false);
    fireEvent.click(all);
    expect(onTogglePage).toHaveBeenCalledTimes(1);
  });

  it('row checkbox: named after the row, reflects selection, passes shiftKey', () => {
    const onToggleRow = vi.fn();
    setup({ selection: selection({ onToggleRow, isSelected: (id) => id === 'b' }) });
    const a = screen.getByTestId('lt-select-a') as HTMLInputElement;
    expect(a).toHaveAccessibleName('Select Alpha');
    expect(a.checked).toBe(false);
    expect((screen.getByTestId('lt-select-b') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId('lt-row-b')).toHaveAttribute('data-ticked');
    expect(screen.getByTestId('lt-row-a')).not.toHaveAttribute('data-ticked');
    // The tint hangs on the attribute: a tick leaves the class alone, or the browser styles the row anew.
    expect(screen.getByTestId('lt-row-b')).toHaveClass('data-ticked:not-hover:bg-primary/5');
    expect(screen.getByTestId('lt-row-b').className).toBe(screen.getByTestId('lt-row-a').className);
    fireEvent.click(a);
    expect(onToggleRow).toHaveBeenLastCalledWith(ROWS[0], false);
    fireEvent.click(a, { shiftKey: true });
    expect(onToggleRow).toHaveBeenLastCalledWith(ROWS[0], true);
  });

  it('disables the checkbox of a non-selectable row with the reason as title', () => {
    const onToggleRow = vi.fn();
    setup({
      selection: selection({ onToggleRow, selectableReason: (r) => (r.id === 'b' ? 'Already archived' : null) }),
    });
    const b = screen.getByTestId('lt-select-b');
    expect(b).toBeDisabled();
    expect(b).toHaveAttribute('title', 'Already archived');
    expect(screen.getByTestId('lt-select-a')).not.toBeDisabled();
    fireEvent.click(b);
    expect(onToggleRow).not.toHaveBeenCalled();
  });

  it('draws no checkbox column without a selection', () => {
    setup();
    expect(screen.queryByTestId('lt-select-page')).toBeNull();
    expect(screen.queryByTestId('lt-select-a')).toBeNull();
  });

  it('renders the actions cell through renderRowActions, with an sr-only header', () => {
    const renderRowActions = vi.fn((row: Row, i: number) => (
      <button type="button" data-testid={`act-${row.id}`}>{`do ${i}`}</button>
    ));
    setup({ renderRowActions });
    expect(screen.getByTestId('act-a')).toHaveTextContent('do 0');
    expect(screen.getByTestId('act-b')).toHaveTextContent('do 1');
    const header = screen.getByRole('columnheader', { name: 'Row actions' });
    expect(within(header).getByText('Row actions')).toHaveClass('sr-only');
  });

  it('sets aria-busy and dims the body while a refetch runs', () => {
    const { unmount } = setup({ busy: true });
    expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('lt-row-a').closest('tbody')).toHaveClass('opacity-60');
    unmount();
    setup();
    expect(screen.getByRole('table')).not.toHaveAttribute('aria-busy', 'true');
  });

  it('passes tbodyRef and the body handlers through', () => {
    const ref = { current: null as HTMLTableSectionElement | null };
    const onBodyKeyDown = vi.fn();
    const onBodyFocus = vi.fn();
    setup({ tbodyRef: ref, onBodyKeyDown, onBodyFocus });
    expect(ref.current?.tagName).toBe('TBODY');
    fireEvent.keyDown(screen.getByTestId('lt-row-a'), { key: 'ArrowDown' });
    expect(onBodyKeyDown).toHaveBeenCalled();
    fireEvent.focus(screen.getByTestId('lt-row-a'));
    expect(onBodyFocus).toHaveBeenCalled();
  });
});

describe('ListTable: row layout (#14460)', () => {
  it('draws exactly as before when no row layout is given', () => {
    setup({ selection: selection(), renderRowActions: () => <button type="button">menu</button>, offset: 50, total: 60 });
    const body = screen.getByTestId('lt').querySelector('tbody')!;
    const trs = Array.from(body.querySelectorAll('tr'));
    expect(trs.map((tr) => tr.getAttribute('aria-rowindex'))).toEqual(['52', '53']);
    expect(trs.map((tr) => tr.getAttribute('data-row-index'))).toEqual(['0', '1']);
    expect(trs.map((tr) => tr.className)).toEqual(Array(2).fill('group/row hover:bg-muted/40 data-ticked:not-hover:bg-primary/5'));
    expect(body.querySelector('[data-ticked]')).toBeNull();
    // The name cell holds the cell's content as it is: no wrapper, no lead.
    const nameCell = trs[0]!.querySelector('[data-name-cell]')!;
    expect(nameCell.innerHTML).toBe('Alpha');
    expect(body.querySelector('[data-row-lead]')).toBeNull();
  });

  it('a layout that returns nothing for every row changes nothing', () => {
    const plain = setup({ selection: selection(), offset: 50, total: 60 });
    const before = plain.container.innerHTML;
    plain.unmount();
    const laidOut = setup({ selection: selection(), offset: 50, total: 60, rowLayout: () => undefined });
    expect(laidOut.container.innerHTML).toBe(before);
  });

  it('draws the lead in the name cell, the group edge and a full-width line after a row', () => {
    setup({
      selection: selection(),
      renderRowActions: () => <button type="button">menu</button>,
      offset: 50,
      total: 60,
      rowLayout: (r) =>
        r.id === 'a'
          ? { grouped: true, lead: <button type="button">toggle</button>, after: <button type="button">2 hidden</button> }
          : { grouped: true },
    });
    const body = screen.getByTestId('lt').querySelector('tbody')!;
    const trs = Array.from(body.querySelectorAll('tr'));
    expect(trs).toHaveLength(3);
    // Every drawn row takes the next row index, the line included.
    expect(trs.map((tr) => tr.getAttribute('aria-rowindex'))).toEqual(['52', '53', '54']);
    // Only data rows take part in keyboard navigation.
    expect(trs.map((tr) => tr.getAttribute('data-row-index'))).toEqual(['0', null, '1']);
    const lead = within(trs[0]!.querySelector('[data-name-cell]') as HTMLElement).getByRole('button', { name: 'toggle' });
    expect(lead.closest('[data-row-lead]')).not.toBeNull();
    expect(trs[0]!.querySelector('[data-name-cell]')).toHaveTextContent('toggleAlpha');
    const line = trs[1]!;
    expect(line).toHaveAttribute('data-testid', 'lt-after-a');
    const cell = line.querySelector('td')!;
    // checkbox + three columns + actions
    expect(cell).toHaveAttribute('colspan', '5');
    expect(within(cell).getByRole('button', { name: '2 hidden' })).toBeInTheDocument();
    for (const tr of trs) expect(tr.className).toContain('border-l-primary/40');
  });
});

describe('ListTable: the fixed cell of the row buttons', () => {
  const draw = (over: Partial<ListTableProps<Row>> = {}) => {
    setup({ selection: selection({ isSelected: (id) => id === 'a' }), renderRowActions: () => <button type="button">menu</button>, ...over });
    const table = screen.getByTestId('lt');
    return { head: table.querySelector('thead th:last-child')!, ticked: screen.getByTestId('lt-row-a').lastElementChild!, plain: screen.getByTestId('lt-row-b').lastElementChild! };
  };

  it('has the shade of the head row, and nothing shines through it', () => {
    const { head } = draw();
    expect(head).toHaveClass('sticky', STICKY_HEAD_SHADE);
    expect(head).not.toHaveClass('bg-muted');
  });

  it('carries the tint of a ticked row to the end, over the colour of the card', () => {
    const { ticked, plain } = draw();
    expect(ticked).toHaveClass('sticky', 'bg-card', 'group-data-ticked/row:not-group-hover/row:from-primary/5', 'group-data-ticked/row:not-group-hover/row:to-primary/5');
    expect(ticked.parentElement).toHaveAttribute('data-ticked');
    expect(plain.className).toBe(ticked.className);
    expect(plain.parentElement).not.toHaveAttribute('data-ticked');
  });

  it('a ticked row whose record is open keeps the tint of the open one', () => {
    const { ticked } = draw({ isCurrentRow: (row) => row.id === 'a' });
    expect(ticked).toHaveClass('bg-card', 'from-primary/10', 'to-primary/10');
    expect(ticked.className).not.toMatch(/primary\/5/);
  });
});
