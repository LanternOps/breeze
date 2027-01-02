import { memo, useEffect, useRef } from 'react';
import type { FocusEventHandler, JSX, KeyboardEventHandler, ReactNode, Ref } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import HelpTooltip from '../HelpTooltip';
import { ResponsiveTable } from '../ResponsiveTable';
import { SortableTh } from '../SortableTh';
import type { ColumnChooserItem } from './ColumnChooser';
import { CURRENT_ROW, STICKY_HEAD_SHADE, type ListRowSelection, type ListSort } from './parts';
import type { ListColumn, ListContext, RowLayout } from './types';
import { useRowRefresh } from './useRowRefresh';

/** Splits the registry into what the table draws and what the chooser lists. */
export function resolveColumns<Row>(
  columns: readonly ListColumn<Row>[],
  order: readonly string[],
  visibleIds: ReadonlySet<string>,
  ctx: ListContext,
): { shown: ListColumn<Row>[]; chooserItems: ColumnChooserItem[] } {
  const byId = new Map(columns.map((c) => [c.id, c]));
  // The user's order first, then any registry column the order does not name.
  const ordered: ListColumn<Row>[] = [];
  const seen = new Set<string>();
  for (const id of order) {
    const col = byId.get(id);
    if (col && !seen.has(id)) {
      ordered.push(col);
      seen.add(id);
    }
  }
  for (const col of columns) {
    if (!seen.has(col.id)) {
      ordered.push(col);
      seen.add(col.id);
    }
  }

  const shown: ListColumn<Row>[] = [];
  const chooserItems: ColumnChooserItem[] = [];
  for (const col of ordered) {
    const availability = col.available ? col.available(ctx) : true;
    if (availability === false) continue;
    const reason = typeof availability === 'object' ? availability.reason : null;
    chooserItems.push({
      id: col.id,
      label: col.label,
      ...(col.locked ? { locked: true } : {}),
      ...(reason !== null ? { unavailableReason: reason } : {}),
      ...(col.hint ? { hint: col.hint } : {}),
    });
    if (reason === null && (col.locked || visibleIds.has(col.id))) shown.push(col);
  }
  return { shown, chooserItems };
}

export interface ListTableProps<Row> {
  /** Accessible name of the table. */
  label: string;
  /** Already resolved: shown, in order. */
  columns: readonly ListColumn<Row>[];
  rows: readonly Row[];
  getRowId(row: Row): string;
  sort: ListSort | null;
  /** The sort key whose order is being read; the rows, and `sort`, are still of the one before. */
  sortPendingKey?: string;
  /** The caller flips the direction. */
  onSort(key: string): void;
  /** null = unknown. */
  total: number | null;
  /** Index of the first row of this page in the whole result: (page - 1) * pageSize. */
  offset: number;
  selection?: ListRowSelection<Row>;
  /** A row's actions; null when the row has none to show (the cell stays, empty). */
  renderRowActions?(row: Row, rowIndex: number): ReactNode;
  /** The phone layout, passed straight to ResponsiveTable. */
  cards: ReactNode;
  /** A refetch is running. */
  busy?: boolean;
  /** The next page is on its way: the box for the whole page waits for it. */
  selectPageDisabled?: boolean;
  tbodyRef?: Ref<HTMLTableSectionElement>;
  onBodyKeyDown?: KeyboardEventHandler<HTMLTableSectionElement>;
  onBodyFocus?: FocusEventHandler<HTMLTableSectionElement>;
  variant?: 'card' | 'flat';
  /**
   * A row's lead, group edge and line after it (#14460). Absent, or undefined
   * for a row, draws the row as a plain one.
   */
  rowLayout?(row: Row): RowLayout | undefined;
  /** The row whose record is open: marked with `aria-current` and a tint. */
  isCurrentRow?(row: Row): boolean;
  testId: string;
}

/** The group's left edge: on the row's first cell, so it sits at the table's edge. */
export const GROUP_EDGE_ROW = '[&>td:first-child]:border-l-2 [&>td:first-child]:border-l-primary/40';

const checkboxClass = 'h-4 w-4 rounded border-border disabled:cursor-not-allowed disabled:opacity-50';

/**
 * The row-actions column stays at the right edge of the card while a wide table
 * scrolls inside it, so the row menu is never scrolled out of reach.
 */
const STICKY_END = 'sticky right-0 z-[1] shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.15)]';

/** The tint of the row under the pointer, over the opaque cell of the row buttons. */
const ROW_HOVER_END = 'group-hover/row:bg-linear-to-r group-hover/row:from-muted/40 group-hover/row:to-muted/40';

/**
 * The tint of a ticked row, by `data-ticked`: another `class` makes the browser style every cell of the row
 * anew (the print rules ask for parts of class names), which took most of the time of a tick on 200 rows.
 */
const TICKED_ROW = 'data-ticked:not-hover:bg-primary/5';
const TICKED_ROW_END =
  'group-data-ticked/row:bg-linear-to-r group-data-ticked/row:not-group-hover/row:from-primary/5 group-data-ticked/row:not-group-hover/row:to-primary/5';

interface TableRowProps<Row> extends Pick<ListTableProps<Row>, 'columns' | 'renderRowActions' | 'testId'> {
  row: Row;
  id: string;
  index: number;
  rowIndex: number;
  /** The index of the line after the row, when it has one. */
  afterIndex: number;
  nameColumnId: string | undefined;
  columnCount: number;
  /** Absent: the list takes no selection. */
  onToggleRow: ListRowSelection<Row>['onToggleRow'] | undefined;
  /** The row's name, for its checkbox. */
  name: string | undefined;
  selected: boolean;
  reason: string | null;
  grouped: boolean | undefined;
  /** The row's record is open. */
  current: boolean;
  lead: ReactNode;
  after: ReactNode;
  /** Not read: a new value draws the row again (`useRowRefresh`). */
  refresh: string;
  t: TFunction<'common'>;
}

/**
 * One row and the line after it. Memoized: a tick or a live event draws only the
 * rows it changed. A caller whose columns or actions are new on each render still
 * draws every row then, as an unmemoized row would.
 */
const TableRow = memo(function TableRow<Row>({
  row,
  id,
  index,
  rowIndex,
  afterIndex,
  columns,
  nameColumnId,
  columnCount,
  onToggleRow,
  name,
  selected,
  reason,
  grouped,
  current,
  lead,
  after,
  renderRowActions,
  t,
  testId,
}: TableRowProps<Row>) {
  return (
    <>
      <tr
        aria-rowindex={rowIndex}
        data-row-index={index}
        data-focus-row={id}
        data-testid={`${testId}-row-${id}`}
        aria-current={current ? 'true' : undefined}
        data-ticked={selected ? '' : undefined}
        className={cn('group/row hover:bg-muted/40', !current && TICKED_ROW, current && [CURRENT_ROW.tint, CURRENT_ROW.ink], grouped && GROUP_EDGE_ROW)}
      >
        {onToggleRow && (
          <td className="w-10 px-3 py-2 text-sm align-middle print:hidden">
            <input
              type="checkbox"
              checked={selected}
              disabled={reason !== null}
              title={reason ?? undefined}
              // Controlled: the click handler owns the toggle so shiftKey is available.
              onChange={() => {}}
              onClick={(event) => onToggleRow(row, event.shiftKey)}
              aria-label={t('list.selection.selectRow', { name })}
              data-testid={`${testId}-select-${id}`}
              className={checkboxClass}
            />
          </td>
        )}
        {columns.map((col) => (
          <td
            key={col.id}
            data-name-cell={col.id === nameColumnId ? '' : undefined}
            className={cn('px-3 py-2 text-sm tabular-nums align-middle', col.align === 'right' && 'text-right')}
          >
            {lead !== null && col.id === nameColumnId ? (
              <div className="flex items-center gap-1.5">
                {/* Marked so the row's keyboard focus lands on the name, not the lead. */}
                <span data-row-lead="" className="inline-flex shrink-0 items-center">
                  {lead}
                </span>
                <div className="min-w-0">{col.cell(row)}</div>
              </div>
            ) : (
              col.cell(row)
            )}
          </td>
        ))}
        {renderRowActions && (
          <td className={cn('px-3 py-2 text-sm tabular-nums align-middle', STICKY_END, 'bg-card', !current && [TICKED_ROW_END, ROW_HOVER_END], current && [CURRENT_ROW.opaque, 'group-hover/row:from-primary/15 group-hover/row:to-primary/15'])}>
            {renderRowActions(row, index)}
          </td>
        )}
      </tr>
      {after !== null && (
        <tr
          aria-rowindex={afterIndex}
          data-testid={`${testId}-after-${id}`}
          className={cn('bg-muted/30', grouped && GROUP_EDGE_ROW)}
        >
          <td colSpan={columnCount} className="px-3 py-1.5 text-xs text-muted-foreground">
            {after}
          </td>
        </tr>
      )}
    </>
  );
}) as <Row>(props: TableRowProps<Row>) => JSX.Element;

export function ListTable<Row>({
  label,
  columns,
  rows,
  getRowId,
  sort,
  sortPendingKey,
  onSort,
  total,
  offset,
  selection,
  renderRowActions,
  cards,
  busy = false,
  selectPageDisabled = false,
  tbodyRef,
  onBodyKeyDown,
  onBodyFocus,
  variant,
  rowLayout,
  isCurrentRow,
  testId,
}: ListTableProps<Row>): JSX.Element {
  const { t } = useTranslation('common');
  const refresh = useRowRefresh();
  const pageBoxRef = useRef<HTMLInputElement>(null);
  const pageState = selection?.pageState;
  useEffect(() => {
    if (pageBoxRef.current) pageBoxRef.current.indeterminate = pageState === 'some';
  }, [pageState]);

  // The cell that names the row: the title column, else the first column.
  const nameColumnId = (columns.find((c) => c.card === 'title') ?? columns[0])?.id;
  const columnCount = columns.length + (selection ? 1 : 0) + (renderRowActions ? 1 : 0);
  // Every drawn body row takes the next index, a line after a row included.
  let drawnRows = 0;
  const fixedOrderOf = (col: ListColumn<Row>) => col.fixedOrder && (col.fixedOrder === 'asc' ? 'ascending' : 'descending');
  const hintOf = (col: ListColumn<Row>) =>
    col.hint ? <HelpTooltip text={col.hint} ariaLabel={t('list.columns.about', { column: col.label })} className="ml-1 align-middle" /> : undefined;

  const table = (
    <table
      aria-label={label}
      aria-rowcount={total === null ? -1 : total + 1}
      aria-busy={busy ? true : undefined}
      className="w-full"
      data-testid={testId}
    >
      <thead>
        {/* No row-wide case or tracking: a sort button does not take them (the
            browser resets both on a button), so a plain header would read
            differently from a sortable one beside it (#14388). */}
        <tr
          aria-rowindex={1}
          className="bg-muted/40 text-left text-xs font-medium text-muted-foreground"
        >
          {selection && (
            <th scope="col" className="w-10 px-3 py-3 print:hidden">
              <input
                ref={pageBoxRef}
                type="checkbox"
                checked={selection.pageState === 'all'}
                disabled={selectPageDisabled || selection.pageReason != null}
                title={selection.pageReason || undefined}
                onChange={() => selection.onTogglePage()}
                aria-label={selection.pageLabel ?? t('list.selection.selectPage')}
                data-testid={`${testId}-select-page`}
                className={checkboxClass}
              />
            </th>
          )}
          {columns.map((col) =>
            col.sortKey ? (
              <SortableTh
                key={col.id}
                label={col.label}
                sortKey={col.sortKey}
                activeSort={sort?.key}
                direction={sort?.dir ?? 'asc'}
                busy={sortPendingKey === col.sortKey}
                onSort={onSort}
                align={col.align}
                namespace="common"
                testId={`${testId}-sort-${col.id}`}
                after={hintOf(col)}
              />
            ) : col.sortDisabledReason ? (
              <th
                key={col.id}
                scope="col"
                aria-sort={fixedOrderOf(col)}
                title={col.sortDisabledReason}
                className={cn('px-3 py-3 font-medium', col.align === 'right' && 'text-right')}
                data-testid={`${testId}-sort-disabled-${col.id}`}
              >
                {col.label}
                <span className="sr-only">{col.sortDisabledReason}</span>
                {hintOf(col)}
              </th>
            ) : (
              <th
                key={col.id}
                scope="col"
                aria-sort={fixedOrderOf(col)}
                className={cn('px-3 py-3 font-medium', col.align === 'right' && 'text-right')}
              >
                {col.label}
                {hintOf(col)}
              </th>
            ),
          )}
          {renderRowActions && (
            <th scope="col" className={cn('px-3 py-3', STICKY_END, STICKY_HEAD_SHADE)}>
              <span className="sr-only">{t('list.row.actionsHeader')}</span>
            </th>
          )}
        </tr>
      </thead>
      <tbody
        ref={tbodyRef}
        onKeyDown={onBodyKeyDown}
        onFocus={onBodyFocus}
        className={cn('divide-y', busy && 'opacity-60')}
      >
        {rows.map((row, i) => {
          const id = getRowId(row);
          const layout = rowLayout?.(row);
          const after = layout?.after ?? null;
          const rowIndex = offset + drawnRows++ + 2;
          return (
            <TableRow
              key={id}
              row={row}
              id={id}
              index={i}
              rowIndex={rowIndex}
              afterIndex={after !== null ? offset + drawnRows++ + 2 : 0}
              columns={columns}
              nameColumnId={nameColumnId}
              columnCount={columnCount}
              onToggleRow={selection?.onToggleRow}
              name={selection?.rowLabel(row)}
              selected={selection?.isSelected(id) ?? false}
              reason={selection?.selectableReason(row) ?? null}
              grouped={layout?.grouped}
              current={isCurrentRow?.(row) ?? false}
              lead={layout?.lead ?? null}
              after={after}
              renderRowActions={renderRowActions}
              refresh={refresh}
              t={t}
              testId={testId}
            />
          );
        })}
      </tbody>
    </table>
  );

  return <ResponsiveTable table={table} cards={cards} variant={variant} />;
}
