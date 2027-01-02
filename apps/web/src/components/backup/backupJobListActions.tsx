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
import { bulkResultMessage, finishIds, finishTicks } from '../shared/list/bulkResultToast';
import type { ListToolbarApi } from '../shared/list/ObjectList';
import type { ObjectAction, RowTicks } from '../shared/list/types';

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

/** A job a stop can still reach. */
export function isStoppable(status: string): boolean {
  return status === 'running' || status === 'queued';
}

/** What the list shows now. */
export type ShownList = Pick<ListToolbarApi, 'filter' | 'unreadableFilter' | 'search' | 'cls' | 'groupIds' | 'held'>;

export interface BackupJobActionRow {
  id: string;
  status: string;
  deviceName: string;
}

export interface BackupJobActionOptions<Row extends BackupJobActionRow> {
  rows: Row[];
  /** Whether the list, as it is filtered now, shows the job. */
  isShown(row: Row, list: ShownList): boolean;
  /** A stop was accepted for these jobs (the row shows Cancelled until the next poll agrees). */
  onStopped(ids: string[]): void;
  /** A stop failed for a job `onBeginStop` was called for. */
  onStopFailed(id: string): void;
  /** A single-job stop is starting (the row must survive a poll that still reports it running). */
  onBeginStop(id: string): void;
  /** Not called any more: the ticks go one by one, through the list's own `ticks`. */
  onBulkStopped?(): void;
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
  /** The question before a stop, to draw in the list's toolbar with the list's own state. */
  question(list: ShownList): ReactNode;
} {
  const { t } = useTranslation('backup');
  const { rows, isShown, onStopped, onStopFailed, onBeginStop, onViewDetails } = opts;
  const [pending, setPending] = useState<{ ids: string[]; ticks?: RowTicks<unknown> } | null>(null);
  const [busy, setBusy] = useState(false);

  // One toast for a row Stop and for the bulk bar: how many stopped, then what
  // was not. A stop that was recorded but never reached the agent is a warning
  // line, not a failure: the job is cancelled, the device may still be uploading.
  const showStopResult = useCallback(
    (result: BulkItemsResult<string, BackupJobBulkCode>, ticks?: RowTicks<unknown>) => {
      const { type, details } = bulkResultMessage<BackupJobBulkCode>(result, {
        NOT_FOUND: t('backupJobList.bulkCode.notFound'),
        SITE_DENIED: t('backupJobList.bulkCode.siteDenied'),
        NOT_CANCELABLE: t('backupJobList.bulkCode.notCancelable'),
        STOP_SIGNAL_NOT_SENT: t('backupJobList.bulkCode.stopSignalNotSent'),
      }, { nameOf: (id) => rows.find((row) => row.id === id)?.deviceName });
      const unsent = result.results.filter((r) => r.outcome === 'succeeded' && r.code === 'STOP_SIGNAL_NOT_SENT').length;
      // No second try reaches a job that ended, is gone or is at a site this person cannot use.
      const ticked = finishTicks(result, { final: ['NOT_FOUND', 'SITE_DENIED', 'NOT_CANCELABLE'], finish: finishIds(ticks) });
      const lines = [
        ...details,
        ...(unsent > 0 ? [t('backupJobList.bulkCode.stopSignalNotSentCount', { count: unsent })] : []),
        ...(ticked ? [ticked] : []),
      ];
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
    [rows, t],
  );

  const stopOne = useCallback(
    async (id: string, ticks?: RowTicks<unknown>) => {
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
        }, ticks);
      } catch (err) {
        onStopFailed(id);
        handleActionError(err, t('backupJobList.failedToCancelJob'));
      }
    },
    [onBeginStop, onStopFailed, onStopped, showStopResult, t],
  );

  const stopMany = useCallback(
    async (ids: string[], ticks?: RowTicks<unknown>) => {
      try {
        const result = await runAction<BulkItemsResult<string, BackupJobBulkCode>>({
          request: () =>
            fetchWithAuth('/backup/jobs/bulk', { method: 'POST', body: JSON.stringify({ action: 'cancel', ids }) }),
          errorFallback: t('backupJobList.failedToCancelJob'),
          onUnauthorized: UNAUTHORIZED,
        });
        // A job that is now cancelled, or already was, no longer shows as running.
        onStopped(result.results.filter((r) => r.outcome === 'succeeded' || r.outcome === 'unchanged').map((r) => r.id));
        showStopResult(result, ticks);
      } catch (err) {
        handleActionError(err, t('backupJobList.failedToCancelJob'));
      }
    },
    [onStopped, showStopResult, t],
  );

  const stop = async ({ ids, ticks }: { ids: string[]; ticks?: RowTicks<unknown> }) => {
    setBusy(true);
    await (ids.length === 1 ? stopOne(ids[0]!, ticks) : stopMany(ids, ticks));
    setBusy(false);
    setPending(null);
  };

  const actions = useMemo<ObjectAction<Row, unknown>[]>(
    () => [
      // The same Stop on a row and on the bar: only the bar hands over `ticks`.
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
        run: async (targets, _rows, ticks) => {
          if (targets.mode !== 'ids') return;
          // The bar counts only the jobs a stop can reach, but hands over every
          // ticked id: send only those.
          const stoppable = new Set(rows.filter((r) => isStoppable(r.status)).map((r) => r.id));
          const ids = targets.ids.filter((id) => stoppable.has(id));
          if (ids.length > 0) setPending({ ids, ticks });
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

  // A list that is refused has no rows: its question does not come back with them.
  const gone = pending !== null && !busy && rows.length === 0;
  useEffect(() => {
    if (gone) setPending(null);
  }, [gone]);

  const question = (list: ShownList) =>
    pending && !gone ? (
      <StopQuestion
        list={list}
        ids={pending.ids}
        rows={rows}
        isShown={isShown}
        busy={busy}
        onChange={(ids) => setPending((prev) => (prev && ids.length > 0 ? { ...prev, ids } : null))}
        onConfirm={(ids) => void stop({ ...pending, ids })}
      />
    ) : null;

  return { actions, question };
}

interface StopQuestionProps<Row extends BackupJobActionRow> {
  list: ShownList;
  ids: string[];
  rows: Row[];
  isShown(row: Row, list: ShownList): boolean;
  busy: boolean;
  /** The jobs the question is still about; none closes it. */
  onChange(ids: string[]): void;
  onConfirm(ids: string[]): void;
}

/**
 * Asks before a stop. The list draws it, so both read one state: with another
 * filter or search the question goes away, and a job that ended or left the
 * list while it was open is not stopped with the rest.
 */
function StopQuestion<Row extends BackupJobActionRow>({ list, ids, rows, isShown, busy, onChange, onConfirm }: StopQuestionProps<Row>) {
  const { t } = useTranslation('backup');
  const setKey = JSON.stringify([list.filter, list.unreadableFilter ?? null, list.search, list.cls, list.groupIds]);
  const [askedOf] = useState(setKey);
  const sameList = askedOf === setKey && !list.held;
  const listed = sameList ? ids.filter((id) => rows.some((r) => r.id === id && isStoppable(r.status) && isShown(r, list))) : [];
  const asked = busy ? ids : listed;
  const fewer = asked.length < ids.length;
  // For good: a later read that shows the job again does not ask again.
  useEffect(() => {
    if (fewer) onChange(asked);
  });
  if (asked.length === 0) return null;

  const only = asked.length === 1 ? rows.find((r) => r.id === asked[0]) : undefined;
  return (
    <ConfirmDialog
      open
      onClose={() => (busy ? undefined : onChange([]))}
      onConfirm={() => onConfirm(asked)}
      title={t('backupJobList.stopTitle', { count: asked.length })}
      message={only
        ? t('backupJobList.stopOneMessage', { device: only.deviceName })
        : t('backupJobList.stopManyMessage', { count: asked.length })}
      confirmLabel={t('backupJobList.stop')}
      variant="destructive"
      isLoading={busy}
      confirmTestId="backup-jobs-stop-confirm"
      dialogTestId="backup-jobs-stop-dialog"
    />
  );
}
