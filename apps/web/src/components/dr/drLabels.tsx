import type { JSX } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatMinutes } from '@/lib/timeFormat';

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

/** A status or type this page does not know is shown as the server names it. */
export const drStatusLabel = (t: T, status: string): string =>
  STATUS_KEYS[status] ? t(/* i18n-dynamic */ STATUS_KEYS[status]) : status;
export const drTypeLabel = (t: T, type: string): string =>
  TYPE_KEYS[type] ? t(/* i18n-dynamic */ TYPE_KEYS[type]) : type;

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
    fallback: '-', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

/** How long a run took, or has been under way. */
export function formatDrDuration(startedAt: string | null, completedAt: string | null): string {
  if (!startedAt) return '-';
  const end = completedAt ? Date.parse(completedAt) : Date.now();
  return formatMinutes(Math.round((end - Date.parse(startedAt)) / 60000));
}
