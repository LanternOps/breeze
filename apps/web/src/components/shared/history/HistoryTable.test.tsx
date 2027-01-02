import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '../../../lib/i18n';
import { HistoryTable, type HistoryColumn } from './HistoryTable';

interface Line { id: string; what: string; when: string }
const rows: Line[] = [
  { id: 'a', what: 'Signed in', when: '10:00' },
  { id: 'b', what: 'Signed out', when: '11:00' },
];
const columns: HistoryColumn<Line>[] = [
  { id: 'when', label: 'Time', card: 'subtitle', cell: (row) => row.when, cardCell: (row) => `at ${row.when}` },
  { id: 'what', label: 'Action', card: 'title', sortKey: 'what', cell: (row) => row.what },
];
type Props = Partial<Parameters<typeof HistoryTable<Line>>[0]>;
const show = (props: Props = {}) => render(
  <HistoryTable label="History" columns={columns} rows={rows} getRowId={(row) => row.id} total={rows.length} testId="lines" {...props} />,
);
const row = (id: string) => screen.getByTestId(`lines-table-row-${id}`);
const card = (id: string) => screen.getByTestId(`lines-cards-card-${id}`);

describe('HistoryTable', () => {
  it('shows each line as a row and as a card, in the order it was given', () => {
    show();
    const table = screen.getByRole('table', { name: 'History' });
    expect(within(table).getAllByRole('columnheader').map((head) => head.textContent)).toEqual(['Time', 'Action']);
    expect(row('a').compareDocumentPosition(row('b')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card('a').compareDocumentPosition(card('b')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row('a')).toHaveTextContent('10:00');
    expect(card('a')).toHaveTextContent('at 10:00');
    expect(card('a')).toHaveTextContent('Signed in');
  });

  it('says which column its one order follows, and offers no other', () => {
    show({ columns: [{ ...columns[0]!, fixedOrder: 'desc' }, { id: 'what', label: 'Action', cell: (row) => row.what }] });
    const [when, what] = screen.getAllByRole('columnheader');
    expect(when).toHaveAttribute('aria-sort', 'descending');
    expect(what).not.toHaveAttribute('aria-sort');
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('breaks long words on a card and cuts nothing off', () => {
    show();
    expect(screen.getByTestId('lines-cards').closest('.wrap-anywhere')).toHaveClass('[&_.truncate]:whitespace-normal');
  });

  it('keeps the head in sight only where the table has a box of its own', () => {
    const { container, unmount } = show({ scrollBox: 'tall' });
    expect(container.firstElementChild).toHaveClass('[&_thead]:sticky', 'sm:[&_div:has(>table)]:max-h-[560px]');
    // The box of the selector is the one that holds the table.
    expect(screen.getByRole('table').parentElement!.matches('div:has(> table)')).toBe(true);
    unmount();
    expect(show().container.firstElementChild).not.toHaveClass('[&_thead]:sticky');
  });

  it('shows what belongs to an opened row below it, in the table and on the card, and counts that line', () => {
    show({ renderDetail: (line) => (line.id === 'a' ? <p>More about it</p> : null) });
    expect(row('a').nextElementSibling).toHaveTextContent('More about it');
    expect(screen.getAllByText('More about it')).toHaveLength(2);
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', '4');
  });

  it('claims no number of rows while it is not known how many there are', () => {
    show({ total: null, renderDetail: () => <p>More about it</p> });
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', '-1');
  });

  it('opens a row by a click anywhere on it or on its card', () => {
    const onRowClick = vi.fn();
    show({ onRowClick });
    fireEvent.click(within(row('b')).getByText('11:00'));
    fireEvent.click(within(card('a')).getByText('Signed in'));
    fireEvent.click(screen.getAllByRole('columnheader')[0]!);
    expect(onRowClick.mock.calls).toEqual([['b'], ['a']]);
  });

  it('puts the actions of a row on its card too, or others where a card needs others', () => {
    const { unmount } = show({ renderRowActions: () => <button type="button">Open</button> });
    expect(within(row('a')).getByRole('button', { name: 'Open' })).toBeInTheDocument();
    expect(within(card('a')).getByRole('button', { name: 'Open' })).toBeInTheDocument();
    unmount();
    show({
      renderRowActions: () => <button type="button">Open</button>,
      renderCardActions: () => <button type="button">Expand</button>,
    });
    expect(within(card('a')).getByRole('button', { name: 'Expand' })).toBeInTheDocument();
    expect(within(card('a')).queryByRole('button', { name: 'Open' })).toBeNull();
  });

  it('keeps the names of the columns while there are no rows and says why below them', () => {
    const empty = <p>Nothing yet</p>;
    const { rerender } = show({ rows: [], total: 0, empty });
    expect(screen.getByRole('columnheader', { name: 'Time' })).toBeInTheDocument();
    expect(screen.getAllByText('Nothing yet')).toHaveLength(1);
    rerender(<HistoryTable label="History" columns={columns} rows={rows} getRowId={(line) => line.id} total={2} testId="lines" empty={empty} />);
    expect(screen.queryByText('Nothing yet')).toBeNull();
  });
});
