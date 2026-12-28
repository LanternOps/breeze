// apps/web/src/components/backup/BackupHealthDeviceTable.tsx
import { isFirstBackupInProgress, isOverdueBackup, verifiedBootableState, type BackupHealthRow } from '@breeze/shared';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatBytes } from './backupDashboardHelpers';
import { HEALTH_DOT_CLASS, HISTORY_CELL_CLASS } from './backupHealthBuckets';
import '../../lib/i18n';

/** The 28-day observed-health bar. A day with no observation is grey, NOT
 *  green — "we did not look" and "it was fine" are different facts. */
function HistoryBar({ row }: { row: BackupHealthRow }) {
  const { t } = useTranslation('backup');
  return (
    <div data-testid={`backup-health-history-${row.key}`} className="flex gap-px" aria-hidden="false">
      {row.history28d.map((cell) => (
        <span
          key={cell.day}
          title={`${cell.day} — ${cell.status
            ? t(/* i18n-dynamic */ `backupHealth.status.${cell.status}`, { defaultValue: cell.status })
            : t('backupHealth.noObservation')}`}
          className={cn('h-4 w-1 rounded-[1px]', HISTORY_CELL_CLASS[cell.status ?? 'none'])}
        />
      ))}
    </div>
  );
}

/** The last session's status, except that a `completed` row with no success in
 *  48 hours says "No recent backup" and when the last one was (#12025), and a
 *  first backup still running says so, which is why it is a warning (#13546). */
function BackupStatusLabel({ row }: { row: BackupHealthRow }) {
  const { t } = useTranslation('backup');
  if (row.seed) {
    const { stalled, holdReason } = row.seed;
    return (
      <span data-testid={`backup-health-seeding-${row.key}`}>
        {stalled ? (
          <span data-testid={`backup-health-stalled-${row.key}`} className="text-destructive-ink">
            {holdReason === 'not_converging' || holdReason === 'no_promotion_72h'
              ? t(/* i18n-dynamic */ `seedSeries.${holdReason}`) : t('seedSeries.stalled')}
          </span>
        ) : t('seedSeries.title')}
        {row.status === 'failed' && (
          <span data-testid={`backup-health-failed-${row.key}`} className="block text-xs text-destructive-ink">
            {t('deviceBackupTab.lastBackupFailed')}
          </span>
        )}
      </span>
    );
  }
  if (isFirstBackupInProgress(row)) {
    return <>{t('backupHealth.status.firstBackupRunning')}</>;
  }
  if (!isOverdueBackup(row)) {
    return <>{t(/* i18n-dynamic */ `backupHealth.status.${row.status}`, { defaultValue: row.status })}</>;
  }
  return (
    <>
      <span className="font-medium text-destructive">{t('backupHealth.status.overdue')}</span>
      {row.lastSuccessAt && (
        <div className="text-xs">
          {t('backupHealth.overdueLast', {
            date: formatDateTime(row.lastSuccessAt, { fallback: '--', month: 'short', day: 'numeric' }),
          })}
        </div>
      )}
    </>
  );
}

export default function BackupHealthDeviceTable({ rows }: { rows: BackupHealthRow[] }) {
  const { t } = useTranslation('backup');

  if (rows.length === 0) {
    return (
      <p data-testid="backup-health-empty" className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
        {t('backupHealth.empty')}
      </p>
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[1200px] text-sm">
        <thead>
          <tr className="border-b text-left text-xs font-semibold uppercase text-muted-foreground">
            <th className="pb-2 pr-3">{t('backupHealth.table.device')}</th>
            <th className="pb-2 pr-3">{t('backupHealth.table.computerName')}</th>
            <th className="pb-2 pr-3">{t('common:labels.organization')}</th>
            <th className="pb-2 pr-3">{t('backupHealth.table.source')}</th>
            <th className="pb-2 pr-3">{t('common:labels.type')}</th>
            <th className="pb-2 pr-3">{t('backupHealth.table.dataSources')}</th>
            <th className="pb-2 pr-3">{t('backupHealth.table.selected')}</th>
            <th className="pb-2 pr-3">{t('backupHealth.table.used')}</th>
            <th className="pb-2 pr-3">{t('backupHealth.table.history')}</th>
            <th className="pb-2 pr-3">{t('common:labels.status')}</th>
            <th className="pb-2 pr-3">{t('backupHealth.table.errors')}</th>
            <th className="pb-2 pr-3">{t('backupHealth.table.verifiedBootable')}</th>
            <th className="pb-2 pr-3">{t('backupHealth.table.lastTestRestore')}</th>
            <th className="pb-2">{t('backupHealth.table.agent')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const isSaas = row.accountType === 'm365' || row.accountType === 'gws';
            const verifiedBootable = verifiedBootableState(row);
            const dataSources = row.dataSources
              .map((source) => t(/* i18n-dynamic */ `backupHealth.dataSource.${source}`, { defaultValue: source }))
              .join(', ');
            const name = isSaas
              ? t('backupHealth.workloadBackup', { workload: dataSources || row.name })
              : row.name;
            return (
              <tr key={row.key} data-testid={`backup-health-row-${row.key}`} className="border-b last:border-0">
                <td className="py-2 pr-3">
                  <div className="flex items-center gap-2">
                    <span
                      data-testid={`backup-health-dot-${row.key}`}
                      title={isFirstBackupInProgress(row)
                        ? t('backupHealth.status.firstBackupRunning')
                        : t(/* i18n-dynamic */ `backupHealth.health.${row.health}`)}
                      className={cn('h-2.5 w-2.5 shrink-0 rounded-full', HEALTH_DOT_CLASS[row.health])}
                    />
                    {!isSaas && row.deviceId ? (
                      <a data-testid={`backup-health-device-link-${row.key}`} href={`/devices/${row.deviceId}`} className="font-medium text-primary hover:underline">
                        {name}
                      </a>
                    ) : (
                      <span data-testid={`backup-health-name-${row.key}`} className="font-medium text-foreground">{name}</span>
                    )}
                  </div>
                  <div className="pl-[18px] text-xs text-muted-foreground">
                    {formatDateTime(row.lastSuccessAt, { fallback: '--', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                  </div>
                </td>
                <td className="py-2 pr-3 text-muted-foreground">{row.computerName ?? '--'}</td>
                <td className="py-2 pr-3 text-muted-foreground">{row.orgName}</td>
                <td className="py-2 pr-3">
                  <span
                    data-testid={`backup-health-source-${row.key}`}
                    className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground"
                  >
                    {row.source === 'breeze' ? t('backupHealth.sourceBreeze') : (row.providerLabel ?? row.providerKey)}
                  </span>
                </td>
                <td data-testid={`backup-health-type-${row.key}`} className="py-2 pr-3 text-muted-foreground">
                  {isSaas ? t('backupHealth.saas') : t(/* i18n-dynamic */ `backupHealth.osType.${row.osType}`, { defaultValue: row.osType })}
                </td>
                <td data-testid={`backup-health-data-sources-${row.key}`} className="py-2 pr-3 text-muted-foreground">
                  {dataSources || '--'}
                </td>
                <td className="py-2 pr-3 text-muted-foreground">{row.selectedBytes == null ? '--' : formatBytes(row.selectedBytes)}</td>
                <td className="py-2 pr-3 text-muted-foreground">{row.usedBytes == null ? '--' : formatBytes(row.usedBytes)}</td>
                <td className="py-2 pr-3"><HistoryBar row={row} /></td>
                <td data-testid={`backup-health-status-${row.key}`} className="py-2 pr-3 text-muted-foreground">
                  <BackupStatusLabel row={row} />
                  {row.largeBackupInParts && (
                    <span data-testid={`backup-health-parts-${row.key}`} className={cn('block text-xs', row.largeBackupStalled && 'text-destructive-ink')}>
                      {row.largeBackupStalled ? t('parts.stalled') : t('parts.title')}
                    </span>
                  )}
                </td>
                <td className="py-2 pr-3 text-muted-foreground">{row.errorsCount}</td>
                <td data-testid={`backup-health-verified-${row.key}`} className="py-2 pr-3 text-muted-foreground">
                  {t(/* i18n-dynamic */ `backupHealth.verifiedBootable.${verifiedBootable}`)}
                  {(verifiedBootable === 'passed' || verifiedBootable === 'failed') && row.verifiedBootableAt && (
                    <div className="text-xs">
                      {formatDateTime(row.verifiedBootableAt, { fallback: '', month: 'short', day: 'numeric', year: 'numeric' })}
                    </div>
                  )}
                </td>
                <td data-testid={`backup-health-test-restore-${row.key}`} className="py-2 pr-3 text-muted-foreground">
                  {row.source !== 'breeze' ? '--' : !row.lastTestRestoreAt ? t('backupHealth.testRestore.never') : (
                    <>
                      {t(/* i18n-dynamic */ `backupHealth.testRestore.${row.lastTestRestoreStatus ?? 'unknown'}`, { defaultValue: row.lastTestRestoreStatus ?? '' })}
                      <div className="text-xs">
                        {formatDateTime(row.lastTestRestoreAt, { fallback: '', month: 'short', day: 'numeric', year: 'numeric' })}
                      </div>
                    </>
                  )}
                </td>
                <td className="py-2 text-muted-foreground">
                  {row.agentOnline == null
                    ? '--'
                    : row.agentOnline
                      ? t('common:states.online')
                      : t('common:states.offline')}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
