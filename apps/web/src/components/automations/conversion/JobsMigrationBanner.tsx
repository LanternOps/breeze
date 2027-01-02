import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ArrowRightLeft } from 'lucide-react';
import { ActionError } from '@/lib/runAction';
import { showToast } from '../../shared/Toast';
import { countOf, createConversionsBulk } from './conversionApi';

/**
 * The R1 Jobs banner (#5221 W06, plan Decision 10): "Jobs are moving to Flows."
 * Jobs can still be created and edited here (#12310), and the body says so.
 * With write access it offers "Start shadow for all convertible" for the
 * selected organization — shadow conversions only, never a switch (Decision 2).
 * R2/R3 copy belongs to the release-gated follow-up (#10336).
 */
export function JobsMigrationBanner({
  canWrite,
  orgId,
  onConverted,
}: {
  canWrite: boolean;
  /** The selected organization; omitted for an org-scoped user (the server resolves theirs). */
  orgId?: string | null;
  onConverted: () => void;
}) {
  const { t } = useTranslation('flows');
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState<{ created: number; skipped: number; failed: number; notAttempted: number } | null>(null);

  const convertAll = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await createConversionsBulk({ ownerScope: 'organization', ...(orgId ? { orgId } : {}) });
      const failed = countOf(r.failed);
      setSummary({ created: r.created, skipped: countOf(r.skipped), failed, notAttempted: r.notAttempted ?? 0 });
      if (failed > 0) showToast({ type: 'error', message: t('jobs.migration.bulkFailedJobs', { count: failed }) });
      onConverted();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('conversion.errors.bulkFailed') });
      // Jobs commit one by one: a request that failed may still have converted some.
      onConverted();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="status"
      data-testid="jobs-migration-banner"
      className="flex flex-col gap-3 rounded-lg border border-primary/30 bg-primary/5 p-4 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex items-start gap-3">
        <ArrowRightLeft className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
        <div>
          <p className="text-sm font-semibold">{t('jobs.migration.banner.r1')}</p>
          <p className="text-sm text-muted-foreground">{t('jobs.migration.banner.r1Body')}</p>
          {summary && (
            <p className="mt-1 text-sm" data-testid="jobs-migration-summary">
              {t('jobs.migration.bulkSummary', { created: summary.created, skipped: summary.skipped })}
            </p>
          )}
          {summary && summary.failed > 0 && (
            <p className="mt-1 text-sm text-destructive" data-testid="jobs-migration-failed">
              {t('jobs.migration.bulkFailedJobs', { count: summary.failed })}
            </p>
          )}
          {summary && summary.notAttempted > 0 && (
            <p className="mt-1 text-sm text-destructive" data-testid="jobs-migration-not-attempted">
              {t('jobs.migration.bulkNotAttempted', { count: summary.notAttempted })}
            </p>
          )}
        </div>
      </div>
      {canWrite && (
        <button
          type="button"
          data-testid="jobs-migration-convert-all"
          disabled={busy}
          onClick={convertAll}
          className="min-h-9 shrink-0 rounded-md border bg-background px-3 py-1 text-sm font-medium hover:bg-muted disabled:opacity-60"
        >
          {busy ? t('jobs.migration.converting') : t('jobs.migration.convertAll')}
        </button>
      )}
    </div>
  );
}
