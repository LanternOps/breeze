// apps/web/src/components/backup/ExternalBackupCard.tsx
import { useCallback, useEffect, useState } from 'react';
import { HardDrive, Loader2, Unlink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  deriveBackupHealth,
  isOverdueBackup,
  verifiedBootableState,
  type BackupHealth,
  type ExternalBackupStatus,
} from '@breeze/shared';

import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { handleActionError, runAction } from '@/lib/runAction';
import { useDeviceTimezone } from '../devices/deviceTimezone';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import ReadFailed from '../shared/ReadFailed';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { readBody } from '../shared/states/useRead';
import { formatBytes } from './backupDashboardHelpers';
import { HEALTH_DOT_CLASS, HISTORY_CELL_CLASS } from './backupHealthBuckets';
import '../../lib/i18n';

export type ProviderDeviceRow = {
  id: string;
  provider: string;
  orgId: string;
  vendorDeviceName: string;
  computerName: string | null;
  customerName: string | null;
  status: ExternalBackupStatus;
  /** Optional: W01's route may return the raw row. Derived locally when absent. */
  health?: BackupHealth;
  lastSuccessAt: string | null;
  lastSessionAt: string | null;
  selectedBytes: number | null;
  usedBytes: number | null;
  errorsCount: number;
  dataSources: string[];
  breezeDeviceId: string | null;
  /** Optional: the bar is skipped rather than faked when the route omits it. */
  history28d?: Array<{ day: string; status: ExternalBackupStatus | null }>;
  verifiedBootableAt: string | null;
  verifiedBootable: boolean | null;
  verifiedBootableFailedChecks: string[] | null;
};

export default function ExternalBackupCard({
  deviceId,
  onUnlinked,
  onPresenceChange,
}: {
  deviceId: string;
  onUnlinked?: () => void;
  onPresenceChange?: (present: boolean) => void;
}) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation('backup');
  const timeZone = useDeviceTimezone();
  const [row, setRow] = useState<ProviderDeviceRow | null>(null);
  const [error, setError] = useState<LoadError | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);

  const load = useCallback(async () => {
    try {
      const payload = await readBody<{ data?: ProviderDeviceRow[] }>(
        await fetchWithAuth(`/backup/providers/devices?deviceId=${deviceId}`),
      );
      // An answer without its list is a failed read, not "no third-party backup".
      if (!Array.isArray(payload?.data)) throw new Error('The answer has no list of provider devices');
      const first = payload.data[0] ?? null;
      setError(null);
      setRow(first);
      onPresenceChange?.(first !== null);
    } catch (err) {
      console.error('[ExternalBackupCard] load:', err);
      // Not silent: an absent card and a failed lookup look identical to the
      // reader, and only one of them means "no third-party backup".
      setRow(null);
      setError(loadErrorFromThrown(err));
      onPresenceChange?.(false);
    }
  }, [deviceId, onPresenceChange]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleUnlink = async () => {
    if (!row) return;
    setAsking(false);
    setBusy(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/backup/providers/devices/${row.id}/link`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId: null }),
          }),
        errorFallback: t('backupHealth.external.errorUnlink'),
        successMessage: t('backupHealth.external.unlinkedToast'),
      });
      setRow(null);
      onPresenceChange?.(false);
      onUnlinked?.();
    } catch (err) {
      handleActionError(err, t('backupHealth.external.errorUnlink'));
    } finally {
      setBusy(false);
    }
  };

  if (error?.kind === 'forbidden') {
    return (
      <p role="alert" data-testid="external-backup-denied" className="text-sm text-muted-foreground">
        {t('backupHealth.external.error')} {t('common:shared.accessDenied.message')}
      </p>
    );
  }
  if (error) {
    return (
      <ReadFailed
        variant="warning"
        message={t('backupHealth.external.error')}
        onRetry={load}
        testId="external-backup-error"
        retryTestId="external-backup-retry"
      />
    );
  }
  if (!row) return null;

  const derived = deriveBackupHealth({ status: row.status, lastSuccessAt: row.lastSuccessAt, errorsCount: row.errorsCount });
  const health: BackupHealth = row.health ?? derived.health;
  // A `completed` last session with no success in 48 hours is not "Completed" (#12025).
  const overdue = isOverdueBackup({ status: row.status, recency: derived.recency });
  const bootCheck = verifiedBootableState({ providerKey: row.provider, verifiedBootable: row.verifiedBootable });
  const failedChecks = row.verifiedBootableFailedChecks ?? [];

  return (
    <div data-testid="external-backup-card" className="rounded-lg border bg-card p-5 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span
            data-testid="external-backup-health-dot"
            title={t(/* i18n-dynamic */ `backupHealth.health.${health}`)}
            className={cn('mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full', HEALTH_DOT_CLASS[health])}
          />
          <div>
            <h3 className="flex items-center gap-2 text-base font-semibold text-foreground">
              <HardDrive className="h-4 w-4" />
              {t('backupHealth.external.title')}
            </h3>
            <p className="text-sm text-muted-foreground">{row.vendorDeviceName}</p>
          </div>
        </div>
        <span
          data-testid="external-backup-status"
          className={cn(
            'rounded-full border px-2.5 py-0.5 text-xs',
            overdue ? 'border-destructive/40 text-destructive' : 'text-muted-foreground',
          )}
        >
          {overdue
            ? t('backupHealth.status.overdue')
            : t(/* i18n-dynamic */ `backupHealth.status.${row.status}`, { defaultValue: row.status })}
        </span>
      </div>

      <dl className="mt-4 grid gap-3 sm:grid-cols-3">
        <div>
          <dt className="text-xs text-muted-foreground">{t('backupHealth.external.lastSuccess')}</dt>
          <dd className="text-sm text-foreground">
            {formatDateTime(row.lastSuccessAt, { timeZone, fallback: '--', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('backupHealth.external.lastSession')}</dt>
          <dd className="text-sm text-foreground">
            {formatDateTime(row.lastSessionAt, { timeZone, fallback: '--', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('backupHealth.external.customer')}</dt>
          <dd className="text-sm text-foreground">{row.customerName ?? '--'}</dd>
        </div>
        <div data-testid="external-backup-selected">
          <dt className="text-xs text-muted-foreground">{t('backupHealth.table.selected')}</dt>
          <dd className="text-sm text-foreground">{row.selectedBytes == null ? '--' : formatBytes(row.selectedBytes)}</dd>
        </div>
        <div data-testid="external-backup-used">
          <dt className="text-xs text-muted-foreground">{t('backupHealth.table.used')}</dt>
          <dd className="text-sm text-foreground">{row.usedBytes == null ? '--' : formatBytes(row.usedBytes)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('backupHealth.table.errors')}</dt>
          <dd className="text-sm text-foreground">{row.errorsCount}</dd>
        </div>
        <div className="sm:col-span-3">
          <dt className="text-xs text-muted-foreground">{t('backupHealth.table.dataSources')}</dt>
          <dd className="text-sm text-foreground">
            {row.dataSources
              .map((source) => t(/* i18n-dynamic */ `backupHealth.dataSource.${source}`, { defaultValue: source }))
              .join(', ') || '--'}
          </dd>
        </div>
        {bootCheck !== 'not_applicable' && (
          <div data-testid="external-backup-boot-check" className="sm:col-span-3">
            <dt className="text-xs text-muted-foreground">{t('backupHealth.external.bootCheck')}</dt>
            <dd className="text-sm text-foreground">
              {t(/* i18n-dynamic */ `backupHealth.verifiedBootable.${bootCheck}`)}
              {row.verifiedBootableAt && (
                <>
                  {' '}
                  {formatDateTime(row.verifiedBootableAt, { timeZone, fallback: '--', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                </>
              )}
              {bootCheck === 'failed' && failedChecks.length > 0 && ` (${failedChecks.join(', ')})`}
            </dd>
          </div>
        )}
      </dl>

      {row.history28d && row.history28d.length > 0 && (
        <div className="mt-4">
          <p className="text-xs text-muted-foreground">{t('backupHealth.table.history')}</p>
          <div data-testid="external-backup-history" className="mt-1 flex gap-px">
            {row.history28d.map((cell) => (
              <span
                key={cell.day}
                title={`${cell.day} — ${cell.status
                  ? t(/* i18n-dynamic */ `backupHealth.status.${cell.status}`, { defaultValue: cell.status })
                  : t('backupHealth.noObservation')}`}
                className={cn('h-4 w-1.5 rounded-[1px]', HISTORY_CELL_CLASS[cell.status ?? 'none'])}
              />
            ))}
          </div>
        </div>
      )}

      <div className="mt-4">
        <button
          type="button"
          data-testid="external-backup-unlink"
          disabled={busy}
          onClick={() => setAsking(true)}
          className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Unlink className="h-4 w-4" />}
          {t('backupHealth.external.unlink')}
        </button>
      </div>
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        onConfirm={() => void handleUnlink()}
        variant="warning"
        title={t('backupHealth.external.unlinkTitle', { device: row.vendorDeviceName })}
        message={t('backupHealth.external.unlinkConfirm')}
        confirmLabel={t('backupHealth.external.unlink')}
        confirmTestId="external-backup-unlink-confirm"
        dialogTestId="external-backup-unlink-dialog"
      />
    </div>
  );
}
