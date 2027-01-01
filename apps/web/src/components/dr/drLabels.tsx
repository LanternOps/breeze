import type { JSX } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { MissingValue } from '../shared/states';
import { isActiveExecution } from './drExecutionProgress';

export const PLAN_STATUSES = ['draft', 'active', 'archived'] as const;
export const EXECUTION_STATUSES = ['pending', 'running', 'completed', 'failed', 'aborted'] as const;

const STATUS_KEYS: Record<string, string> = {
  draft: 'dRPlanEditor.draft',
  active: 'dRPlanEditor.active',
  archived: 'dRPlanEditor.archived',
  pending: 'dRExecutionView.progress.pending',
  running: 'dRExecutionView.progress.running',
  completed: 'dRExecutionView.progress.completed',
  failed: 'dRExecutionView.progress.failed',
  aborted: 'dRExecutionView.aborted',
};
const TYPE_KEYS: Record<string, string> = {
  rehearsal: 'dRDashboard.typeRehearsal',
  failover: 'dRDashboard.typeFailover',
  failback: 'dRDashboard.typeFailback',
};

const STATUS_TONES: Record<string, string> = {
  active: 'bg-success/10 text-success',
  completed: 'bg-success/10 text-success',
  pending: 'bg-primary/10 text-primary',
  running: 'bg-primary/10 text-primary',
  failed: 'bg-destructive/10 text-destructive',
  // Somebody stopped it: worth a look, but nothing broke.
  aborted: 'bg-warning/10 text-warning-strong',
};

type T = TFunction<'backup'>;

/** The word for a status or type; one this page does not know is called unknown, with the server's word. */
const wordFor = (t: T, keys: Record<string, string>, word: string): string =>
  (Object.hasOwn(keys, word) ? t(/* i18n-dynamic */ keys[word]!) : t('dRDashboard.unknownWord', { word }));
export const drStatusLabel = (t: T, status: string): string => wordFor(t, STATUS_KEYS, status);
export const drTypeLabel = (t: T, type: string): string => wordFor(t, TYPE_KEYS, type);

export function DrStatusChip({ status, testId }: { status: string; testId?: string }): JSX.Element {
  const { t } = useTranslation('backup');
  return (
    <span
      data-testid={testId}
      className={cn(
        'inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium',
        STATUS_TONES[status] ?? 'bg-muted text-muted-foreground',
      )}
    >
      {status === 'running' && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
      {drStatusLabel(t, status)}
    </span>
  );
}

// #6496: `formatDateTime` with no style options falls back to the short numeric
// date of the runtime, not the app's own long format.
export function formatDrDate(value: string | null): string {
  return formatDateTime(value, {
    fallback: '', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

export function DrDate({ value }: { value: string | null }): JSX.Element {
  const text = formatDrDate(value);
  return text ? <span className="whitespace-nowrap">{text}</span> : <MissingValue reason="notReported" />;
}

const unit = (value: number, name: 'hour' | 'minute') => formatNumber(value, { style: 'unit', unit: name, unitDisplay: 'short' });

/** Whole minutes in the language of the page: "45 min", "1 hr 30 min". */
export function formatDrMinutes(minutes: number): string {
  const whole = Math.max(0, Math.round(minutes));
  const [hours, rest] = [Math.floor(whole / 60), whole % 60];
  if (hours === 0) return unit(rest, 'minute');
  return rest === 0 ? unit(hours, 'hour') : `${unit(hours, 'hour')} ${unit(rest, 'minute')}`;
}

export function DrMinutes({ value }: { value: number | null | undefined }): JSX.Element {
  return value == null ? <MissingValue reason="notReported" /> : <span className="whitespace-nowrap">{formatDrMinutes(value)}</span>;
}

/** How many minutes a run took, or has been under way; null for one that has not begun. */
export function drMinutesTaken(startedAt: string | null, completedAt: string | null): number | null {
  if (!startedAt) return null;
  const minutes = Math.round(((completedAt ? Date.parse(completedAt) : Date.now()) - Date.parse(startedAt)) / 60000);
  return Number.isFinite(minutes) ? Math.max(0, minutes) : null;
}

type Run = { status: string; startedAt: string | null; completedAt: string | null };

/** A time of a run. One that cannot be there yet is not called missing. A waiting run has no end to speak of. */
export function DrRunTime({ run, of }: { run: Run; of: 'start' | 'end' | 'duration' }): JSX.Element {
  const { t } = useTranslation('backup');
  if (run.status === 'pending' && !run.startedAt) return <span>{t('dRExecutionView.notStartedYet')}</span>;
  if (of === 'end' && !run.completedAt && isActiveExecution(run.status)) return <span>{t('dRExecutionView.stillRunning')}</span>;
  if (of === 'duration') return <DrMinutes value={drMinutesTaken(run.startedAt, run.completedAt)} />;
  return <DrDate value={of === 'start' ? run.startedAt : run.completedAt} />;
}
