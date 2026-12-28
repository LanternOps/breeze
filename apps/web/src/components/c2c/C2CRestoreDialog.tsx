import {
  Loader2,
  RefreshCw,
  Search,
  Undo2,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../shared/Dialog';
import { fetchWithAuth } from '../../stores/auth';
import FeatureGate from '../shared/FeatureGate';
import { formatNumber } from '@/lib/i18n/format';
import { useListSelection } from '../shared/list/useListSelection';
import { C2CItemsFilters } from './C2CItemsFilters';
import { C2CItemsTable } from './C2CItemsTable';
import type { C2CItem } from './c2cTypes';
import { useC2cItems, useLocalItemsView } from './useC2cItems';

type C2CRestoreDialogProps = {
  /** The organization the page showed when it opened this dialog. */
  orgId: string;
  onClose: () => void;
};

// Cloud Backup is a hidden feature in the feature maturity registry. The
// dialog body (and its c2c requests) mounts only while the server previews it.
export default function C2CRestoreDialog(props: C2CRestoreDialogProps) {
  return (
    <FeatureGate feature="c2c_backup">
      <C2CRestoreDialogBody {...props} />
    </FeatureGate>
  );
}

function C2CRestoreDialogBody({
  orgId,
  onClose,
}: C2CRestoreDialogProps) {
  const { t } = useTranslation('common');
  const items = useC2cItems((query, signal) =>
    fetchWithAuth(`/c2c/items?${query}`, { orgIdOverride: orgId, signal }), useLocalItemsView());
  // One key: a selection outlives other filters and pages, until Reset.
  const selection = useListSelection<C2CItem, never>({ getRowId: (item) => item.id, resetKey: orgId });
  const { selectedCount, clear: clearSelection } = selection;
  const selectedItems = Array.from(selection.tickedRows().values(), (ticked) => ticked.row);

  const rows = items.list.rows;

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('longTail.c2c.C2CRestoreDialog.title')}
      maxWidth="5xl"
      alignTop
    >
      <div className="flex items-center justify-between border-b px-6 py-4">
        <div>
          <h2 className="text-lg font-semibold text-foreground">{t('longTail.c2c.C2CRestoreDialog.title')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('longTail.c2c.C2CRestoreDialog.description')}
          </p>
        </div>
        <button type="button" onClick={onClose} aria-label={t('common:actions.close')} className="rounded-md p-1 hover:bg-muted">
          <X className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        </button>
      </div>

      <div className="space-y-5 p-6">
        <section className="space-y-3 rounded-lg border bg-muted/20 p-4">
          <div className="flex items-center gap-2 text-sm font-medium text-primary">
            <Search className="h-4 w-4" />
            {t('longTail.c2c.C2CRestoreDialog.searchItems')}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <C2CItemsFilters items={items} searchScope={t('longTail.c2c.C2CRestoreDialog.searchPlaceholder')} testId="c2c-restore-filter" />
            <button
              type="button"
              onClick={items.list.reload}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted"
            >
              {items.list.loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              {t('common:actions.refresh')}
            </button>
            <button
              type="button"
              onClick={() => {
                items.reset();
                clearSelection();
              }}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted"
            >
              <Undo2 className="h-4 w-4" />
              {t('longTail.c2c.C2CRestoreDialog.reset')}
            </button>
          </div>
        </section>

        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-medium text-foreground">{t('longTail.c2c.C2CRestoreDialog.selectItems')}</h3>
              {rows && (
                <p className="text-xs text-muted-foreground" data-testid="c2c-restore-count">
                  {items.list.total === null
                    ? t('longTail.c2c.C2CRestoreDialog.shownTotalUnknown', { shown: formatNumber(rows.length), selected: formatNumber(selectedCount) })
                    : t('longTail.c2c.C2CRestoreDialog.shownOfTotal', {
                        shown: formatNumber(rows.length),
                        total: formatNumber(items.list.total),
                        selected: formatNumber(selectedCount),
                      })}
                </p>
              )}
            </div>
          </div>
          <C2CItemsTable
            items={items}
            listId="c2c-restore-items"
            label={t('longTail.c2c.C2CRestoreDialog.selectItems')}
            errorTitle={t('longTail.c2c.C2CRestoreDialog.errors.loadBackupItems')}
            testId="c2c-restore-items"
            selection={{
              isSelected: selection.isSelected,
              // Rows that are about to go are not ticked in place of the ones that were asked for.
              selectableReason: (item) => (items.replacing ? t('stateParts.loading') : selection.selectableReason(item)),
              onToggleRow: (item, shiftKey) => selection.toggleRow(item, { shiftKey, pageRows: rows ?? [] }),
              pageState: selection.pageState(rows ?? []),
              onTogglePage: () => {
                if (!items.replacing) selection.togglePage(rows ?? []);
              },
              rowLabel: (item) => item.subjectOrName ?? t('longTail.c2c.C2CRestoreDialog.untitledItem'),
            }}
          />
        </section>

        <section className="space-y-3 rounded-lg border bg-muted/20 p-4">
          <div className="flex items-center gap-2 text-sm font-medium text-primary">
            {t('longTail.c2c.C2CRestoreDialog.selectedItems')}
          </div>
          <div className="rounded-md border bg-background px-3 py-2">
            <p className="text-lg font-semibold text-foreground">{selectedCount}</p>
          </div>
          <div className="space-y-3" data-testid="c2c-restore-selection">
            {selectedItems.slice(0, 3).map((item) => (
              <div key={item.id} className="rounded-md bg-background px-3 py-2 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{item.subjectOrName ?? t('longTail.c2c.C2CRestoreDialog.untitledItem')}</span>
                {' · '}
                {item.userEmail ?? t('longTail.c2c.C2CRestoreDialog.noUser')}
              </div>
            ))}
          </div>
        </section>
      </div>

      <div className="flex justify-end border-t px-6 py-4">
        <button
          type="button"
          onClick={onClose}
          className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
        >
          {t('common:actions.close')}
        </button>
      </div>
    </Dialog>
  );
}
