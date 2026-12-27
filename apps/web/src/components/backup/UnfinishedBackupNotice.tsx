import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { BackupFinishForecast } from '@breeze/shared';
import { formatNumber } from '@/lib/i18n/format';
import { cn } from '@/lib/utils';
import '../../lib/i18n';

/** What the API says of a backup that cannot finish in time. Both are absent on an older API. */
export type UnfinishedBackupFields = {
  /** The earlier unfinished backup was too old to continue, so this run began again. */
  startedOver?: boolean;
  /** This interrupted backup needs clearly more time than it has. */
  finishForecast?: BackupFinishForecast;
};

const DAY = 24;

/** Days from two days on. `round` keeps the time that is left from being rounded up. */
function duration(hours: number, round: (value: number) => number): string {
  const [value, unit] = hours < 2 * DAY ? [hours, 'hour'] : [round(hours / DAY), 'day'];
  return formatNumber(value, { style: 'unit', unit, unitDisplay: 'long' });
}

export const hasUnfinishedNotice = (job: UnfinishedBackupFields): boolean => Boolean(job.startedOver || job.finishForecast);

/** `short` is for a table cell: a label, with the whole text on hover. */
export default function UnfinishedBackupNotice({ job, short, className }: {
  job: UnfinishedBackupFields;
  short?: boolean;
  className?: string;
}) {
  const { t } = useTranslation('backup');
  const { startedOver, finishForecast } = job;
  const notices = [
    startedOver && { label: t('unfinishedBackup.startedOverLabel'), text: t('unfinishedBackup.startedOver') },
    finishForecast && {
      label: t('unfinishedBackup.willNotFinishLabel'),
      text: t('unfinishedBackup.willNotFinish', {
        need: duration(finishForecast.needHours, Math.round),
        left: duration(finishForecast.leftHours, Math.floor),
      }),
    },
  ].filter((notice) => !!notice);

  return (
    <>
      {notices.map(({ label, text }) => short ? (
        <span
          key={label}
          data-testid="unfinished-backup-label"
          title={text}
          className={cn('inline-flex items-center gap-1 text-xs font-medium text-warning-ink', className)}
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {label}
        </span>
      ) : (
        <p
          key={label}
          data-testid="unfinished-backup-notice"
          className={cn('flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink', className)}
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{text}</span>
        </p>
      ))}
    </>
  );
}
