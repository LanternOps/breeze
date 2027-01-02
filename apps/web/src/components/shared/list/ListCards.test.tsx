import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ListCards } from './ListCards';
import type { ListColumn } from './types';
import type { ListRowSelection } from './parts';

interface Row {
  id: string;
  name: string;
  owner: string;
  size: number;
  secret: string;
}

const rows: Row[] = [
  { id: 'a', name: 'Alpha', owner: 'Ann', size: 10, secret: 'S1' },
  { id: 'b', name: 'Beta', owner: 'Bob', size: 20, secret: 'S2' },
];

const col = (id: keyof Row, label: string, extra: Partial<ListColumn<Row>> = {}): ListColumn<Row> => ({
  id,
  label,
  cell: (r) => <span data-testid={`cell-${id}-${r.id}`}>{String(r[id])}</span>,
  ...extra,
});

const columns: ListColumn<Row>[] = [
  col('size', 'Size', { sortKey: 'size' }),
  col('name', 'Name', { card: 'title', sortKey: 'meta.name' }),
  col('owner', 'Owner', { card: 'subtitle' }),
  col('secret', 'Secret', { card: 'hidden' }),
];

function selectionOf(over: Partial<ListRowSelection<Row>> = {}): ListRowSelection<Row> {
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

function setup(over: Partial<React.ComponentProps<typeof ListCards<Row>>> = {}) {
  const props = {
    columns,
    rows,
    getRowId: (r: Row) => r.id,
    sort: null,
    onSortChange: vi.fn(),
    testId: 'lc',
    ...over,
  };
  render(<ListCards<Row> {...props} />);
  return props;
}

describe('ListCards placement', () => {
  it('reads the name of the customer whole, also in a column of the owner', () => {
    setup({ columns: [col('name', 'Name', { card: 'title' }), col('owner', 'Owner'), col('size', 'Size')] });
    const wraps = (id: string) => screen.getByTestId(id).closest('[class*="line-clamp-none"]');
    expect(wraps('cell-owner-a')).not.toBeNull();
    expect(wraps('cell-size-a')).toBeNull();
  });

  it('puts title, subtitle and fields where the card role says', () => {
    setup();
    const card = screen.getByTestId('lc-card-a');
    expect(within(card).getByTestId('cell-name-a')).toBeInTheDocument();
    expect(within(card).getByTestId('cell-owner-a')).toBeInTheDocument();
    expect(within(card).getByText('Size')).toBeInTheDocument();
    expect(within(card).getByTestId('cell-size-a')).toBeInTheDocument();
    // title precedes subtitle
    const html = card.innerHTML;
    expect(html.indexOf('cell-name-a')).toBeLessThan(html.indexOf('cell-owner-a'));
    // the title is not drawn as a labelled field
    expect(within(card).queryByText('Name')).toBeNull();
  });

  it('omits hidden columns', () => {
    setup();
    expect(screen.queryByTestId('cell-secret-a')).toBeNull();
    expect(screen.queryByText('Secret')).toBeNull();
  });

  it('orders fields by the columns order', () => {
    const cols = [
      col('name', 'Name', { card: 'title' }),
      col('size', 'Size'),
      col('owner', 'Owner'),
    ];
    setup({ columns: cols });
    const card = screen.getByTestId('lc-card-a');
    const html = card.innerHTML;
    expect(html.indexOf('cell-size-a')).toBeLessThan(html.indexOf('cell-owner-a'));
    setup({ columns: [cols[0]!, cols[2]!, cols[1]!], testId: 'lc2' });
    const html2 = screen.getByTestId('lc2-card-a').innerHTML;
    expect(html2.indexOf('cell-owner-a')).toBeLessThan(html2.indexOf('cell-size-a'));
  });

  it('makes the first column the title when none is marked, and a card-less column a field', () => {
    setup({ columns: [col('owner', 'Owner'), col('size', 'Size')] });
    const card = screen.getByTestId('lc-card-a');
    expect(within(card).queryByText('Owner')).toBeNull();
    expect(within(card).getByText('Size')).toBeInTheDocument();
    expect(within(card).getByTestId('cell-owner-a').closest('.font-medium')).not.toBeNull();
  });
});

describe('ListCards selection', () => {
  it('renders no checkbox without selection', () => {
    setup();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('ticks the whole page from one box above the cards, in its three states', () => {
    const states = (pageState: 'none' | 'some' | 'all') => {
      const selection = selectionOf({ pageState });
      const view = render(<ListCards<Row> columns={columns} rows={rows} getRowId={(r) => r.id} sort={null} onSortChange={vi.fn()} selection={selection} testId="lc" />);
      const box = screen.getByRole('checkbox', { name: 'Select all on this page' }) as HTMLInputElement;
      const shown = { checked: box.checked, some: box.indeterminate };
      fireEvent.click(box);
      expect(selection.onTogglePage).toHaveBeenCalledTimes(1);
      // Above the first card, and as easy to hit as a card's own box.
      expect(box.compareDocumentPosition(screen.getByTestId('lc-card-a')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(box.closest('label')!.className).toContain('min-h-11');
      expect(box.closest('label')).toHaveClass('print:hidden');
      expect(within(screen.getByTestId('lc-card-a')).getAllByRole('checkbox')[0]!.closest('label')).toHaveClass('print:hidden');
      view.unmount();
      return shown;
    };
    expect(states('none')).toEqual({ checked: false, some: false });
    expect(states('some')).toEqual({ checked: false, some: true });
    expect(states('all')).toEqual({ checked: true, some: false });
  });

  it('the box for the page waits while the list is busy', () => {
    setup({ selection: selectionOf(), busy: true });
    expect(screen.getByTestId('lc-select-page')).toBeDisabled();
  });

  it('a tap beside the box of a card ticks that card: 40 px each way, the text where it was', () => {
    const selection = selectionOf();
    setup({ selection });
    const box = screen.getByTestId('lc-card-select-a');
    const area = box.closest('label')!;
    // A 20 px box and 10 px around it, laid over the padding of the card.
    expect(area).toHaveClass('relative', 'h-5', 'w-5', 'before:absolute', 'before:-inset-2.5');
    expect(box).toHaveAccessibleName('Select Alpha');
    fireEvent.click(area);
    expect(selection.onToggleRow).toHaveBeenCalledTimes(1);
    expect(selection.onToggleRow).toHaveBeenCalledWith(rows[0], false);
  });

  it('draws the checkbox first in the card, labelled, checked and passing shiftKey', () => {
    const selection = selectionOf({ isSelected: (id) => id === 'a' });
    setup({ selection });
    const card = screen.getByTestId('lc-card-a');
    const box = within(card).getByTestId('lc-card-select-a') as HTMLInputElement;
    expect(box).toHaveAccessibleName('Select Alpha');
    expect(box.checked).toBe(true);
    expect(card.querySelector('input, button, a, select')).toBe(box);
    expect((screen.getByTestId('lc-card-select-b') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(box, { shiftKey: true });
    expect(selection.onToggleRow).toHaveBeenCalledWith(rows[0], true);
    fireEvent.click(screen.getByTestId('lc-card-select-b'));
    expect(selection.onToggleRow).toHaveBeenLastCalledWith(rows[1], false);
  });

  it('marks a ticked card with a ring', () => {
    setup({ selection: selectionOf({ isSelected: (id) => id === 'a' }) });
    const [ticked, other] = [screen.getByTestId('lc-card-a'), screen.getByTestId('lc-card-b')];
    expect(ticked).toHaveAttribute('data-ticked');
    expect(other).not.toHaveAttribute('data-ticked');
    expect(ticked.firstElementChild).toHaveClass('group-data-ticked/card:ring-2');
    // No class changes with a tick: the browser would style the whole page anew, 200 cards at once.
    expect([ticked.className, ticked.firstElementChild!.className]).toEqual([other.className, other.firstElementChild!.className]);
  });

  it('disables an unselectable row and shows the reason', () => {
    setup({ selection: selectionOf({ selectableReason: (r) => (r.id === 'b' ? 'Decommissioned' : null) }) });
    const box = screen.getByTestId('lc-card-select-b') as HTMLInputElement;
    expect(box.disabled).toBe(true);
    expect(box).toHaveAttribute('title', 'Decommissioned');
    expect(screen.getByTestId('lc-card-select-a')).not.toBeDisabled();
  });
});

describe('ListCards row actions', () => {
  it('renders the row menu inside the card actions area', () => {
    setup({ renderRowActions: (r, i) => <button data-testid={`menu-${r.id}`}>{`menu ${i}`}</button> });
    const actions = screen.getByTestId('lc-card-actions-a');
    expect(actions.closest('.border-t')?.className).toContain('min-h-11');
    expect(within(actions).getByTestId('menu-a')).toHaveTextContent('menu 0');
    expect(within(screen.getByTestId('lc-card-actions-b')).getByTestId('menu-b')).toHaveTextContent('menu 1');
  });

  it('draws no actions area without renderRowActions', () => {
    setup();
    expect(screen.queryByTestId('lc-card-actions-a')).toBeNull();
  });
});

describe('ListCards sort', () => {
  it('lists Default plus asc/desc per sortable column', () => {
    setup();
    const select = screen.getByTestId('lc-sort') as HTMLSelectElement;
    expect(screen.getByLabelText('Sort by')).toBe(select);
    expect(Array.from(select.options).map((o) => [o.value, o.textContent])).toEqual([
      ['', 'Default order'],
      ['size:asc', 'Size, ascending'],
      ['size:desc', 'Size, descending'],
      ['meta.name:asc', 'Name, ascending'],
      ['meta.name:desc', 'Name, descending'],
    ]);
    expect(select.value).toBe('');
  });

  it('reflects the current sort', () => {
    setup({ sort: { key: 'meta.name', dir: 'desc' } });
    expect((screen.getByTestId('lc-sort') as HTMLSelectElement).value).toBe('meta.name:desc');
  });

  it('calls onSortChange with the choice and null for Default', () => {
    const props = setup({ sort: { key: 'size', dir: 'asc' } });
    const select = screen.getByTestId('lc-sort');
    fireEvent.change(select, { target: { value: 'size:desc' } });
    expect(props.onSortChange).toHaveBeenLastCalledWith({ key: 'size', dir: 'desc' });
    fireEvent.change(select, { target: { value: '' } });
    expect(props.onSortChange).toHaveBeenLastCalledWith(null);
  });

  it('has no select when nothing is sortable', () => {
    setup({ columns: [col('name', 'Name'), col('size', 'Size')] });
    expect(screen.queryByTestId('lc-sort')).toBeNull();
  });
});

describe('ListCards row layout (#14460)', () => {
  it('a layout that returns nothing for every row changes nothing', () => {
    setup();
    const before = screen.getByTestId('lc').outerHTML;
    document.body.innerHTML = '';
    setup({ rowLayout: () => undefined });
    expect(screen.getByTestId('lc').outerHTML).toBe(before);
  });

  it('draws the lead before the title, the group edge, and a line after the card', () => {
    setup({
      rowLayout: (r: Row) =>
        r.id === 'a'
          ? { grouped: true, lead: <button type="button">toggle</button>, after: <button type="button">2 hidden</button> }
          : undefined,
    });
    const items = within(screen.getByTestId('lc')).getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-testid'))).toEqual(['lc-card-a', 'lc-after-a', 'lc-card-b']);
    expect(within(items[0]!).getByRole('button', { name: 'toggle' })).toBeInTheDocument();
    expect(items[0]!.innerHTML).toContain('border-l-primary/40');
    expect(items[2]!.innerHTML).not.toContain('border-l-primary/40');
    expect(within(items[1]!).getByRole('button', { name: '2 hidden' })).toBeInTheDocument();
  });
});
