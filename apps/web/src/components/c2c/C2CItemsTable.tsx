import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { formatBytes } from '@/lib/utils';
import { ColumnChooser } from '../shared/list/ColumnChooser';
import { ListCards } from '../shared/list/ListCards';
import { ListPager } from '../shared/list/ListPager';
import { ListTable, resolveColumns } from '../shared/list/ListTable';
import type { ListRowSelection } from '../shared/list/parts';
import type { ListColumn } from '../shared/list/types';
import { useListPreferences } from '../shared/list/useListPreferences';
import { EmptyState } from '../shared/EmptyState';
import { MissingValue, NoMatchState } from '../shared/states';
import { DateCell } from './c2cCells';
import { useItemTypeLabel } from './c2cItemTypes';
import type { C2CItem } from './c2cTypes';
import { KeptListRegion } from './KeptListRegion';
import type { C2cItems } from './useC2cItems';

interface C2CItemsTableProps {
  items: C2cItems;
  /** Key of the person's saved columns. */
  listId: string;
  label: string;
  errorTitle: string;
  /** Test id prefix, also of the states and the pager. */
  testId: string;
  selection?: ListRowSelection<C2CItem>;
}

const COLUMNS = ['type', 'name', 'user', 'path', 'size', 'date'];
const NO_CONTEXT = { scope: 'org', orgId: null, permissions: new Set<string>() } as const;
// The server has one order, the newest first, and takes no other.
const noSort = () => {};

/**
 * One page of backed-up items, as the server counts them. The rows stay while
 * the next page is read and after a read that failed, which `ObjectList` does
 * not do for a server's pages; so its parts are used here, not the list.
 */
export function C2CItemsTable({ items, listId, label, errorTitle, testId, selection }: C2CItemsTableProps): JSX.Element {
  const { t } = useTranslation('common');
  const typeLabel = useItemTypeLabel();
  const { list } = items;
  const missing = <MissingValue reason="notReported" />;
  const columns: ListColumn<C2CItem>[] = [
    {
      id: 'type', label: t('common:labels.type'), card: 'subtitle',
      cell: (item) => <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium">{typeLabel(item.itemType)}</span>,
    },
    {
      id: 'name', label: t('longTail.c2c.C2CDashboard.table.nameOrSubject'), card: 'title', locked: true,
      cell: (item) => <div className="max-w-[280px] truncate" title={item.subjectOrName ?? undefined}>{item.subjectOrName ?? missing}</div>,
    },
    { id: 'user', label: t('common:labels.user'), cell: (item) => item.userEmail ?? missing },
    {
      id: 'path', label: t('longTail.c2c.C2CDashboard.table.path'),
      cell: (item) => <div className="max-w-[220px] truncate" title={item.parentPath ?? undefined}>{item.parentPath ?? missing}</div>,
    },
    { id: 'size', label: t('longTail.c2c.C2CDashboard.table.size'), align: 'right', cell: (item) => formatBytes(item.sizeBytes) },
    { id: 'date', label: t('longTail.c2c.C2CDashboard.table.date'), cell: (item) => <DateCell value={item.itemDate} /> },
  ];
  const prefs = useListPreferences({ listId, columnIds: COLUMNS, defaultColumns: COLUMNS, lockedColumns: ['name'] });
  const visible = new Set(prefs.visibleColumnIds);
  const { shown, chooserItems } = resolveColumns(columns, prefs.preferences.columns.map((column) => column.id), visible, NO_CONTEXT);

  return (
    <KeptListRegion
      list={list}
      label={label}
      errorTitle={errorTitle}
      emptyText={t('longTail.c2c.C2CDashboard.empty.items')}
      columns={COLUMNS.length}
      testId={testId}
    >
      {(rows, emptyText) => (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {items.older && (
              <p className="text-xs text-muted-foreground" data-testid={`${testId}-older`}>{t('longTail.c2c.C2CDashboard.olderRows')}</p>
            )}
            <div className="ml-auto">
              <ColumnChooser
                items={chooserItems}
                visibleIds={visible}
                onToggle={prefs.toggleColumn}
                onMove={prefs.moveColumn}
                onReset={prefs.resetColumns}
                testId={`${testId}-columns`}
              />
            </div>
          </div>
          {rows.length > 0 ? (
            <ListTable
              label={label}
              columns={shown}
              rows={rows}
              getRowId={(item) => item.id}
              sort={null}
              onSort={noSort}
              total={list.total}
              offset={(items.page - 1) * items.pageSize}
              selection={selection}
              cards={(
                <ListCards
                  columns={shown}
                  rows={rows}
                  getRowId={(item) => item.id}
                  sort={null}
                  onSortChange={noSort}
                  selection={selection}
                  testId={`${testId}-cards`}
                />
              )}
              testId={`${testId}-table`}
            />
          ) : items.filtered && !list.loading ? (
            <NoMatchState object={t('longTail.c2c.C2CDashboard.objects.items')} onClearFilters={items.reset} testId={`${testId}-no-match`} />
          ) : (
            <EmptyState title={emptyText} testId={`${testId}-empty`} />
          )}
          <ListPager
            page={items.page}
            pageSize={items.pageSize}
            total={list.total}
            pageRowCount={rows.length}
            busy={list.loading}
            onPageChange={items.setPage}
            onPageSizeChange={items.setPageSize}
            testId={`${testId}-pager`}
          />
        </div>
      )}
    </KeptListRegion>
  );
}
