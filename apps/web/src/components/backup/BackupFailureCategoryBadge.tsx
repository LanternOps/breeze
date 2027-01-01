import { useTranslation } from 'react-i18next';
import type { BackupFailureCategory, BackupFailureCause } from '@breeze/shared';
import { cn } from '@/lib/utils';
import '../../lib/i18n';

const TROUBLESHOOTING_URL = 'https://docs.breezermm.com/backup/troubleshooting/#reading-a-failed-backups-category';

// Not an alarm in itself: a cancel is a choice, and unreadable files leave a
// restorable run, so neither wears the red of a run that produced nothing.
// `skipped` is a display-only presentation of a cancelled job (see
// isSkippedBackupMessage): the run never started and nothing failed.
type DisplayCategory = BackupFailureCategory | 'skipped';

const CATEGORY_TONE: Record<DisplayCategory, string> = {
  device_offline: 'border-destructive/30 bg-destructive/10 text-destructive-ink',
  timeout: 'border-destructive/30 bg-destructive/10 text-destructive-ink',
  storage: 'border-destructive/30 bg-destructive/10 text-destructive-ink',
  staging_volume_low: 'border-destructive/30 bg-destructive/10 text-destructive-ink',
  device_disk_low: 'border-destructive/30 bg-destructive/10 text-destructive-ink',
  agent: 'border-destructive/30 bg-destructive/10 text-destructive-ink',
  configuration: 'border-destructive/30 bg-destructive/10 text-destructive-ink',
  source_access: 'border-warning/40 bg-warning/10 text-warning-ink',
  cancelled: 'border-border bg-muted text-muted-foreground',
  skipped: 'border-border bg-muted text-muted-foreground',
  unknown: 'border-destructive/30 bg-destructive/10 text-destructive-ink',
};

// Causes whose own name replaces the category's on the badge, and in which
// category. #13804: a run ended by the agent's own update is a cancel, but
// "Cancelled" reads as if someone stopped it. A lost shadow copy stops the whole
// run, but "Files could not be read" reads as if single files were locked.
const CAUSES_WITH_LABEL: Partial<Record<BackupFailureCause, DisplayCategory>> = {
  agent_restarted: 'cancelled',
  shadow_copy_lost: 'source_access',
};

/** The muted "what this means and where to read more" lines under a category. */
export function BackupFailureCategoryHint({
  category,
  cause,
  hint,
  className,
}: {
  category: DisplayCategory;
  /** #11768: the finer cause, when the API knows one; its hint replaces the category's. */
  cause?: BackupFailureCause | null;
  /** Replaces both, for a finding that is not one cause. */
  hint?: string;
  className?: string;
}) {
  const { t } = useTranslation('backup');
  return (
    <p className={cn('text-xs text-muted-foreground', className)}>
      {hint ?? (cause
        ? t(/* i18n-dynamic */ `failureCause.${cause}.hint`)
        : t(/* i18n-dynamic */ `failureCategory.${category}.hint`))}{' '}
      <a href={TROUBLESHOOTING_URL} target="_blank" rel="noopener noreferrer" className="underline">
        {t('failureCategory.troubleshootingLink')}
      </a>
    </p>
  );
}

// #11027: the plain-language reason next to a job's raw error text. The category
// comes from the API, so it is absent on an older API during a rolling deploy.
export default function BackupFailureCategoryBadge({
  category,
  cause,
  skipped = false,
  showHint = false,
}: {
  category: BackupFailureCategory | null | undefined;
  cause?: BackupFailureCause | null;
  /** A cancelled job that was skipped, not stopped: neutral "Skipped" instead of "Cancelled". */
  skipped?: boolean;
  showHint?: boolean;
}) {
  const { t } = useTranslation('backup');
  if (!category) return null;
  const isSkipped = skipped && category === 'cancelled';
  const display: DisplayCategory = isSkipped ? 'skipped' : category;
  const hint = cause && !isSkipped
    ? t(/* i18n-dynamic */ `failureCause.${cause}.hint`)
    : t(/* i18n-dynamic */ `failureCategory.${display}.hint`);
  const label = cause && CAUSES_WITH_LABEL[cause] === display
    ? t(/* i18n-dynamic */ `failureCause.${cause}.label`)
    : t(/* i18n-dynamic */ `failureCategory.${display}.label`);

  const badge = (
    <span
      data-testid="backup-failure-category"
      data-category={display}
      data-cause={cause ?? undefined}
      title={hint}
      className={cn(
        'inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium',
        CATEGORY_TONE[display],
      )}
    >
      {label}
    </span>
  );
  if (!showHint) return badge;

  return (
    <div>
      {badge}
      <BackupFailureCategoryHint category={display} cause={isSkipped ? null : cause} className="mt-1" />
    </div>
  );
}
