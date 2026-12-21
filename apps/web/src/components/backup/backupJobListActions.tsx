import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { BACKUP_JOB_BULK_MAX, type BackupJobBulkCode, type BulkItemsResult } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { handleActionError, runAction } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { bulkResultMessage } from '../shared/list/bulkResultToast';
import type { ObjectAction } from '../shared/list/types';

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
  /** A stop was accepted for these jobs (the row shows Cancelled until the next poll agrees). */
  onStopped(ids: string[]): void;
  /** A stop failed for a job `onBeginStop` was called for. */
  onStopFailed(id: string): void;
  /** A single-job stop is starting (the row must survive a poll that still reports it running). */
  onBeginStop(id: string): void;
  onViewDetails(id: string): void;
}

/**
 * The Backup jobs list's actions: Stop on a row and on the bulk bar, and View
 * details on a row. One job stops through the row route (POST
 * /backup/jobs/:id/cancel); two or more go through POST /backup/jobs/bulk,
 * after a confirmation, and the answer is one toast.
 */
export function useBackupJobActions<Row extends BackupJobActionRow>(opts: BackupJobActionOptions<Row>): {
  actions: ObjectAction<Row, unknown>[];
  element: ReactNode;
} {
  const { t } = useTranslation('backup');
  const { rows, onStopped, onStopFailed, onBeginStop, onViewDetails } = opts;
  const [pending, setPending] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  // Jobs with a stop in flight: a second click must not send a second request.
  const stoppingRef = useRef<Set<string>>(new Set());

  const stopOne = useCallback(
    async (id: string) => {
      if (stoppingRef.current.has(id)) return;
      stoppingRef.current.add(id);
      onBeginStop(id);
      try {
        // The cancel route answers HTTP 200 with a `warning` when the job was
        // marked cancelled but the stop signal could not be delivered to the
        // agent: a partial success runAction counts as success, so the warning
        // is surfaced here.
        const result = await runAction<{ warning?: string } | null>({
          request: () => fetchWithAuth(`/backup/jobs/${id}/cancel`, { method: 'POST' }),
          errorFallback: t('backupJobList.failedToCancelJob'),
          onUnauthorized: UNAUTHORIZED,
        });
        onStopped([id]);
        const warning = result && typeof result === 'object' ? result.warning : undefined;
        if (typeof warning === 'string' && warning.length > 0) showToast({ message: warning, type: 'warning' });
      } catch (err) {
        onStopFailed(id);
        handleActionError(err, t('backupJobList.failedToCancelJob'));
      } finally {
        stoppingRef.current.delete(id);
      }
    },
    [onBeginStop, onStopFailed, onStopped, t],
  );

  const stopMany = useCallback(
    async (ids: string[]) => {
      setBusy(true);
      try {
        const result = await runAction<BulkItemsResult<string, BackupJobBulkCode>>({
          request: () =>
            fetchWithAuth('/backup/jobs/bulk', { method: 'POST', body: JSON.stringify({ action: 'cancel', ids }) }),
          errorFallback: t('backupJobList.failedToCancelJob'),
          onUnauthorized: UNAUTHORIZED,
        });
        // A job that is now cancelled, or already was, no longer shows as running.
        onStopped(result.results.filter((r) => r.outcome === 'succeeded' || r.outcome === 'unchanged').map((r) => r.id));
        const message = bulkResultMessage<BackupJobBulkCode>(result, {
          NOT_FOUND: t('backupJobList.bulkCode.notFound'),
          SITE_DENIED: t('backupJobList.bulkCode.siteDenied'),
          NOT_CANCELABLE: t('backupJobList.bulkCode.notCancelable'),
          STOP_SIGNAL_NOT_SENT: t('backupJobList.bulkCode.stopSignalNotSent'),
        });
        // A stop that was recorded but never reached the agent is a warning line,
        // not a failure: the job is cancelled, the device may still be uploading.
        const unsent = result.results.filter((r) => r.outcome === 'succeeded' && r.code === 'STOP_SIGNAL_NOT_SENT').length;
        const details = unsent > 0
          ? [...message.details, t('backupJobList.bulkCode.stopSignalNotSentCount', { count: unsent })]
          : message.details;
        showToast({
          type: unsent > 0 && message.type === 'success' ? 'warning' : message.type,
          message: message.message,
          ...(details.length > 0 ? { detail: details.join(' · ') } : {}),
        });
      } catch (err) {
        handleActionError(err, t('backupJobList.failedToCancelJob'));
      } finally {
        setBusy(false);
        setPending(null);
      }
    },
    [onStopped, t],
  );

  const actions = useMemo<ObjectAction<Row, unknown>[]>(
    () => [
      {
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
        surfaces: ['row', 'bulk'],
        run: async (targets) => {
          if (targets.mode !== 'ids') return;
          // The bar counts only the jobs a stop can reach, but hands over every
          // ticked id: send only those.
          const stoppable = new Set(rows.filter((r) => isStoppable(r.status)).map((r) => r.id));
          const ids = targets.ids.filter((id) => stoppable.has(id));
          if (ids.length === 0) return;
          if (ids.length === 1) {
            await stopOne(ids[0]!);
            return;
          }
          setPending(ids);
        },
      },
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
    [onViewDetails, rows, stopOne, t],
  );

  const stopping = pending ? rows.filter((r) => pending.includes(r.id)) : [];
  const element = pending ? (
    <ConfirmDialog
      open
      onClose={() => (busy ? undefined : setPending(null))}
      onConfirm={() => void stopMany(pending)}
      title={t('backupJobList.stopManyTitle', { count: pending.length })}
      message={t('backupJobList.stopManyMessage', { count: stopping.length || pending.length })}
      confirmLabel={t('backupJobList.stop')}
      variant="destructive"
      isLoading={busy}
      confirmTestId="backup-jobs-stop-confirm"
      dialogTestId="backup-jobs-stop-dialog"
    />
  ) : null;

  return { actions, element };
}
