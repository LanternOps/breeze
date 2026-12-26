import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { BACKUP_JOB_BULK_MAX, type BackupJobBulkCode, type BulkItemsResult } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { handleActionError, runAction } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { formatNumber } from '../../lib/i18n/format';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { bulkResultMessage } from '../shared/list/bulkResultToast';
import type { ObjectAction } from '../shared/list/types';
import { useListSetChange } from '../shared/list/useListSetChange';
import { BACKUP_JOBS_HASH } from './backupJobFilter';

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

/** A job a stop can still reach. */
export function isStoppable(status: string): boolean {
  return status === 'running' || status === 'queued';
}

export interface BackupJobActionRow {
  id: string;
  status: string;
  deviceName: string;
}

export interface BackupJobActionOptions<Row extends BackupJobActionRow> {
  rows: Row[];
  /** Whether the list, as it is filtered now, shows the job. */
  isShown(row: Row): boolean;
  /** A stop was accepted for these jobs (the row shows Cancelled until the next poll agrees). */
  onStopped(ids: string[]): void;
  /** A stop failed for a job `onBeginStop` was called for. */
  onStopFailed(id: string): void;
  /** A single-job stop is starting (the row must survive a poll that still reports it running). */
  onBeginStop(id: string): void;
  /** A stop from the bulk bar was answered: its ticks have done their work. */
  onBulkStopped(): void;
  onViewDetails(id: string): void;
}

/**
 * The Backup jobs list's actions: Stop on a row and on the bulk bar, and View
 * details on a row. Every Stop asks first. One job stops through the row route
 * (POST /backup/jobs/:id/cancel), two or more through POST /backup/jobs/bulk,
 * and the answer is one toast.
 */
export function useBackupJobActions<Row extends BackupJobActionRow>(opts: BackupJobActionOptions<Row>): {
  actions: ObjectAction<Row, unknown>[];
  element: ReactNode;
} {
  const { t } = useTranslation('backup');
  const { rows, isShown, onStopped, onStopFailed, onBeginStop, onBulkStopped, onViewDetails } = opts;
  const [pending, setPending] = useState<{ ids: string[]; bulk: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  // The question names jobs of the list as it was: with another filter or search it goes away.
  useListSetChange(() => {
    if (!busy) setPending(null);
  }, BACKUP_JOBS_HASH);

  // One toast for a row Stop and for the bulk bar: how many stopped, then what
  // was not. A stop that was recorded but never reached the agent is a warning
  // line, not a failure: the job is cancelled, the device may still be uploading.
  const showStopResult = useCallback(
    (result: BulkItemsResult<string, BackupJobBulkCode>) => {
      const { type, details } = bulkResultMessage<BackupJobBulkCode>(result, {
        NOT_FOUND: t('backupJobList.bulkCode.notFound'),
        SITE_DENIED: t('backupJobList.bulkCode.siteDenied'),
        NOT_CANCELABLE: t('backupJobList.bulkCode.notCancelable'),
        STOP_SIGNAL_NOT_SENT: t('backupJobList.bulkCode.stopSignalNotSent'),
      });
      const unsent = result.results.filter((r) => r.outcome === 'succeeded' && r.code === 'STOP_SIGNAL_NOT_SENT').length;
      const lines = unsent > 0 ? [...details, t('backupJobList.bulkCode.stopSignalNotSentCount', { count: unsent })] : details;
      const message =
        type === 'info'
          ? t('backupJobList.alreadyStopped')
          : type === 'warning'
            ? t('backupJobList.stoppedOf', { stopped: formatNumber(result.succeeded), total: formatNumber(result.total) })
            : t('backupJobList.stopped', { count: result.succeeded, formatted: formatNumber(result.succeeded) });
      showToast({
        type: unsent > 0 && type === 'success' ? 'warning' : type,
        message,
        ...(lines.length > 0 ? { detail: lines.join(' · ') } : {}),
      });
    },
    [t],
  );

  const stopOne = useCallback(
    async (id: string) => {
      onBeginStop(id);
      try {
        // The cancel route answers HTTP 200 with a `warning` when the job was
        // marked cancelled but the stop signal could not be delivered to the agent.
        const answer = await runAction<{ warning?: string } | null>({
          request: () => fetchWithAuth(`/backup/jobs/${id}/cancel`, { method: 'POST' }),
          errorFallback: t('backupJobList.failedToCancelJob'),
          onUnauthorized: UNAUTHORIZED,
        });
        onStopped([id]);
        showStopResult({
          batchId: id, total: 1, succeeded: 1, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {},
          results: [{ id, outcome: 'succeeded', ...(answer?.warning ? { code: 'STOP_SIGNAL_NOT_SENT' as const } : {}) }],
        });
        return true;
      } catch (err) {
        onStopFailed(id);
        handleActionError(err, t('backupJobList.failedToCancelJob'));
        return false;
      }
    },
    [onBeginStop, onStopFailed, onStopped, showStopResult, t],
  );

  const stopMany = useCallback(
    async (ids: string[]) => {
      try {
        const result = await runAction<BulkItemsResult<string, BackupJobBulkCode>>({
          request: () =>
            fetchWithAuth('/backup/jobs/bulk', { method: 'POST', body: JSON.stringify({ action: 'cancel', ids }) }),
          errorFallback: t('backupJobList.failedToCancelJob'),
          onUnauthorized: UNAUTHORIZED,
        });
        // A job that is now cancelled, or already was, no longer shows as running.
        onStopped(result.results.filter((r) => r.outcome === 'succeeded' || r.outcome === 'unchanged').map((r) => r.id));
        showStopResult(result);
        return true;
      } catch (err) {
        handleActionError(err, t('backupJobList.failedToCancelJob'));
        return false;
      }
    },
    [onStopped, showStopResult, t],
  );

  const stop = async ({ ids, bulk }: { ids: string[]; bulk: boolean }) => {
    setBusy(true);
    const answered = ids.length === 1 ? await stopOne(ids[0]!) : await stopMany(ids);
    if (answered && bulk) onBulkStopped();
    setBusy(false);
    setPending(null);
  };

  const actions = useMemo<ObjectAction<Row, unknown>[]>(
    () => [
      // The same Stop on a row and on the bar: only the bar's clears the ticks.
      ...(['row', 'bulk'] as const).map((surface): ObjectAction<Row, unknown> => ({
        id: 'stop',
        label: t('backupJobList.stop'),
        permission: 'devices:execute',
        appliesTo: (row) => (isStoppable(row.status) ? true : { reason: t('backupJobList.notStoppable') }),
        visibleFor: (row) => isStoppable(row.status),
        maxTargets: BACKUP_JOB_BULK_MAX,
        // The list holds every job in the browser; there is no server query to resolve.
        matching: false,
        confirm: 'destructive',
        primary: true,
        surfaces: [surface],
        run: async (targets) => {
          if (targets.mode !== 'ids') return;
          // The bar counts only the jobs a stop can reach, but hands over every
          // ticked id: send only those.
          const stoppable = new Set(rows.filter((r) => isStoppable(r.status)).map((r) => r.id));
          const ids = targets.ids.filter((id) => stoppable.has(id));
          if (ids.length > 0) setPending({ ids, bulk: surface === 'bulk' });
        },
      })),
      {
        id: 'details',
        label: t('backupJobList.viewDetails'),
        appliesTo: () => true,
        primary: true,
        surfaces: ['row'],
        run: async (targets) => {
          if (targets.mode === 'ids' && targets.ids[0]) onViewDetails(targets.ids[0]);
        },
      },
    ],
    [onViewDetails, rows, t],
  );

  // A job that ended or left the list while the question was open is not stopped with it.
  const listed = pending?.ids.filter((id) => rows.some((r) => r.id === id && isStoppable(r.status) && isShown(r))) ?? [];
  const asked = pending && !busy ? (listed.length > 0 ? { ...pending, ids: listed } : null) : pending;
  const fewer = (asked?.ids.length ?? 0) < (pending?.ids.length ?? 0);
  // For good: a later read that shows the job again does not ask again.
  useEffect(() => {
    if (fewer) setPending(asked);
  });

  const only = asked?.ids.length === 1 ? rows.find((r) => r.id === asked.ids[0]) : undefined;
  const element = asked ? (
    <ConfirmDialog
      open
      onClose={() => (busy ? undefined : setPending(null))}
      onConfirm={() => void stop(asked)}
      title={t('backupJobList.stopTitle', { count: asked.ids.length })}
      message={only
        ? t('backupJobList.stopOneMessage', { device: only.deviceName })
        : t('backupJobList.stopManyMessage', { count: asked.ids.length })}
      confirmLabel={t('backupJobList.stop')}
      variant="destructive"
      isLoading={busy}
      confirmTestId="backup-jobs-stop-confirm"
      dialogTestId="backup-jobs-stop-dialog"
    />
  ) : null;

  return { actions, element };
}
