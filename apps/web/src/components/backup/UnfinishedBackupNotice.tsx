import { AlertTriangle, ChevronRight, Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { BackupFinishForecast } from '@breeze/shared';
import { formatNumber } from '@/lib/i18n/format';
import { cn } from '@/lib/utils';
import '../../lib/i18n';

/** What the API says of a backup that cannot finish in time. Both are absent on an older API. */
export type UnfinishedBackupFields = {
  /** The earlier unfinished backup was too old to continue, so this run began again. */
  startedOver?: boolean;
  /** This interrupted backup needs clearly more time than the runs that can continue it have. */
  finishForecast?: BackupFinishForecast;
};

const DAY = 24;

/** Days from two days on. `round` keeps the time that is left from being rounded up. */
function duration(hours: number, round: (value: number) => number): string {
  const [value, unit] = hours < 2 * DAY ? [hours, 'hour'] : [round(hours / DAY), 'day'];
  return formatNumber(value, { style: 'unit', unit, unitDisplay: 'long' });
}

export const hasUnfinishedNotice = (job: UnfinishedBackupFields): boolean => Boolean(job.startedOver || job.finishForecast);

const FINISHED: readonly string[] = ['completed', 'completed_with_errors', 'partial'];

const TONES = {
  warning: { icon: AlertTriangle, ink: 'text-warning-ink', box: 'border-warning/40 bg-warning/10' },
  neutral: { icon: Info, ink: 'text-muted-foreground', box: 'bg-muted/40' },
} as const;

/**
 * `text` is the whole notice. `label` is for a cell whose record shows the
 * whole notice in its details: a label, with the text on hover. `disclosure`
 * is for a cell without such details: the label opens the text.
 */
export default function UnfinishedBackupNotice({ job, variant = 'text', className }: {
  job: UnfinishedBackupFields & { status: string };
  variant?: 'text' | 'label' | 'disclosure';
  className?: string;
}) {
  const { t } = useTranslation('backup');
  const { startedOver, finishForecast } = job;
  // Once it has finished, that it began again is only a fact.
  const finished = FINISHED.includes(job.status);
  const fact = t('unfinishedBackup.startedOver');
  const notices = [
    startedOver && {
      tone: finished ? 'neutral' as const : 'warning' as const,
      label: t('unfinishedBackup.startedOverLabel'),
      text: finished ? fact : `${fact} ${t('unfinishedBackup.startedOverHelp', { button: t('deviceBackupTab.runBackupNow') })}`,
    },
    finishForecast && {
      tone: 'warning' as const,
      label: t('unfinishedBackup.willNotFinishLabel'),
      text: t('unfinishedBackup.willNotFinish', {
        need: duration(finishForecast.needHours, Math.round),
        left: duration(finishForecast.leftHours, Math.floor),
      }),
    },
  ].filter((notice) => !!notice);

  return (
    <>
      {notices.map(({ tone, label, text }) => {
        const { icon: Icon, ink, box } = TONES[tone];
        const short = (
          <>
            <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {label}
          </>
        );
        const shortClass = cn('inline-flex items-center gap-1 text-xs font-medium', ink);
        if (variant === 'label') {
          return (
            <span key={label} data-testid="unfinished-backup-label" data-tone={tone} title={text} className={cn(shortClass, className)}>
              {short}
            </span>
          );
        }
        if (variant === 'disclosure') {
          return (
            <details key={label} className={cn('group text-xs', className)}>
              <summary
                data-testid="unfinished-backup-label"
                data-tone={tone}
                className={cn(shortClass, 'flex w-fit cursor-pointer list-none hover:underline [&::-webkit-details-marker]:hidden')}
              >
                <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" aria-hidden="true" />
                {short}
              </summary>
              <p className="mt-1 max-w-xl whitespace-normal break-words text-muted-foreground">{text}</p>
            </details>
          );
        }
        return (
          <p
            key={label}
            data-testid="unfinished-backup-notice"
            data-tone={tone}
            className={cn('flex items-start gap-2 rounded-md border px-3 py-2 text-sm', box, ink, className)}
          >
            <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{text}</span>
          </p>
        );
      })}
    </>
  );
}
