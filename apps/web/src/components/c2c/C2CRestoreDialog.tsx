import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Cloud,
  Loader2,
  RefreshCw,
  Search,
  Server,
  Undo2,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Dialog } from '../shared/Dialog';
import { fetchWithAuth } from '../../stores/auth';
import FeatureGate from '../shared/FeatureGate';
import { formatNumber } from '@/lib/i18n/format';
import { ListPager } from '../shared/list/ListPager';
import { useListSelection } from '../shared/list/useListSelection';
import ReadFailed from '../shared/ReadFailed';
import { MissingValue } from '../shared/states';
import { DateCell, formatBytes, useProviderLabel } from './c2cCells';
import type { C2CConnection, C2CItem } from './c2cTypes';
import { KeptListRegion } from './KeptListRegion';
import { useC2cItems } from './useC2cItems';
import { useKeptList } from './useKeptList';

type C2CRestoreDialogProps = {
  /** The organization the page showed when it opened this dialog. */
  orgId: string;
  onClose: () => void;
  onComplete: () => void;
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
  onComplete,
}: C2CRestoreDialogProps) {
  const { t } = useTranslation('common');
  const providerLabel = useProviderLabel();
  const items = useC2cItems((query, signal) =>
    fetchWithAuth(`/c2c/items?${query}`, { orgIdOverride: orgId, signal }));
  const connections = useKeptList<C2CConnection>('connections', (signal) =>
    fetchWithAuth('/c2c/connections', { orgIdOverride: orgId, signal }));
  // One key: a selection outlives other filters and pages, until Reset.
  const selection = useListSelection<C2CItem, never>({ getRowId: (item) => item.id, resetKey: orgId });
  const { selectedCount, clear: clearSelection } = selection;
  const [targetMode, setTargetMode] = useState<'original' | 'alternate'>('original');
  const [targetConnectionId, setTargetConnectionId] = useState('');
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  const selectedItems = Array.from(selection.tickedRows().values(), (ticked) => ticked.row);

  const availableTargets = useMemo(
    () => (connections.rows ?? []).filter((connection) => connection.status === 'active'),
    [connections.rows]
  );
  const restoreAvailable = false;

  const canSubmit =
    restoreAvailable &&
    selectedCount > 0 &&
    (targetMode === 'original' || (targetMode === 'alternate' && !!targetConnectionId));

  const handleRestore = async () => {
    if (!canSubmit) return;
    try {
      setSubmitting(true);
      setError(undefined);
      const response = await fetchWithAuth('/c2c/restore', {
        method: 'POST',
        orgIdOverride: orgId,
        body: JSON.stringify({
          itemIds: selectedItems.map((item) => item.id),
          targetConnectionId: targetMode === 'alternate' ? targetConnectionId : undefined,
        }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.error ?? t('longTail.c2c.C2CRestoreDialog.errors.startRestore'));
      }
      onComplete();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('longTail.c2c.C2CRestoreDialog.errors.startRestore'));
    } finally {
      setSubmitting(false);
    }
  };

  const itemTypeLabel = (type: string) => {
    const key = `longTail.c2c.C2CRestoreDialog.itemTypes.${type}`;
    const label = t(/* i18n-dynamic */ key);
    return label === key ? type : label;
  };

  const rows = items.list.rows;

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('longTail.c2c.C2CRestoreDialog.title')}
      maxWidth="5xl"
      className="overflow-hidden"
    >
      <div className="flex items-center justify-between border-b px-6 py-4">
        <div>
          <h2 className="text-lg font-semibold text-foreground">{t('longTail.c2c.C2CRestoreDialog.title')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('longTail.c2c.C2CRestoreDialog.description')}
          </p>
        </div>
        <button type="button" onClick={onClose} className="rounded-md p-1 hover:bg-muted">
          <X className="h-4 w-4 text-muted-foreground" />
        </button>
      </div>

      <div className="space-y-5 p-6">
        {error && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        <section className="space-y-3 rounded-lg border bg-muted/20 p-4">
          <div className="flex items-center gap-2 text-sm font-medium text-primary">
            <Search className="h-4 w-4" />
            {t('longTail.c2c.C2CRestoreDialog.searchItems')}
          </div>
          <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_180px_220px_auto_auto]">
            <label className="relative block">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={items.search}
                onChange={(event) => items.setSearch(event.target.value)}
                placeholder={t('longTail.c2c.C2CRestoreDialog.searchPlaceholder')}
                className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm"
              />
            </label>
            <select
              value={items.itemType}
              aria-label={t('common:labels.type')}
              onChange={(event) => items.setItemType(event.target.value)}
              className="h-10 rounded-md border bg-background px-3 text-sm"
            >
              <option value="">{t('longTail.c2c.C2CRestoreDialog.allTypes')}</option>
              <option value="email">{t('longTail.c2c.C2CRestoreDialog.itemTypes.email')}</option>
              <option value="file">{t('longTail.c2c.C2CRestoreDialog.itemTypes.file')}</option>
              <option value="calendar_event">{t('longTail.c2c.C2CRestoreDialog.itemTypes.calendar_event')}</option>
              <option value="contact">{t('longTail.c2c.C2CRestoreDialog.itemTypes.contact')}</option>
              <option value="chat_message">{t('longTail.c2c.C2CRestoreDialog.itemTypes.chat_message')}</option>
            </select>
            <input
              type="text"
              value={items.userEmail}
              onChange={(event) => items.setUserEmail(event.target.value)}
              aria-describedby="c2c-restore-user-hint"
              placeholder={t('longTail.c2c.C2CDashboard.filterByUserEmail')}
              className="h-10 rounded-md border bg-background px-3 text-sm"
            />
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
          <p id="c2c-restore-user-hint" className="text-xs text-muted-foreground">
            {t('longTail.c2c.C2CDashboard.userFilterHint')}
          </p>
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
            {selectedCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2.5 py-1 text-xs font-medium text-success">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {t('longTail.c2c.C2CRestoreDialog.restoreSetReady')}
              </span>
            )}
          </div>
          <KeptListRegion
            list={items.list}
            label={t('longTail.c2c.C2CRestoreDialog.selectItems')}
            errorTitle={t('longTail.c2c.C2CRestoreDialog.errors.loadBackupItems')}
            emptyText={t('longTail.c2c.C2CRestoreDialog.emptySearch')}
            columns={7}
            testId="c2c-restore-items"
          >
            {(shown, emptyText) => (
              <div>
              <div className="max-h-[320px] overflow-auto rounded-lg border">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-background">
                    <tr className="border-b bg-muted/50">
                      <th className="w-12 px-4 py-3 text-left font-medium" />
                      <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CRestoreDialog.table.item')}</th>
                      <th className="px-4 py-3 text-left font-medium">{t('common:labels.type')}</th>
                      <th className="px-4 py-3 text-left font-medium">{t('common:labels.user')}</th>
                      <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CRestoreDialog.table.path')}</th>
                      <th className="px-4 py-3 text-right font-medium">{t('longTail.c2c.C2CRestoreDialog.table.size')}</th>
                      <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CRestoreDialog.table.date')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-4 py-10 text-center text-muted-foreground">
                          {emptyText}
                        </td>
                      </tr>
                    ) : (
                      shown.map((item) => (
                        <tr
                          key={item.id}
                          className={cn(
                            'border-b last:border-0 hover:bg-muted/30',
                            selection.isSelected(item.id) && 'bg-primary/5'
                          )}
                        >
                          <td className="px-4 py-3">
                            <input
                              type="checkbox"
                              checked={selection.isSelected(item.id)}
                              aria-label={item.subjectOrName ?? t('longTail.c2c.C2CRestoreDialog.untitledItem')}
                              onChange={() => selection.toggleRow(item)}
                              className="h-4 w-4 rounded"
                            />
                          </td>
                          <td className="max-w-[280px] px-4 py-3 font-medium text-foreground">
                            <div className="truncate">{item.subjectOrName ?? t('longTail.c2c.C2CRestoreDialog.untitledItem')}</div>
                          </td>
                          <td className="px-4 py-3">
                            <span className="rounded bg-muted px-2 py-0.5 text-xs font-medium text-primary">
                              {itemTypeLabel(item.itemType)}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-muted-foreground">{item.userEmail ?? <MissingValue reason="notReported" />}</td>
                          <td className="max-w-[220px] px-4 py-3 text-muted-foreground">
                            <div className="truncate">{item.parentPath ?? <MissingValue reason="notReported" />}</div>
                          </td>
                          <td className="px-4 py-3 text-right text-muted-foreground">{formatBytes(item.sizeBytes)}</td>
                          <td className="px-4 py-3 text-muted-foreground"><DateCell value={item.itemDate} /></td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
                <ListPager
                  page={items.page}
                  pageSize={items.pageSize}
                  total={items.list.total}
                  pageRowCount={shown.length}
                  onPageChange={items.setPage}
                  onPageSizeChange={items.setPageSize}
                  testId="c2c-restore-items-pager"
                />
              </div>
            )}
          </KeptListRegion>
        </section>

        <section className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
          <div className="space-y-3 rounded-lg border p-4">
            <div className="flex items-center gap-2 text-sm font-medium text-primary">
              <Server className="h-4 w-4" />
              {t('longTail.c2c.C2CRestoreDialog.restoreTarget')}
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <button
                type="button"
                onClick={() => setTargetMode('original')}
                className={cn(
                  'rounded-lg border p-4 text-left transition-colors',
                  targetMode === 'original' ? 'border-primary bg-primary/5' : 'hover:bg-muted/40'
                )}
              >
                <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <Undo2 className="h-4 w-4 text-primary" />
                  {t('longTail.c2c.C2CRestoreDialog.restoreOriginalTenant')}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('longTail.c2c.C2CRestoreDialog.restoreOriginalDescription')}
                </p>
              </button>
              <button
                type="button"
                onClick={() => setTargetMode('alternate')}
                className={cn(
                  'rounded-lg border p-4 text-left transition-colors',
                  targetMode === 'alternate' ? 'border-primary bg-primary/5' : 'hover:bg-muted/40'
                )}
              >
                <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <Cloud className="h-4 w-4 text-primary" />
                  {t('longTail.c2c.C2CRestoreDialog.restoreAnotherConnection')}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('longTail.c2c.C2CRestoreDialog.restoreAnotherDescription')}
                </p>
              </button>
            </div>
            {targetMode === 'alternate' && (
              <div>
                <label htmlFor="restore-target" className="mb-1 block text-xs font-medium text-muted-foreground">
                  {t('longTail.c2c.C2CRestoreDialog.targetConnection')}
                </label>
                <select
                  id="restore-target"
                  value={targetConnectionId}
                  onChange={(event) => setTargetConnectionId(event.target.value)}
                  disabled={connections.rows === null}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                >
                  <option value="">{t('longTail.c2c.C2CRestoreDialog.selectConnection')}</option>
                  {availableTargets.map((connection) => (
                    <option key={connection.id} value={connection.id}>
                      {connection.displayName} · {providerLabel(connection.provider)}
                    </option>
                  ))}
                </select>
                {connections.error && (
                  <ReadFailed
                    message={t('longTail.c2c.C2CRestoreDialog.errors.loadRestoreTargets')}
                    onRetry={connections.reload}
                    retrying={connections.loading}
                    testId="c2c-restore-targets-error"
                  />
                )}
              </div>
            )}
          </div>

          <div className="space-y-3 rounded-lg border bg-muted/20 p-4">
            <div className="flex items-center gap-2 text-sm font-medium text-primary">
              <CheckCircle2 className="h-4 w-4" />
              {t('common:actions.confirm')}
            </div>
            <div className="rounded-md border bg-background px-3 py-2">
              <p className="text-xs text-muted-foreground">{t('longTail.c2c.C2CRestoreDialog.selectedItems')}</p>
              <p className="mt-1 text-lg font-semibold text-foreground">{selectedCount}</p>
            </div>
            <div className="rounded-md border bg-background px-3 py-2">
              <p className="text-xs text-muted-foreground">{t('longTail.c2c.C2CRestoreDialog.restoreTarget')}</p>
              <p className="mt-1 text-sm font-medium text-foreground">
                {targetMode === 'original'
                  ? t('longTail.c2c.C2CRestoreDialog.originalConnection')
                  : availableTargets.find((connection) => connection.id === targetConnectionId)?.displayName ?? t('longTail.c2c.C2CRestoreDialog.selectTarget')}
              </p>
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
          </div>
        </section>
      </div>

      <div className="flex items-center justify-between border-t px-6 py-4">
        <p className="text-xs text-muted-foreground">
          {t('longTail.c2c.C2CRestoreDialog.restoreDisabled')}
        </p>
        <div className="flex gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={handleRestore}
            disabled={!canSubmit || submitting}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />}
            {t('longTail.c2c.C2CRestoreDialog.restoreComingSoon')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
