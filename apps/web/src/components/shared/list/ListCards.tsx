import { memo, useMemo, type JSX, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { CardActions, CardField, DataCard } from '../ResponsiveTable';
import { ListSortSelect } from './ListSortSelect';
import { SelectPageBox } from './SelectBoxes';
import { CURRENT_ROW, type ListRowSelection, type ListSort } from './parts';
import type { ListColumn, RowLayout } from './types';
import { useRowRefresh } from './useRowRefresh';

export interface ListCardsProps<Row> {
  /** Shown columns, in the user's order. */
  columns: readonly ListColumn<Row>[];
  rows: readonly Row[];
  getRowId(row: Row): string;
  sort: ListSort | null;
  /** Another order is being read; the cards, and `sort`, are still of the one before. */
  sortPending?: boolean;
  onSortChange(sort: ListSort | null): void;
  selection?: ListRowSelection<Row>;
  /** A row's actions; null when the row has none to show (the card then draws no action bar). */
  renderRowActions?(row: Row, rowIndex: number): ReactNode;
  /** A row's lead, group edge and line after it (#14460), as in the table. */
  rowLayout?(row: Row): RowLayout | undefined;
  /** The row whose record is open, as in the table. */
  isCurrentRow?(row: Row): boolean;
  /** The page is being read: the box for the whole page waits. */
  busy?: boolean;
  testId: string;
}

/** The group's left edge on a card. */
const GROUP_EDGE_CARD = 'border-l-2 border-l-primary/40';

/** `TICKED_CARD_CLASS` by an attribute of the card's place: another `class` makes the browser style the page anew. */
const TICKED_CARD = 'group-data-ticked/card:ring-2 group-data-ticked/card:ring-primary/40';

/** A card has room below: the name of the customer wraps there and is read whole, in every list. */
const WHOLE_NAME = '[&_.truncate]:line-clamp-none [&_.truncate]:whitespace-normal [&_.truncate]:[word-break:normal] [&_.truncate]:[overflow-wrap:anywhere] [&_.rounded-full:has(.truncate)]:rounded-lg';
const wholeName = (column: { id: string }) => (column.id === 'organization' || column.id === 'org' || column.id === 'owner' ? WHOLE_NAME : undefined);

/** Splits columns by card role; with no `title` column, the first column is the title. */
function placeColumns<Row>(columns: readonly ListColumn<Row>[]) {
  const explicitTitle = columns.find((c) => c.card === 'title');
  const title = explicitTitle ?? columns.find((c) => c.card !== 'hidden') ?? null;
  const subtitle = columns.find((c) => c.card === 'subtitle' && c !== title) ?? null;
  const fields = columns.filter(
    (c) => c !== title && c !== subtitle && c.card !== 'hidden' && c.card !== 'subtitle' && c.card !== 'title',
  );
  return { title, subtitle, fields };
}

interface RowCardProps<Row> extends Pick<ListCardsProps<Row>, 'renderRowActions' | 'testId'> {
  row: Row;
  id: string;
  index: number;
  placed: ReturnType<typeof placeColumns<Row>>;
  /** Absent: the list takes no selection. */
  onToggleRow: ListRowSelection<Row>['onToggleRow'] | undefined;
  /** The row's name, for its checkbox. */
  name: string | undefined;
  ticked: boolean;
  reason: string | null;
  grouped: boolean | undefined;
  /** The row's record is open. */
  current: boolean;
  lead: ReactNode;
  after: ReactNode;
  /** Not read: a new value draws the card again (`useRowRefresh`). */
  refresh: string;
  t: TFunction<'common'>;
}

/** One card and the line after it, memoized as the table's rows are. */
const RowCard = memo(function RowCard<Row>({
  row,
  id,
  index,
  placed: { title, subtitle, fields },
  onToggleRow,
  name,
  ticked,
  reason,
  grouped,
  current,
  lead,
  after,
  renderRowActions,
  t,
  testId,
}: RowCardProps<Row>) {
  // null when the row has no action to show: then no action bar (and no orphan divider).
  const rowActions = renderRowActions ? renderRowActions(row, index) : null;
  return (
    <>
      <li data-testid={`${testId}-card-${id}`} data-focus-row={id} data-ticked={ticked ? '' : undefined} className="group/card" aria-current={current ? 'true' : undefined}>
        <DataCard className={cn(TICKED_CARD, grouped && GROUP_EDGE_CARD, current && [CURRENT_ROW.opaque, CURRENT_ROW.ink])}>
          <div className="flex items-start gap-3">
            {onToggleRow && (
              // A finger needs 40 px: the area goes 10 px past the box on each side, over the padding of the card.
              <label className="relative mt-0.5 print:hidden h-5 w-5 shrink-0 before:absolute before:-inset-2.5 before:content-['']">
                <input
                  type="checkbox"
                  className="block h-5 w-5"
                  data-testid={`${testId}-card-select-${id}`}
                  aria-label={t('list.selection.selectRow', { name })}
                  checked={ticked}
                  disabled={reason !== null}
                  title={reason ?? undefined}
                  onChange={() => {}}
                  onClick={(e) => onToggleRow(row, e.shiftKey)}
                />
              </label>
            )}
            <div className="min-w-0 flex-1">
              {title &&
                (lead !== null ? (
                  <div className="flex items-center gap-1.5 font-medium">
                    <span data-row-lead="" className="inline-flex shrink-0 items-center">
                      {lead}
                    </span>
                    <div className="min-w-0">{title.cell(row)}</div>
                  </div>
                ) : (
                  <div className="font-medium">{title.cell(row)}</div>
                ))}
              {subtitle && <div className={cn('text-xs text-muted-foreground', wholeName(subtitle))}>{subtitle.cell(row)}</div>}
            </div>
          </div>
          {fields.length > 0 && (
            <div className="mt-2 space-y-1">
              {fields.map((c) => (
                <CardField key={c.id} label={c.label} className={wholeName(c)}>
                  {c.cell(row)}
                </CardField>
              ))}
            </div>
          )}
          {rowActions != null && (
            <CardActions className="flex flex-wrap justify-end gap-2">
              <div data-testid={`${testId}-card-actions-${id}`} className="contents">
                {rowActions}
              </div>
            </CardActions>
          )}
        </DataCard>
      </li>
      {after !== null && (
        <li
          data-testid={`${testId}-after-${id}`}
          className={cn('rounded-md bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground', grouped && GROUP_EDGE_CARD)}
        >
          {after}
        </li>
      )}
    </>
  );
}) as <Row>(props: RowCardProps<Row>) => JSX.Element;

/** Phone layout of the shared list: one card per row, under a sort select and the box that ticks the page. */
export function ListCards<Row>({
  columns,
  rows,
  getRowId,
  sort,
  sortPending,
  onSortChange,
  selection,
  renderRowActions,
  rowLayout,
  isCurrentRow,
  busy = false,
  testId,
}: ListCardsProps<Row>) {
  const { t } = useTranslation('common');
  const refresh = useRowRefresh();
  const placed = useMemo(() => placeColumns(columns), [columns]);
  const sortable = columns.filter((c) => c.sortKey);

  return (
    <div data-testid={testId}>
      {sortable.length > 0 && (
        <ListSortSelect
          options={sortable.map((c) => ({ key: c.sortKey!, label: c.label }))}
          sort={sort}
          busy={sortPending}
          onSortChange={onSortChange}
          testId={`${testId}-sort`}
        />
      )}
      {selection && rows.length > 0 && (
        // In line with the boxes of the cards.
        <SelectPageBox selection={selection} disabled={busy} testId={`${testId}-select-page`} className="mb-1 flex min-h-11 gap-3 px-4" />
      )}
      <ul role="list" className="space-y-2">
        {rows.map((row, index) => {
          const id = getRowId(row);
          const layout = rowLayout?.(row);
          return (
            <RowCard
              key={id}
              row={row}
              id={id}
              index={index}
              placed={placed}
              onToggleRow={selection?.onToggleRow}
              name={selection?.rowLabel(row)}
              ticked={selection?.isSelected(id) ?? false}
              reason={selection?.selectableReason(row) ?? null}
              grouped={layout?.grouped}
              current={isCurrentRow?.(row) ?? false}
              lead={layout?.lead ?? null}
              after={layout?.after ?? null}
              renderRowActions={renderRowActions}
              refresh={refresh}
              t={t}
              testId={testId}
            />
          );
        })}
      </ul>
    </div>
  );
}
