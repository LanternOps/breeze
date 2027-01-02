import type { JSX, MouseEvent, ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { ListCards } from '../list/ListCards';
import { ListTable } from '../list/ListTable';
import type { ListSort } from '../list/parts';
import type { ListColumn } from '../list/types';

export interface HistoryColumn<Row> extends ListColumn<Row> {
  /** What a card draws in place of `cell`, where the cell is made for the width of a column. */
  cardCell?: (row: Row) => ReactNode;
}

/** The box that scrolls is the one of the table, so that its head stays in sight. On a phone the page scrolls. */
const SCROLL_BOX = {
  tall: 'sm:[&_div:has(>table)]:max-h-[560px]',
  low: 'sm:[&_div:has(>table)]:max-h-96',
};
/** As STICKY_TABLE_HEAD: opaque below the band that the head's row draws. */
const HEAD_STAYS = '[&_thead]:sticky [&_thead]:top-0 [&_thead]:z-10 [&_thead]:bg-card';
/** On a card everything is read whole: a long word breaks, and a name is not cut off. */
const READ_WHOLE = 'wrap-anywhere [&_.truncate]:line-clamp-none [&_.truncate]:whitespace-normal [&_.truncate]:[word-break:normal]';

/**
 * The rows of a history or a log: a table, and on a phone cards from the same
 * columns. Both stand in the DOM: rows are `<testId>-table-row-<id>`, cards
 * `<testId>-cards-card-<id>`. The page keeps its filters, its order and its
 * "load more".
 */
export function HistoryTable<Row>({
  label, columns, rows, getRowId, total, offset = 0, sort = null, onSort, onSortChange,
  renderRowActions, renderCardActions = renderRowActions, renderDetail, onRowClick, empty, scrollBox, className, testId,
}: {
  label: string;
  columns: readonly HistoryColumn<Row>[];
  rows: readonly Row[];
  getRowId(row: Row): string;
  /** How many rows there are with those not read yet; null = unknown. */
  total: number | null;
  /** Index of the first row in the whole result. */
  offset?: number;
  sort?: ListSort | null;
  /** A click on the head of a column with a `sortKey`. */
  onSort?(key: string): void;
  /** A choice in the select above the cards; null = the default order. */
  onSortChange?(sort: ListSort | null): void;
  renderRowActions?(row: Row): ReactNode;
  renderCardActions?(row: Row): ReactNode;
  /** What an opened row shows below itself; null while it is closed. */
  renderDetail?(row: Row): ReactNode;
  /** A click anywhere on a row or card. Needs a button in the row as well, for the keyboard. */
  onRowClick?(id: string): void;
  /** Stands below the names of the columns while there are no rows. */
  empty?: ReactNode;
  /** Gives a long table a box of its own that scrolls below its head. */
  scrollBox?: keyof typeof SCROLL_BOX;
  className?: string;
  testId: string;
}): JSX.Element {
  const openRows = renderDetail ? rows.filter((row) => renderDetail(row) !== null).length : 0;
  const shared = {
    rows,
    getRowId,
    sort,
    rowLayout: renderDetail && ((row: Row) => ({ after: renderDetail(row) })),
  };
  const openRow = onRowClick && ((event: MouseEvent) => {
    const id = (event.target as Element).closest('[data-focus-row]')?.getAttribute('data-focus-row');
    if (id) onRowClick(id);
  });

  return (
    <div
      onClick={openRow}
      className={cn(scrollBox && [SCROLL_BOX[scrollBox], HEAD_STAYS], onRowClick && '[&_[data-focus-row]]:cursor-pointer', className)}
    >
      <ListTable
        {...shared}
        label={label}
        columns={columns}
        onSort={(key) => onSort?.(key)}
        // The line of an opened row counts as a row.
        total={total === null ? null : total + openRows}
        offset={offset}
        renderRowActions={renderRowActions}
        variant="flat"
        cards={(
          <div className={READ_WHOLE}>
            <ListCards
              {...shared}
              columns={columns.map((column) => (column.cardCell ? { ...column, cell: column.cardCell } : column))}
              onSortChange={(next) => onSortChange?.(next)}
              renderRowActions={renderCardActions}
              testId={`${testId}-cards`}
            />
          </div>
        )}
        testId={`${testId}-table`}
      />
      {rows.length === 0 && empty}
    </div>
  );
}
