import { useMemo } from 'react';
import type { TFunction } from 'i18next';
import { AlertTriangle, CheckCircle2, Clock, Loader2, XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { ObjectList, type ListColumn } from '../shared/list';
import { MissingValue } from '../shared/states/MissingValue';
import { BackupErrorDetail } from './BackupErrorDetail';
import { formatBytes } from './backupDashboardHelpers';
import '../../lib/i18n';

export type VerificationType = 'integrity' | 'test_restore';
export type VerificationStatus = 'pending' | 'running' | 'passed' | 'failed' | 'partial';

export type Verification = {
  id: string;
  deviceId: string;
  verificationType: VerificationType;
  status: VerificationStatus;
  startedAt: string;
  completedAt?: string | null;
  restoreTimeSeconds?: number | null;
  filesVerified: number;
  filesChecked?: number;
  filesFailed: number;
  sizeBytes?: number | null;
  details?: Record<string, unknown> | null;
};

const STATUS_CONFIG: Record<VerificationStatus, { icon: typeof CheckCircle2; color: string }> = {
  pending: { icon: Clock, color: 'text-warning-ink' },
  running: { icon: Loader2, color: 'text-primary' },
  passed: { icon: CheckCircle2, color: 'text-success-ink' },
  failed: { icon: XCircle, color: 'text-destructive' },
  partial: { icon: AlertTriangle, color: 'text-warning-ink' },
};
const COLUMN_IDS = ['type', 'status', 'started', 'duration', 'filesOk', 'filesFailed', 'size'];

const statusOf = (check: Verification): VerificationStatus => (STATUS_CONFIG[check.status] ? check.status : 'failed');
const reasonOf = (check: Verification) => (typeof check.details?.reason === 'string' ? check.details.reason.trim() : '') || null;

function secondsOf(check: Verification): number | null {
  if (check.restoreTimeSeconds != null) return check.restoreTimeSeconds;
  if (!check.completedAt) return null;
  return Math.round((new Date(check.completedAt).getTime() - new Date(check.startedAt).getTime()) / 1000);
}

function formatSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** `limitText` when older checks are missing: an order of a part would put the wrong check first. */
function columnsOf(t: TFunction<'backup'>, limitText: string | null, timezone: string | null | undefined): ListColumn<Verification>[] {
  const sortable = (key: string) => (limitText ? { sortDisabledReason: limitText } : { sortKey: key });
  const typeOf = (check: Verification) =>
    t(/* i18n-dynamic */ `verificationTypes.${check.verificationType}`, { defaultValue: check.verificationType.replace(/_/g, ' ') });
  const statusText = (check: Verification) => t(/* i18n-dynamic */ `recordStatus.${statusOf(check)}`);
  return [
    { id: 'type', label: t('backupVerificationTab.type'), ...sortable('type'), locked: true, card: 'title', exportValue: typeOf, cell: typeOf },
    {
      id: 'status', label: t('backupVerificationTab.status'), ...sortable('status'), exportValue: statusText,
      cell: (check) => {
        const { icon: Icon, color } = STATUS_CONFIG[statusOf(check)];
        const reason = check.status === 'failed' || check.status === 'partial' ? reasonOf(check) : null;
        return (
          <>
            <span className={cn('inline-flex items-center gap-1', color)}>
              <Icon className={cn('h-3.5 w-3.5', check.status === 'running' && 'animate-spin')} aria-hidden="true" />
              {statusText(check)}
            </span>
            {Boolean(check.details?.simulated) && (
              <span className="ml-1 inline-flex items-center rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                {t('backupVerificationTab.simulated')}
              </span>
            )}
            {reason && <p className="mt-1 max-w-md break-words text-xs text-muted-foreground">{reason}</p>}
            <BackupErrorDetail detail={check.details?.errorDetail} />
          </>
        );
      },
    },
    {
      id: 'started', label: t('backupVerificationTab.started'), ...sortable('started'),
      exportValue: (check) => Date.parse(check.startedAt) || null, cell: (check) => formatDateTime(check.startedAt, {
        month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit',
        // Other times on the page are in the zone of the device: this one names its own.
        timeZone: timezone ?? undefined, timeZoneName: 'short',
      }),
    },
    {
      id: 'duration', label: t('backupVerificationTab.duration'), ...sortable('duration'), align: 'right', exportValue: secondsOf,
      cell: (check) => {
        const seconds = secondsOf(check);
        return seconds === null ? <MissingValue reason="notReported" /> : formatSeconds(seconds);
      },
    },
    {
      id: 'filesOk', label: t('backupVerificationTab.filesOk'), ...sortable('filesOk'), align: 'right',
      exportValue: (check) => check.filesVerified,
      cell: (check) => (check.status === 'running'
        ? t('deviceBackupTab.activeJobs.checked', { done: formatNumber(check.filesChecked ?? check.filesVerified) })
        : <span className="text-success-ink">{formatNumber(check.filesVerified)}</span>),
    },
    {
      id: 'filesFailed', label: t('backupVerificationTab.filesFailed'), ...sortable('filesFailed'), align: 'right',
      exportValue: (check) => check.filesFailed, cell: (check) => <span className="text-destructive">{formatNumber(check.filesFailed)}</span>,
    },
    {
      id: 'size', label: t('backupVerificationTab.size'), ...sortable('size'), align: 'right', exportValue: (check) => check.sizeBytes ?? null,
      cell: (check) => (check.sizeBytes == null ? <MissingValue reason="notReported" /> : formatBytes(check.sizeBytes, '-')),
    },
  ];
}

/** The checks of one device, newest first as the server sends them. */
export default function VerificationHistoryList({ verifications, limit, timezone }: {
  verifications: Verification[];
  /** The most checks shown; more rows than that mean that there are older ones. */
  limit: number;
  /** The zone of the other times on the page; without it, the zone of the browser. */
  timezone?: string | null;
}) {
  const { t } = useTranslation('backup');
  const limitText = verifications.length > limit ? t('backupVerificationTab.historyLimit', { count: limit }) : null;
  const rows = useMemo(() => verifications.slice(0, limit), [verifications, limit]);
  const columns = useMemo(() => columnsOf(t, limitText, timezone), [t, limitText, timezone]);
  return (
    <>
      <ObjectList<Verification>
        listId="backup-device-verifications"
        hashPrefix="checks"
        label={t('backupVerificationTab.verificationHistory')}
        object={t('backupVerificationTab.checks')}
        columns={columns}
        defaultColumns={COLUMN_IDS}
        source={{ kind: 'static', rows }}
        getRowId={(check) => check.id}
        rowSelection={false}
        sortAllowed={() => limitText === null}
        testId="device-verifications"
      />
      {limitText && <p className="mt-3 text-xs text-muted-foreground" data-testid="verification-history-limit">{limitText}</p>}
    </>
  );
}
