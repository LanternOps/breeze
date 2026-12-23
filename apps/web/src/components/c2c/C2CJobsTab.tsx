import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { C2CStatus, DateCell, formatBytes } from './c2cCells';
import type { C2CConfig, C2CConnection, C2CJob } from './c2cTypes';
import { KeptListRegion } from './KeptListRegion';
import type { KeptList } from './useKeptList';

/** `GET /c2c/jobs` answers the newest jobs up to this many and has no pages. */
const JOBS_LIMIT = 100;

interface C2CJobsTabProps {
  jobs: KeptList<C2CJob>;
  /** The jobs carry only the id of their configuration; the names come from these lists. */
  configs: KeptList<C2CConfig>;
  connections: KeptList<C2CConnection>;
}

export function C2CJobsTab({ jobs, configs, connections }: C2CJobsTabProps): JSX.Element {
  const { t } = useTranslation('common');
  const failureReason = (errorLog: string | null) => {
    if (!errorLog?.trim()) return t('longTail.c2c.C2CDashboard.jobReasons.none');
    if (errorLog === 'c2c_sync_not_implemented') return t('longTail.c2c.C2CDashboard.jobReasons.syncNotImplemented');
    if (errorLog === 'c2c_restore_not_implemented') return t('longTail.c2c.C2CDashboard.jobReasons.restoreNotImplemented');
    return errorLog;
  };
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
                      <td className="px-4 py-3">
                        <JobNames job={job} configs={configs} connections={connections} />
                        <p className="font-mono text-xs text-muted-foreground">{job.id.slice(0, 8)}</p>
                      </td>
                      <td className="px-4 py-3">
                        <C2CStatus status={job.status} />
                        {job.status.toLowerCase() === 'failed' && (
                          <p className="mt-1 max-w-[320px] break-words text-xs text-destructive">{failureReason(job.errorLog)}</p>
                        )}
                      </td>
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

/** The configuration and the connection of a job, or in words why a name is missing. */
function JobNames({ job, configs, connections }: { job: C2CJob } & Omit<C2CJobsTabProps, 'jobs'>): JSX.Element {
  const { t } = useTranslation('common');
  const config = configs.rows?.find((row) => row.id === job.configId);
  if (!config) {
    const id = job.configId.slice(0, 8);
    if (configs.rows === null && configs.loading) return <p className="text-muted-foreground">{t('stateParts.loading')}</p>;
    return (
      <p className="text-muted-foreground">
        {configs.rows === null || configs.error
          ? t('longTail.c2c.C2CDashboard.jobNames.configUnread', { id })
          : t('longTail.c2c.C2CDashboard.jobNames.configNotListed', { id })}
      </p>
    );
  }
  const connection = connections.rows?.find((row) => row.id === config.connectionId);
  return (
    <>
      <p className="font-medium">{config.name}</p>
      <p className="text-xs text-muted-foreground">
        {connection
          ? t('longTail.c2c.C2CDashboard.jobNames.connection', { name: connection.displayName })
          : t('longTail.c2c.C2CDashboard.jobNames.connectionUnread', { id: config.connectionId.slice(0, 8) })}
      </p>
    </>
  );
}
