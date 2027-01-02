import { useState, useCallback, useEffect, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import {
  Trash2,
  RotateCcw,
  RefreshCw,
  Folder,
  File,
  Loader2,
  AlertTriangle,
  X,
} from 'lucide-react';
import {
  listTrash,
  restoreFromTrash,
  purgeTrash,
  purgeLeftovers,
  PURGE_NAMES_MAX,
  summarizeBulkResults,
  bulkReasons,
  UnverifiedOperationError,
  type BulkOutcome,
  type TrashItem,
} from './fileOperations';
import { getPathBaseName } from './filePathUtils';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { formatNumber } from '@/lib/i18n/format';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import { STICKY_TABLE_HEAD } from '@/components/shared/stickyTableHead';

type TrashViewProps = {
  deviceId: string;
  /** A restore was asked for and this is how it ended. The files on the device may have changed. */
  onRestore: (outcome: RestoreOutcome) => void;
  /** A purge left something behind: where those the device named were deleted from, and what the page says about it. */
  onPurgeLeft: (left: { paths: string[]; error: string }) => void;
  /**
   * What purges left behind. The device can drop an item from its list and
   * still hold its data, so no read of the list takes this back. The owner
   * holds it, because this view goes when the trash is closed.
   */
  purgeNotes: PurgeNote[];
  onPurgeNotes: Dispatch<SetStateAction<PurgeNote[]>>;
};

/** What one purge left behind: the ids of those the device named, and what the page says about it. */
export type PurgeNote = { ids: string[]; text: string };

export type RestoreOutcome = {
  /** Where the items were deleted from. */
  paths: string[];
  result: BulkOutcome['result'];
  /** "name: reason" per item that was not restored, or why the whole restore was not done. */
  error?: string;
};

function formatSize(bytes?: number): string {
  if (bytes === undefined || bytes === null) return '-';
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${formatNumber(bytes / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${formatNumber(bytes / (1024 * 1024), { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
  if (bytes < 1024 * 1024 * 1024 * 1024)
    return `${formatNumber(bytes / (1024 * 1024 * 1024), { minimumFractionDigits: 2, maximumFractionDigits: 2 })} GB`;
  return `${formatNumber(bytes / (1024 * 1024 * 1024 * 1024), { minimumFractionDigits: 2, maximumFractionDigits: 2 })} TB`;
}

export default function TrashView({ deviceId, onRestore, onPurgeLeft, purgeNotes, onPurgeNotes }: TrashViewProps) {
  const { t } = useTranslation('remote');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [items, setItems] = useState<TrashItem[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The list itself could not be read: only then does reading it again repeat what failed.
  const [loadFailed, setLoadFailed] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [actionLoading, setActionLoading] = useState<
    'restore' | 'purge' | 'empty' | null
  >(null);
  const [confirmAction, setConfirmAction] = useState<'purge' | 'empty' | null>(null);

  /** Answers how many items the trash holds, or null when it could not be read. */
  const fetchTrash = useCallback(async (): Promise<number | null> => {
    setLoading(true);
    setError(null);
    setWarning(null);
    try {
      const data = await listTrash(deviceId, stableT('trashView.errors.load'));
      setItems(data.items);
      setTruncated(data.truncated);
      setLoadFailed(false);
      setSelected(new Set());
      return data.items.length;
    } catch (err) {
      const message =
        err instanceof Error ? err.message : stableT('trashView.errors.load');
      setError(message);
      setLoadFailed(true);
      setItems([]);
      setTruncated(false);
      return null;
    } finally {
      setLoading(false);
    }
  }, [deviceId, stableT]);

  useEffect(() => {
    fetchTrash();
  }, [fetchTrash]);

  const toggleItem = useCallback((trashId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(trashId)) {
        next.delete(trashId);
      } else {
        next.add(trashId);
      }
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    setSelected((prev) => {
      if (prev.size === items.length) {
        return new Set();
      }
      return new Set(items.map((item) => item.trashId));
    });
  }, [items]);

  // The device may have done it: read the trash again, and say so rather than "failed".
  const wasUnverified = useCallback(async (err: unknown): Promise<boolean> => {
    if (!(err instanceof UnverifiedOperationError)) return false;
    await fetchTrash();
    setWarning(err.message);
    return true;
  }, [fetchTrash]);

  const handleRestore = useCallback(async () => {
    const ids = Array.from(selected);
    if (ids.length === 0) return;
    // Taken now: the trash is read again before the outcome is told.
    const pathOf = new Map(items.map((item) => [item.trashId, item.originalPath]));
    const paths = ids.map((id) => pathOf.get(id) ?? id);

    setActionLoading('restore');
    setError(null);
    setWarning(null);
    try {
      const response = await restoreFromTrash(deviceId, ids, t('trashView.errors.unverified'), t('trashView.errors.restore'));
      const { result, failed, unverified } = summarizeBulkResults(response.results);
      const reasons = bulkReasons(
        response.results,
        // One result for each id, in the order asked for.
        ({ trashId }, index) => {
          const id = trashId || (ids[index] ?? '');
          const path = pathOf.get(id) || id;
          return getPathBaseName(path) || path;
        },
        t('trashView.errors.restore'),
      ).join('\n');
      await fetchTrash();
      onRestore({ paths, result, error: reasons || undefined });
      const told = [
        failed > 0 && t('trashView.restoreFailed', { count: failed }),
        unverified > 0 && t('trashView.restoreUnconfirmed', { count: unverified }),
        unverified > 0 && t('trashView.errors.unverified'),
      ].filter(Boolean).join(' ');
      if (result === 'failure') setError(`${told}\n${reasons}`);
      else if (result === 'unverified') setWarning(`${told}\n${reasons}`);
    } catch (err) {
      if (await wasUnverified(err)) {
        onRestore({ paths, result: 'unverified', error: (err as Error).message });
        return;
      }
      const message = err instanceof Error ? err.message : t('trashView.errors.restore');
      setError(message);
      onRestore({ paths, result: 'failure', error: message });
    } finally {
      setActionLoading(null);
    }
  }, [deviceId, selected, items, fetchTrash, wasUnverified, onRestore, t]);

  const handlePurgeSelected = useCallback(() => {
    const ids = Array.from(selected);
    if (ids.length === 0) return;
    setConfirmAction('purge');
  }, [selected]);

  const handleEmptyTrash = useCallback(() => {
    setConfirmAction('empty');
  }, []);

  const handleConfirmTrashAction = useCallback(async () => {
    if (!confirmAction) return;

    const action = confirmAction;
    setConfirmAction(null);
    setActionLoading(action);
    setError(null);
    setWarning(null);
    try {
      const asked = action === 'purge' ? Array.from(selected) : 'all';
      const answer = await purgeTrash(deviceId, asked, t('trashView.errors.unverified'), action === 'purge' ? t('trashView.errors.purge') : t('trashView.errors.empty'));
      const remaining = await fetchTrash();
      if (answer.warning) {
        setWarning(t('trashView.errors.unverified'));
        return;
      }
      const left = purgeLeftovers(answer, asked, items, remaining);
      if (left.count > 0) {
        const names = left.atLeast
          ? [t('trashView.purgeNamesAtMost', { count: PURGE_NAMES_MAX })]
          : left.unnamed > 0 ? [t('trashView.purgeUnnamed', { count: left.unnamed })] : [];
        const text = [
          left.atLeast ? t('trashView.purgeLeftAtLeast', { count: left.count }) : t('trashView.purgeLeft', { count: left.count }),
          ...left.named,
          ...names,
        ].join('\n');
        // Emptying the trash tries everything again, so only its own answer counts then.
        // Otherwise an earlier note goes only when all it names was tried again.
        onPurgeNotes((earlier) => [
          ...earlier.filter(({ ids }) => action !== 'empty' && !(ids.length > 0 && ids.every((id) => left.ids.includes(id)))),
          { ids: left.ids, text },
        ]);
        onPurgeLeft({ paths: left.paths, error: `${text}\n${t('trashView.purgeLeftHint')}` });
      } else if (action === 'empty') {
        onPurgeNotes([]);
      }
    } catch (err) {
      if (await wasUnverified(err)) return;
      const message =
        err instanceof Error ? err.message : action === 'purge' ? t('trashView.errors.purge') : t('trashView.errors.empty');
      setError(message);
    } finally {
      setActionLoading(null);
    }
  }, [confirmAction, deviceId, selected, items, fetchTrash, wasUnverified, onPurgeLeft, onPurgeNotes, t]);

  const allSelected = items.length > 0 && selected.size === items.length;
  const someSelected = selected.size > 0 && selected.size < items.length;

  // Unverified outcomes. Shown whatever the list looks like: after a change that
  // may still happen, the list often cannot be read either.
  const warningBanner = warning && (
    <div role="status" className="w-full whitespace-pre-line border-b border-warning/40 bg-warning/10 px-4 py-2 text-xs text-warning-ink">
      {warning}
    </div>
  );

  const purgeBanner = purgeNotes.length > 0 && (
    <div role="alert" className="flex items-start gap-2 border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-xs text-destructive-ink">
      <p className="max-h-40 min-w-0 flex-1 overflow-auto whitespace-pre-line">
        {[...purgeNotes.map(({ text }) => text), t('trashView.purgeLeftHint')].join('\n')}
      </p>
      <button
        type="button"
        onClick={() => onPurgeNotes([])}
        aria-label={t('common:actions.close')}
        className="shrink-0 rounded p-0.5 hover:bg-destructive/20"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
  // One place in every state, so that a read of the list does not take it away and announce it anew.
  const framed = (body: ReactNode) => (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {purgeBanner}
      {body}
      <ConfirmDialog
        open={confirmAction !== null}
        onClose={() => setConfirmAction(null)}
        onConfirm={handleConfirmTrashAction}
        title={confirmAction === 'empty' ? t('trashView.emptyTrash') : t('trashView.permanentlyDelete')}
        message={
          confirmAction === 'empty'
            ? t('trashView.emptyConfirm')
            : t('trashView.deleteConfirm', { count: selected.size })
        }
        confirmLabel={confirmAction === 'empty' ? t('trashView.emptyTrash') : t('trashView.deletePermanently')}
        variant="destructive"
        isLoading={actionLoading !== null}
      />
    </div>
  );

  // Loading state
  if (loading) {
    return framed(
      <div className="flex flex-col items-center justify-center py-16 text-muted-foreground">
        <Loader2 className="h-8 w-8 animate-spin" />
        <p className="mt-3 text-sm">{t('trashView.loading')}</p>
      </div>,
    );
  }

  // Error state
  if (error && items.length === 0) {
    return framed(
      <>
      {warningBanner}
      <div className="flex flex-col items-center justify-center py-16 text-muted-foreground">
        <AlertTriangle className="h-8 w-8 text-destructive" />
        <p role="alert" className="mt-3 whitespace-pre-line text-sm text-destructive-ink">{error}</p>
        <button
          type="button"
          onClick={fetchTrash}
          className="mt-3 text-xs text-primary hover:underline"
        >
          {loadFailed ? t('common:actions.retry') : t('common:actions.refresh')}
        </button>
      </div>
      </>,
    );
  }

  // Empty state
  if (items.length === 0 && !truncated) {
    return framed(
      <>
      {warningBanner}
      <div className="flex flex-col items-center justify-center py-16 text-muted-foreground">
        <Trash2 className="h-10 w-10 text-muted-foreground/50" />
        <p className="mt-3 text-sm">{t('trashView.empty')}</p>
        <button
          type="button"
          onClick={fetchTrash}
          className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t('common:actions.refresh')}
        </button>
        {/* The device can hold data its list no longer shows, and emptying takes that too. */}
        {purgeNotes.length > 0 && (
          <button
            type="button"
            onClick={handleEmptyTrash}
            disabled={actionLoading !== null}
            className="mt-3 flex h-8 items-center gap-1.5 rounded-md border border-destructive/30 px-3 text-sm font-medium text-destructive-ink hover:bg-destructive/10 disabled:opacity-50"
          >
            <Trash2 className="h-4 w-4" />
            {t('trashView.emptyTrash')}
          </button>
        )}
      </div>
      </>,
    );
  }

  return framed(
    <>
      {/* Action bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-4 py-2">
        <div className="flex items-center gap-2">
          <Trash2 className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm">
            {t('trashView.itemCount', { count: items.length })}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 [&>button]:shrink-0">
          {selected.size > 0 && (
            <>
              <button
                type="button"
                onClick={handleRestore}
                disabled={actionLoading !== null}
                className="flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {actionLoading === 'restore' ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RotateCcw className="h-4 w-4" />
                )}
                {t('trashView.restoreSelected', { count: selected.size })}
              </button>
              <button
                type="button"
                onClick={handlePurgeSelected}
                disabled={actionLoading !== null}
                className="flex h-8 items-center gap-1.5 rounded-md bg-destructive px-3 text-sm font-medium text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
              >
                {actionLoading === 'purge' ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4" />
                )}
                {t('trashView.deleteSelected', { count: selected.size })}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={handleEmptyTrash}
            disabled={actionLoading !== null}
            className="flex h-8 items-center gap-1.5 rounded-md border border-destructive/30 px-3 text-sm font-medium text-destructive-ink hover:bg-destructive/10 disabled:opacity-50"
          >
            {actionLoading === 'empty' ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Trash2 className="h-4 w-4" />
            )}
            {t('trashView.emptyTrash')}
          </button>

          <button
            type="button"
            onClick={fetchTrash}
            disabled={actionLoading !== null}
            className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted disabled:opacity-50"
            title={t('common:actions.refresh')}
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Error banner (inline, when items still visible) */}
      {error && (
        <div role="alert" className="max-h-40 overflow-auto whitespace-pre-line border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-xs text-destructive-ink">
          {error}
        </div>
      )}
      {warningBanner}

      {truncated && (
        <p className="border-b bg-warning/10 px-4 py-2 text-sm text-warning-ink" data-testid="trash-truncated">
          {t('trashView.truncated', { count: items.length })}
        </p>
      )}

      {/* Trash table */}
      <div className="flex-1 overflow-auto">
        <table className="min-w-full divide-y">
          <thead className={STICKY_TABLE_HEAD}>
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="w-10 px-4 py-3">
                <input
                  type="checkbox"
                  aria-label={t('fileManager.selectAll')}
                  checked={allSelected}
                  ref={(el) => {
                    if (el) el.indeterminate = someSelected;
                  }}
                  onChange={toggleAll}
                  className="h-4 w-4 rounded border-border"
                />
              </th>
              <th className="px-4 py-3">{t('trashView.columns.originalPath')}</th>
              <th className="w-12 px-4 py-3">{t('common:labels.type')}</th>
              <th className="px-4 py-3 text-right">{t('trashView.columns.size')}</th>
              <th className="px-4 py-3">{t('trashView.columns.deletedAt')}</th>
              <th className="px-4 py-3">{t('trashView.columns.deletedBy')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {items.map((item) => {
              const isSelected = selected.has(item.trashId);
              return (
                <tr
                  key={item.trashId}
                  className={`cursor-pointer transition ${
                    isSelected
                      ? 'bg-primary/10'
                      : 'text-muted-foreground hover:bg-muted/40'
                  }`}
                  onClick={() => toggleItem(item.trashId)}
                >
                  <td className="px-4 py-2">
                    <input
                      type="checkbox"
                      aria-label={t('common:list.selection.selectRow', { name: getPathBaseName(item.originalPath) })}
                      checked={isSelected}
                      onChange={() => toggleItem(item.trashId)}
                      onClick={(e) => e.stopPropagation()}
                      className="h-4 w-4 rounded border-border"
                    />
                  </td>
                  <td className="px-4 py-2 text-sm font-medium text-foreground">
                    <span className="truncate" title={item.originalPath}>
                      {item.originalPath}
                    </span>
                  </td>
                  <td className="px-4 py-2">
                    {item.isDirectory ? (
                      <Folder className="h-4 w-4 text-blue-500" />
                    ) : (
                      <File className="h-4 w-4 text-muted-foreground" />
                    )}
                  </td>
                  <td className="px-4 py-2 text-right text-sm">
                    {item.isDirectory ? '-' : formatSize(item.sizeBytes)}
                  </td>
                  <td className="px-4 py-2 text-sm">
                    {formatDateTime(item.deletedAt, {
                      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
                    })}
                  </td>
                  <td className="px-4 py-2 text-sm">
                    {item.deletedBy || '-'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>,
  );
}
