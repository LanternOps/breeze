import { useMemo, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import RestorePointInline from '../restorePoints/RestorePointInline';
import { ObjectList, type ListColumn } from '../shared/list';
import { MissingValue } from '../shared/states';
import { PATCH_CHIP } from './patchChips';
import { isRollback, isScan, operationChip, operationStatusText, updateKb, updateName, updateState, type PatchHistoryEntry, type PatchResult } from './patchHistory';
import { patchSkipReasonText } from './patchSkipReasons';
import '../../lib/i18n';

type T = TFunction<'patches'>;
type UpdateRow = PatchResult & { rowId: string };

/** The list of an operation's updates keeps its order and page under this prefix. */
export const HISTORY_UPDATES_HASH_PREFIX = 'historyUpdates';

const CHIP = 'inline-flex w-fit items-center rounded-full border px-2 py-0.5 text-xs font-medium';
const STATES = ['failed', 'other', 'installed'] as const;
const STATE_CHIP = { failed: PATCH_CHIP.bad, other: PATCH_CHIP.neutral, installed: PATCH_CHIP.good };

function Fact({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div className="rounded-md border bg-card p-3">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className={cn('text-sm font-medium', className)}>{children}</dd>
    </div>
  );
}

function updateColumns(t: T, doneText: string): ListColumn<UpdateRow>[] {
  const stateText = (row: UpdateRow) => ({
    failed: t('patchInstallHistory.detail.failed'),
    installed: doneText,
    other: row.status || t('patchInstallHistory.status.unknown'),
  }[updateState(row)]);
  return [
    {
      id: 'patch', sortKey: 'patch', label: t('patchInstallHistory.detail.table.patch'), locked: true, card: 'title',
      exportValue: (row) => updateName(t, row),
      cell: (row) => <span className="break-words font-medium">{updateName(t, row)}</span>,
    },
    {
      id: 'kb', sortKey: 'kb', label: t('patchInstallHistory.detail.table.kb'),
      exportValue: updateKb,
      cell: (row) => updateKb(row) ?? <MissingValue reason="notApplicable" />,
    },
    {
      id: 'status', sortKey: 'status', label: t('patchInstallHistory.detail.table.status'),
      exportValue: (row) => STATES.indexOf(updateState(row)),
      cell: (row) => (
        <div className="space-y-1">
          <span className="flex flex-wrap gap-1">
            <span className={cn(CHIP, STATE_CHIP[updateState(row)])}>{stateText(row)}</span>
            {row.rebootRequired && <span className={cn(CHIP, PATCH_CHIP.warn)}>{t('patchInstallHistory.detail.rebootRequired')}</span>}
          </span>
          {row.errorMessage && <p className="break-words text-xs text-destructive-ink">{row.errorMessage}</p>}
        </div>
      ),
    },
  ];
}

const FAILED_FIRST = { key: 'status', dir: 'asc' } as const;
const UPDATE_COLUMNS = ['patch', 'kb', 'status'];

/** What one operation did: its counts and times, what went wrong, and its updates. */
export function PatchHistoryDetail({ entry }: { entry: PatchHistoryEntry }) {
  const { t } = useTranslation('patches');
  const result = entry.result;
  const scan = isScan(entry);
  // The device counts what a rollback removed as "installed" too.
  const doneText = isRollback(entry) ? t('patchInstallHistory.detail.rolledBack') : t('patchInstallHistory.detail.installed');
  const columns = useMemo(() => updateColumns(t, doneText), [t, doneText]);
  const updates = useMemo<UpdateRow[]>(() => (result?.results ?? []).map((patch, index) => ({ ...patch, rowId: String(index) })), [result]);
  const cancelReason = entry.status === 'cancelled' ? patchSkipReasonText(t, result?.reason ?? null) : null;
  const error = entry.status === 'failed' || entry.status === 'timeout' ? result?.errorMessage : null;

  return (
    <div className="space-y-4">
      <span className={cn(CHIP, operationChip(entry.status))}>{operationStatusText(t, entry.status)}</span>
      {cancelReason && <p className="text-sm">{cancelReason}</p>}
      <dl className="grid gap-3 sm:grid-cols-2">
        {result?.installedCount != null && <Fact label={doneText} className="text-success-ink">{result.installedCount}</Fact>}
        {result?.failedCount != null && <Fact label={t('patchInstallHistory.detail.failed')} className="text-destructive-ink">{result.failedCount}</Fact>}
        {scan && result?.pendingCount != null && <Fact label={t('patchInstallHistory.detail.pending')} className="text-warning-ink">{result.pendingCount}</Fact>}
        {scan && result?.scannedCount != null && <Fact label={t('patchInstallHistory.detail.scanned')}>{result.scannedCount}</Fact>}
        {result?.rebootRequired && <Fact label={t('patchInstallHistory.detail.rebootRequired')} className="text-warning-ink">{t('patchInstallHistory.detail.yes')}</Fact>}
        <Fact label={t('patchInstallHistory.detail.started')}>{formatDateTime(entry.createdAt)}</Fact>
        {entry.completedAt && <Fact label={t('patchInstallHistory.detail.completed')}>{formatDateTime(entry.completedAt)}</Fact>}
      </dl>
      <RestorePointInline outcome={result?.restorePoint} />

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4">
          <h3 className="mb-1 text-sm font-semibold text-destructive-ink">{t('patchInstallHistory.detail.error')}</h3>
          <p className="whitespace-pre-wrap break-words text-sm">{error}</p>
        </div>
      )}

      {updates.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">{t('patchInstallHistory.detail.updates', { count: updates.length })}</h3>
          <ObjectList<UpdateRow>
            listId="patch-history-updates"
            hashPrefix={HISTORY_UPDATES_HASH_PREFIX}
            label={t('patchInstallHistory.detail.updatesObject')}
            object={t('patchInstallHistory.detail.updatesObject')}
            columns={columns}
            defaultColumns={UPDATE_COLUMNS}
            defaultSort={FAILED_FIRST}
            source={{ kind: 'static', rows: updates }}
            getRowId={(row) => row.rowId}
            getRowLabel={(row) => updateName(t, row)}
            rowSelection={false}
            testId="patch-history-updates"
          />
        </section>
      )}
      {updates.length === 0 && !error && !cancelReason && <p className="text-sm text-muted-foreground">{t('patchInstallHistory.detail.empty')}</p>}
    </div>
  );
}
