import type { ListRowSelection } from './parts';
import type { ListSelectionApi } from './useListSelection';

/** The most rows one action takes. */
export interface TickLimit<Row> {
  max: number;
  /** Shown on a box that cannot be ticked any more. */
  reason: string;
  /** The rows that count towards `max`, when they are more than the rows drawn here. */
  of?: readonly Row[];
}

interface RowSelectionArgs<Row> {
  /** The rows the select-all box and a range with Shift go over, in the order they are drawn. */
  rows: readonly Row[];
  getRowId(row: Row): string;
  /** The row's name, for "Select <name>". */
  rowLabel(row: Row): string;
  limit?: TickLimit<Row>;
}

/**
 * `useListSelection` as `SelectPageBox` and `SelectRowBox` take it, for a list
 * that draws its own rows. With a `limit`, a select-all or a range keeps what
 * was ticked before and adds rows from the top until the limit is reached; the
 * select-all box of a list that cannot be ticked further clears it.
 */
export function listRowSelection<Row, Q>(
  selection: ListSelectionApi<Row, Q>,
  { rows, getRowId, rowLabel, limit }: RowSelectionArgs<Row>,
): ListRowSelection<Row> {
  const counted = limit?.of ?? rows;

  /** From the selection as it is now, not as it was drawn. */
  const tickedNow = (): Row[] => {
    const now = selection.snapshot();
    const ids = new Set(now.mode === 'ids' ? now.rows.map((ticked) => getRowId(ticked.row)) : []);
    return counted.filter((row) => ids.has(getRowId(row)));
  };

  const withinLimit = (change: () => void) => {
    if (!limit) return change();
    const before = new Set(tickedNow().map(getRowId));
    change();
    const added = tickedNow().filter((row) => !before.has(getRowId(row)));
    const excess = added.slice(Math.max(0, limit.max - before.size));
    if (excess.length > 0) selection.untickRows(excess);
  };

  const isFull = limit !== undefined && counted.filter((row) => selection.isSelected(getRowId(row))).length >= limit.max;

  return {
    isSelected: selection.isSelected,
    selectableReason: (row) =>
      selection.selectableReason(row) ?? (isFull && !selection.isSelected(getRowId(row)) ? limit.reason : null),
    onToggleRow: (row, shiftKey) => withinLimit(() => selection.toggleRow(row, { shiftKey, pageRows: rows })),
    pageState: selection.pageState(rows),
    onTogglePage: () => {
      if (isFull && selection.pageState(rows) !== 'none') selection.untickRows(rows);
      else withinLimit(() => selection.togglePage(rows));
    },
    rowLabel,
  };
}
