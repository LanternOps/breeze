import { Fragment, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { CardActions, CardField, DataCard } from '../ResponsiveTable';
import type { ListRowSelection, ListSort } from './parts';
import type { ListColumn, RowLayout } from './types';

export interface ListCardsProps<Row> {
  /** Shown columns, in the user's order. */
  columns: readonly ListColumn<Row>[];
  rows: readonly Row[];
  getRowId(row: Row): string;
  sort: ListSort | null;
  onSortChange(sort: ListSort | null): void;
  selection?: ListRowSelection<Row>;
  /** A row's actions; null when the row has none to show (the card then draws no action bar). */
  renderRowActions?(row: Row, rowIndex: number): ReactNode;
  /** A row's lead, group edge and line after it (#14460), as in the table. */
  rowLayout?(row: Row): RowLayout | undefined;
  testId: string;
}

/** The group's left edge on a card. */
const GROUP_EDGE_CARD = 'border-l-2 border-l-primary/40';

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

function parseSort(value: string): ListSort | null {
  const i = value.lastIndexOf(':');
  if (i < 0) return null;
  const dir = value.slice(i + 1);
  if (dir !== 'asc' && dir !== 'desc') return null;
  return { key: value.slice(0, i), dir };
}

/** Phone layout of the shared list: one card per row, plus a sort select. */
export function ListCards<Row>({
  columns,
  rows,
  getRowId,
  sort,
  onSortChange,
  selection,
  renderRowActions,
  rowLayout,
  testId,
}: ListCardsProps<Row>) {
  const { t } = useTranslation('common');
  const { title, subtitle, fields } = placeColumns(columns);
  const sortable = columns.filter((c) => c.sortKey);
  const sortValue = sort ? `${sort.key}:${sort.dir}` : '';
  const sortKnown = sortable.some((c) => c.sortKey === sort?.key);

  return (
    <div data-testid={testId}>
      {sortable.length > 0 && (
        <div className="mb-3 flex items-center gap-2">
          <label htmlFor={`${testId}-sort`} className="text-sm text-muted-foreground">
            {t('list.sort.label')}
          </label>
          <select
            id={`${testId}-sort`}
            data-testid={`${testId}-sort`}
            value={sortKnown ? sortValue : ''}
            onChange={(e) => onSortChange(parseSort(e.target.value))}
            className="h-9 min-w-0 flex-1 rounded-md border bg-background px-2 text-sm"
          >
            <option value="">{t('list.sort.none')}</option>
            {sortable.flatMap((c) =>
              (['asc', 'desc'] as const).map((dir) => (
                <option key={`${c.sortKey}:${dir}`} value={`${c.sortKey}:${dir}`}>
                  {dir === 'asc' ? t('list.sort.optionAsc', { column: c.label }) : t('list.sort.optionDesc', { column: c.label })}
                </option>
              )),
            )}
          </select>
        </div>
      )}
      <ul role="list" className="space-y-2">
        {rows.map((row, index) => {
          const id = getRowId(row);
          const ticked = selection?.isSelected(id) ?? false;
          const reason = selection?.selectableReason(row) ?? null;
          // null when the row has no action to show: then no action bar (and no orphan divider).
          const rowActions = renderRowActions ? renderRowActions(row, index) : null;
          const layout = rowLayout?.(row);
          const lead = layout?.lead ?? null;
          const after = layout?.after ?? null;
          return (
            <Fragment key={id}>
            <li data-testid={`${testId}-card-${id}`} data-focus-row={id}>
              <DataCard className={cn(ticked && 'ring-2 ring-primary/40', layout?.grouped && GROUP_EDGE_CARD)}>
                <div className="flex items-start gap-3">
                  {selection && (
                    <input
                      type="checkbox"
                      className="mt-0.5 h-5 w-5 shrink-0"
                      data-testid={`${testId}-card-select-${id}`}
                      aria-label={t('list.selection.selectRow', { name: selection.rowLabel(row) })}
                      checked={ticked}
                      disabled={reason !== null}
                      title={reason ?? undefined}
                      onChange={() => {}}
                      onClick={(e) => selection.onToggleRow(row, e.shiftKey)}
                    />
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
                    {subtitle && <div className="text-xs text-muted-foreground">{subtitle.cell(row)}</div>}
                  </div>
                </div>
                {fields.length > 0 && (
                  <div className="mt-2 space-y-1">
                    {fields.map((c) => (
                      <CardField key={c.id} label={c.label}>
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
                className={cn('rounded-md bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground', layout?.grouped && GROUP_EDGE_CARD)}
              >
                {after}
              </li>
            )}
            </Fragment>
          );
        })}
      </ul>
    </div>
  );
}
