// apps/web/src/components/backup/BackupHealthDeviceTable.tsx
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isFirstBackupInProgress, isOverdueBackup, verifiedBootableState, type BackupHealth, type BackupHealthRow } from '@breeze/shared';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { URL_CHANGE_EVENT } from '@/lib/replaceUrl';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { EmptyState } from '../shared/EmptyState';
import { ENTITY_LINK_CLASS, entityHref, EntityLink } from '../shared/EntityLink';
import { ObjectList, type ListColumn } from '../shared/list';
import { parseListHash } from '../shared/list/useListHashState';
import { ErrorState } from '../shared/states/ErrorState';
import { MissingValue } from '../shared/states/MissingValue';
import { isSaas, linkedDevice, useBackupHealthActions } from './backupHealthActions';
import { HEALTH_HASH_PREFIX, useHealthAddress } from './backupHealthAddress';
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

type T = TFunction<'backup'>;

const dataSourcesText = (row: BackupHealthRow, t: T) => row.dataSources
  .map((source) => t(/* i18n-dynamic */ `backupHealth.dataSource.${source}`, { defaultValue: source }))
  .join(', ');
const rowName = (row: BackupHealthRow, t: T) =>
  isSaas(row) ? t('backupHealth.workloadBackup', { workload: dataSourcesText(row, t) || row.name }) : row.name;
const sourceText = (row: BackupHealthRow, t: T) =>
  row.source === 'breeze' ? t('backupHealth.sourceBreeze') : (row.providerLabel ?? row.providerKey ?? '');
const typeText = (row: BackupHealthRow, t: T) =>
  isSaas(row) ? t('backupHealth.saas') : t(/* i18n-dynamic */ `backupHealth.osType.${row.osType}`, { defaultValue: row.osType });
const verifiedText = (row: BackupHealthRow, t: T) =>
  t(/* i18n-dynamic */ `backupHealth.verifiedBootable.${verifiedBootableState(row)}`);
const timeOf = (value: string | null | undefined) => (value ? Date.parse(value) || null : null);

/** The worst first, and rows of one severity by their status. */
const HEALTH_RANK: Record<BackupHealth, number> = { critical: 0, warning: 1, unknown: 2, healthy: 3 };
function statusOrder(row: BackupHealthRow, t: T): string {
  const status = row.seed
    ? t('seedSeries.title')
    : t(/* i18n-dynamic */ `backupHealth.status.${isOverdueBackup(row) ? 'overdue' : row.status}`, { defaultValue: row.status });
  return `${HEALTH_RANK[row.health]} ${status}`;
}

const dayOf = (value: string) => formatDateTime(value, { fallback: '', month: 'short', day: 'numeric', year: 'numeric' });

function DeviceName({ row }: { row: BackupHealthRow }) {
  const { t } = useTranslation('backup');
  const name = rowName(row, t);
  const deviceId = linkedDevice(row);
  const otherName = row.computerName && row.computerName.toLowerCase() !== row.name.toLowerCase() ? row.computerName : null;
  return (
    <div className="flex min-w-0 items-start gap-2">
      <span
        data-testid={`backup-health-dot-${row.key}`}
        title={isFirstBackupInProgress(row)
          ? t('backupHealth.status.firstBackupRunning')
          : t(/* i18n-dynamic */ `backupHealth.health.${row.health}`)}
        className={cn('mt-2 h-2.5 w-2.5 shrink-0 rounded-full', HEALTH_DOT_CLASS[row.health])}
      />
      <div className="min-w-0">
        {deviceId ? (
          <EntityLink kind="device" id={deviceId} name={name} className="font-medium" testId={`backup-health-device-link-${row.key}`} />
        ) : (
          // Takes the focus the link of another row has, so the list's one tab stop and its arrow keys work
          // from a row without a link. The table gives it the tab stop; in a phone card it stays out of it.
          <span tabIndex={-1} data-testid={`backup-health-name-${row.key}`} className="font-medium text-foreground">{name}</span>
        )}
        {otherName && (
          <div className="truncate text-xs text-muted-foreground" title={`${t('backupHealth.table.computerName')}: ${otherName}`}>
            {otherName}
          </div>
        )}
        {deviceId && (
          <div className="text-xs">
            <a
              href={entityHref('device', deviceId, 'backup')}
              onClick={(event) => claimSamePageHashClick(event)}
              aria-label={t('backupHealth.backupTabOf', { device: name })}
              className={cn(ENTITY_LINK_CLASS, 'text-muted-foreground')}
            >
              {t('backupHealth.backupTab')}
            </a>
          </div>
        )}
      </div>
    </div>
  );
}

function columnsOf(t: T): ListColumn<BackupHealthRow>[] {
  return [
    {
      id: 'device', sortKey: 'device', label: t('backupHealth.table.device'), locked: true, card: 'title',
      exportValue: (row) => rowName(row, t),
      cell: (row) => <DeviceName row={row} />,
    },
    {
      id: 'status', sortKey: 'status', label: t('common:labels.status'),
      exportValue: (row) => statusOrder(row, t),
      cell: (row) => (
        <div data-testid={`backup-health-status-${row.key}`} className="text-muted-foreground">
          <BackupStatusLabel row={row} />
          {row.largeBackupInParts && (
            <span data-testid={`backup-health-parts-${row.key}`} className={cn('block text-xs', row.largeBackupStalled && 'text-destructive-ink')}>
              {row.largeBackupStalled ? t('parts.stalled') : t('parts.title')}
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'lastSuccess', sortKey: 'lastSuccess', label: t('backupHealth.recencyTitle'),
      exportValue: (row) => timeOf(row.lastSuccessAt),
      cell: (row) => (row.lastSuccessAt ? (
        <span className="text-muted-foreground">
          {formatDateTime(row.lastSuccessAt, { fallback: '', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
        </span>
      ) : <span className="text-muted-foreground">{t('backupHealth.recency.never')}</span>),
    },
    {
      id: 'organization', sortKey: 'organization', label: t('common:labels.organization'),
      available: (ctx) => ctx.scope === 'all',
      exportValue: (row) => row.orgName || null,
      cell: (row) => <EntityLink kind="org" id={row.orgId} name={row.orgName} tone="muted" />,
    },
    {
      id: 'source', sortKey: 'source', label: t('backupHealth.table.source'),
      exportValue: (row) => sourceText(row, t) || null,
      cell: (row) => (
        <span data-testid={`backup-health-source-${row.key}`} className="inline-block rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
          {sourceText(row, t)}
        </span>
      ),
    },
    {
      id: 'type', sortKey: 'type', label: t('common:labels.type'),
      exportValue: (row) => typeText(row, t),
      cell: (row) => <span data-testid={`backup-health-type-${row.key}`} className="text-muted-foreground">{typeText(row, t)}</span>,
    },
    {
      id: 'dataSources', sortKey: 'dataSources', label: t('backupHealth.table.dataSources'),
      exportValue: (row) => dataSourcesText(row, t) || null,
      cell: (row) => (
        <span data-testid={`backup-health-data-sources-${row.key}`} className="text-muted-foreground">
          {dataSourcesText(row, t) || <MissingValue reason="notReported" />}
        </span>
      ),
    },
    {
      id: 'selected', sortKey: 'selected', label: t('backupHealth.table.selected'), align: 'right',
      exportValue: (row) => row.selectedBytes,
      cell: (row) => (row.selectedBytes == null ? <MissingValue reason="notReported" /> : <span className="whitespace-nowrap">{formatBytes(row.selectedBytes)}</span>),
    },
    {
      id: 'used', sortKey: 'used', label: t('backupHealth.table.used'), align: 'right',
      exportValue: (row) => row.usedBytes,
      cell: (row) => (row.usedBytes == null ? <MissingValue reason="notReported" /> : <span className="whitespace-nowrap">{formatBytes(row.usedBytes)}</span>),
    },
    { id: 'history', label: t('backupHealth.table.history'), cell: (row) => <HistoryBar row={row} /> },
    {
      id: 'errors', sortKey: 'errors', label: t('backupHealth.table.errors'), align: 'right',
      exportValue: (row) => row.errorsCount,
      cell: (row) => formatNumber(row.errorsCount),
    },
    {
      id: 'verifiedBootable', sortKey: 'verifiedBootable', label: t('backupHealth.table.verifiedBootable'),
      exportValue: (row) => (verifiedBootableState(row) === 'not_applicable' ? null : verifiedText(row, t)),
      cell: (row) => {
        const state = verifiedBootableState(row);
        return (
          <div data-testid={`backup-health-verified-${row.key}`} className="text-muted-foreground">
            {verifiedText(row, t)}
            {(state === 'passed' || state === 'failed') && row.verifiedBootableAt && (
              <div className="text-xs">{dayOf(row.verifiedBootableAt)}</div>
            )}
          </div>
        );
      },
    },
    {
      id: 'lastTestRestore', sortKey: 'lastTestRestore', label: t('backupHealth.table.lastTestRestore'),
      exportValue: (row) => (row.source === 'breeze' ? timeOf(row.lastTestRestoreAt) : null),
      cell: (row) => (
        <div data-testid={`backup-health-test-restore-${row.key}`} className="text-muted-foreground">
          {row.source !== 'breeze' ? <MissingValue reason="notApplicable" /> : !row.lastTestRestoreAt ? t('backupHealth.testRestore.never') : (
            <>
              {t(/* i18n-dynamic */ `backupHealth.testRestore.${row.lastTestRestoreStatus ?? 'unknown'}`, { defaultValue: row.lastTestRestoreStatus ?? '' })}
              <div className="text-xs">{dayOf(row.lastTestRestoreAt)}</div>
            </>
          )}
        </div>
      ),
    },
    {
      id: 'agent', sortKey: 'agent', label: t('backupHealth.table.agent'),
      exportValue: (row) => (row.agentOnline == null ? null : row.agentOnline ? 1 : 0),
      cell: (row) => (row.agentOnline == null ? <MissingValue reason="notApplicable" /> : (
        <span className="text-muted-foreground">{row.agentOnline ? t('common:states.online') : t('common:states.offline')}</span>
      )),
    },
  ];
}

const getRowId = (row: BackupHealthRow) => row.key;
const HASH = { hashPrefix: HEALTH_HASH_PREFIX };
const sortInAddress = () => parseListHash(window.location.hash, HASH).sort;

/**
 * The column a kept order applies to since the last page arrived, or null. The rows then
 * change places without a click on a header, so the list says why until the order changes.
 */
function useAppliedOrder(complete: boolean, loading: boolean, narrowKey: string | undefined): string | null {
  const [applied, setApplied] = useState<{ sort: string; column: string; of: string | undefined } | null>(null);
  const partOf = useRef<{ key: string | undefined } | null>(null);
  // Runs after the list's own effects: the address names the order shown.
  useEffect(() => {
    if (!complete) {
      partOf.current = { key: narrowKey };
      setApplied(null);
      return;
    }
    if (loading) return;
    const wasPart = partOf.current?.key === narrowKey && partOf.current !== null;
    partOf.current = null;
    const sort = wasPart ? sortInAddress() : null;
    if (sort) setApplied({ sort: JSON.stringify(sort), column: sort.key, of: narrowKey });
  }, [complete, loading, narrowKey]);
  useEffect(() => {
    if (!applied) return undefined;
    const check = () => {
      if (JSON.stringify(sortInAddress()) !== applied.sort) setApplied(null);
    };
    window.addEventListener(URL_CHANGE_EVENT, check);
    window.addEventListener('hashchange', check);
    return () => {
      window.removeEventListener(URL_CHANGE_EVENT, check);
      window.removeEventListener('hashchange', check);
    };
  }, [applied]);
  return applied && applied.of === narrowKey ? applied.column : null;
}

/**
 * One row for each backup, not for each device: a device that Breeze and a
 * provider both back up has two, and a provider reports machines and cloud
 * accounts that are no Breeze device. So it is not a `DeviceListView`. Rows can
 * be ticked by whoever may start a backup; the other rows say why none starts.
 */
export default function BackupHealthDeviceTable({ rows, complete = true, serverOrder = false, loading = false, failed = false, onRetry, narrowKey, onStarted }: {
  /** Every row that is loaded; the list sorts and pages these. */
  rows: BackupHealthRow[];
  /** False while the server has more rows: an order of a part would put the wrong row first, so none is offered. */
  complete?: boolean;
  /** The server sorts: the rows stand in the order that the address names, whatever part of them is loaded. */
  serverOrder?: boolean;
  loading?: boolean;
  /** The read failed and there is no row to show. */
  failed?: boolean;
  onRetry?: () => void;
  /** What the rows are narrowed to: a change starts at the first page. */
  narrowKey?: string;
  /** A backup of a row started, or may have. */
  onStarted?: () => void;
}) {
  const { t } = useTranslation('backup');
  const columns = useMemo(() => {
    const all = columnsOf(t);
    // Without a value to sort by the list keeps the order of the rows, which is the server's.
    if (serverOrder) return all.map((column) => ({ ...column, exportValue: undefined }));
    return complete ? all : all.map((column) => (
      column.sortKey ? { ...column, sortKey: undefined, sortDisabledReason: t('backupHealth.sortNeedsAll') } : column
    ));
  }, [t, complete, serverOrder]);
  const appliedOrder = useAppliedOrder(complete, loading, narrowKey);
  // Only where the browser sorts do the rows change places by themselves.
  const orderedBy = serverOrder ? null : appliedOrder;
  const defaultColumns = useMemo(() => columns.map((column) => column.id), [columns]);
  const nameOf = useCallback((row: BackupHealthRow) => rowName(row, t), [t]);
  const { page, order } = useHealthAddress();
  const { actions, selectable, selectionKey, extra } = useBackupHealthActions({
    rows, nameOf, // Another order brings other rows, where the server sorts: a tick would be on a row that is out of sight.
    viewKey: `${narrowKey ?? ''}:${page}:${serverOrder ? order : ''}`,
    onStarted,
  });

  return (
    <>
      <p role="status" className={orderedBy ? 'text-sm text-muted-foreground' : 'sr-only'}>
        {orderedBy && (
          <span data-testid="backup-health-order-applied">
            {t('backupHealth.orderApplied', { column: columns.find((column) => column.sortKey === orderedBy)?.label ?? orderedBy })}
          </span>
        )}
      </p>
      {extra}
      <ObjectList<BackupHealthRow>
        listId="backup-health"
        hashPrefix={HEALTH_HASH_PREFIX}
        label={t('backupHealth.title')}
        object={t('backupHealth.object')}
        columns={columns}
        defaultColumns={defaultColumns}
        source={{ kind: 'static', rows, loading, error: failed ? { kind: 'network', message: '' } : null, onRetry }}
        getRowId={getRowId}
        getRowLabel={nameOf}
        rowSelection={selectable}
        allMatching={false}
        selectionKey={selectionKey}
        actions={actions}
        sortAllowed={() => complete || serverOrder}
        narrowKey={narrowKey}
        states={{
          empty: <EmptyState title={t('backupHealth.empty')} testId="backup-health-empty" />,
          error: <ErrorState title={t('backupHealth.error')} onRetry={onRetry} busy={loading} testId="backup-health-error" />,
        }}
        testId="backup-health"
      />
    </>
  );
}
