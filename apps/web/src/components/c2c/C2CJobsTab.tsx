import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { C2CStatus, DateCell, formatBytes } from './c2cCells';
import type { C2CJob } from './c2cTypes';
import { KeptListRegion } from './KeptListRegion';
import type { KeptList } from './useKeptList';

/** `GET /c2c/jobs` answers the newest jobs up to this many and has no pages. */
const JOBS_LIMIT = 100;

export function C2CJobsTab({ jobs }: { jobs: KeptList<C2CJob> }): JSX.Element {
  const { t } = useTranslation('common');
  return (
    <KeptListRegion
      list={jobs}
      label={t('longTail.c2c.C2CDashboard.tabs.jobs')}
      errorTitle={t('longTail.c2c.C2CDashboard.errors.loadJobs')}
      emptyText={t('longTail.c2c.C2CDashboard.empty.jobs')}
      columns={6}
      testId="c2c-jobs"
    >
      {(rows, emptyText) => (
        <div className="space-y-2">
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50">
                  <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.jobId')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('common:labels.status')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.started')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.completed')}</th>
                  <th className="px-4 py-3 text-right font-medium">{t('longTail.c2c.C2CDashboard.tabs.items')}</th>
                  <th className="px-4 py-3 text-right font-medium">{t('longTail.c2c.C2CDashboard.table.transferred')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">{emptyText}</td>
                  </tr>
                ) : (
                  rows.map((job) => (
                    <tr key={job.id} className="border-b last:border-0 hover:bg-muted/30">
                      <td className="px-4 py-3 font-mono text-xs">{job.id.slice(0, 8)}</td>
                      <td className="px-4 py-3"><C2CStatus status={job.status} /></td>
                      <td className="px-4 py-3 text-muted-foreground"><DateCell value={job.startedAt} /></td>
                      <td className="px-4 py-3 text-muted-foreground"><DateCell value={job.completedAt} /></td>
                      <td className="px-4 py-3 text-right">{job.itemsProcessed}</td>
                      <td className="px-4 py-3 text-right">{formatBytes(job.bytesTransferred)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {rows.length >= JOBS_LIMIT && (
            <p className="text-xs text-muted-foreground" data-testid="c2c-jobs-limit">
              {t('longTail.c2c.C2CDashboard.jobsLimit', { limit: JOBS_LIMIT })}
            </p>
          )}
        </div>
      )}
    </KeptListRegion>
  );
}
