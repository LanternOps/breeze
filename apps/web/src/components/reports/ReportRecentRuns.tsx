import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import type { ReportRun } from './ReportsList';
import { reportRunHref } from './series/listModel';

/** The last runs of one report, on its own page. Each leads to the run in Recent runs, where it is downloaded. */
export function ReportRecentRuns({ reportId, runs }: { reportId: string; runs: ReportRun[] }) {
  const { t } = useTranslation('reports');
  return (
    <section data-testid="report-recent-runs" aria-labelledby="report-recent-runs-title" className="rounded-lg border bg-card p-6 shadow-xs">
      <h2 id="report-recent-runs-title" className="text-sm font-semibold">{t('reports.reportEditPage.runs.title')}</h2>
      <p className="text-xs text-muted-foreground">{t('reports.reportEditPage.runs.description')}</p>
      {runs.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">{t('reports.reportsList.notGeneratedYet')}</p>
      ) : (
        <ul className="mt-3 divide-y text-sm">
          {runs.map((run) => (
            <li key={run.id} data-testid={`report-recent-run-${run.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
              <span>{formatDateTime(run.completedAt ?? run.startedAt ?? run.createdAt)}</span>
              <span className={run.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}>
                {t(/* i18n-dynamic */ `reports.reportsList.status.${run.status}`)}
              </span>
              {run.errorMessage && <span className="min-w-0 break-words text-destructive">{run.errorMessage}</span>}
              <a href={reportRunHref(reportId, run.id)} onClick={(event) => claimSamePageHashClick(event)} className="ml-auto font-medium underline underline-offset-4">
                {t('reports.reportEditPage.runs.open')}
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
