import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import { usePermissions } from '@/lib/permissions';
import { formatBytes } from '@/lib/utils';
import { EmptyState } from '../shared/EmptyState';
import HashLink from '../shared/HashLink';
import { ObjectList } from '../shared/list/ObjectList';
import type { ListColumn } from '../shared/list/types';
import { C2CStatus, DateCell, useStatusLabel } from './c2cCells';
import type { C2CConfig, C2CConnection, C2CJob } from './c2cTypes';
import { KeptListRegion } from './KeptListRegion';
import type { KeptList } from './useKeptList';

/** `GET /c2c/jobs` answers the newest jobs up to this many and has no pages. */
const JOBS_LIMIT = 100;
const shortId = (job: C2CJob) => job.id.slice(0, 8);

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
  const namesOf = useJobNames({ configs, connections });
  // The configuration opens in its form, which takes the right to change it.
  const mayOpenConfig = usePermissions().can('organizations', 'write');
  const statusLabel = useStatusLabel();
  // Beyond the limit the oldest jobs are missing, so another order would present the wrong ones as first.
  const limited = (jobs.rows?.length ?? 0) >= JOBS_LIMIT;
  const limitText = t('longTail.c2c.C2CDashboard.jobsLimit', { limit: JOBS_LIMIT });
  const sortable = (key: string) => (limited ? { sortDisabledReason: limitText } : { sortKey: key });
  const columns: ListColumn<C2CJob>[] = [
    {
      id: 'job', label: t('longTail.c2c.C2CDashboard.table.jobId'), card: 'title', locked: true, ...sortable('job'),
      // Its order is that of the lines it shows.
      exportValue: (job) => {
        const { config, connection } = namesOf(job);
        return [config, connection, shortId(job)].filter(Boolean).join(' ');
      },
      cell: (job) => <JobCell job={job} names={namesOf(job)} mayOpen={mayOpenConfig} />,
    },
    {
      id: 'status', label: t('common:labels.status'), ...sortable('status'),
      exportValue: (job) => statusLabel(job.status),
      cell: (job) => (
        <>
          <C2CStatus status={job.status} />
          {job.status.toLowerCase() === 'failed' && (
            <p className="mt-1 max-w-[320px] break-words text-xs text-destructive">{failureReason(job.errorLog)}</p>
          )}
        </>
      ),
    },
    {
      id: 'started', label: t('longTail.c2c.C2CDashboard.table.started'), ...sortable('started'),
      exportValue: (job) => job.startedAt, cell: (job) => <DateCell value={job.startedAt} />,
    },
    {
      id: 'completed', label: t('longTail.c2c.C2CDashboard.table.completed'), ...sortable('completed'),
      exportValue: (job) => job.completedAt, cell: (job) => <DateCell value={job.completedAt} />,
    },
    {
      id: 'items', label: t('longTail.c2c.C2CDashboard.tabs.items'), align: 'right', ...sortable('items'),
      exportValue: (job) => job.itemsProcessed, cell: (job) => formatNumber(job.itemsProcessed),
    },
    {
      id: 'transferred', label: t('longTail.c2c.C2CDashboard.table.transferred'), align: 'right', ...sortable('transferred'),
      exportValue: (job) => job.bytesTransferred, cell: (job) => formatBytes(job.bytesTransferred),
    },
  ];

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
          <ObjectList<C2CJob>
            listId="c2c-jobs"
            hashPrefix="jobs"
            label={t('longTail.c2c.C2CDashboard.tabs.jobs')}
            object={t('longTail.c2c.C2CDashboard.objects.jobs')}
            columns={columns}
            defaultColumns={columns.map((column) => column.id)}
            source={{ kind: 'static', rows }}
            sortAllowed={() => !limited}
            getRowId={(job) => job.id}
            rowSelection={false}
            states={{ empty: <EmptyState title={emptyText} testId="c2c-jobs-empty" /> }}
            testId="c2c-jobs-table"
          />
          {limited && <p className="text-xs text-muted-foreground" data-testid="c2c-jobs-limit">{limitText}</p>}
        </div>
      )}
    </KeptListRegion>
  );
}

/** The configuration and the connection of a job, or in words why a name is missing. */
function useJobNames({ configs, connections }: Omit<C2CJobsTabProps, 'jobs'>) {
  const { t } = useTranslation('common');
  return (job: C2CJob): { config: string; named: boolean; connection: string | null } => {
    const config = configs.rows?.find((row) => row.id === job.configId);
    if (!config) {
      const id = job.configId.slice(0, 8);
      let text = t('longTail.c2c.C2CDashboard.jobNames.configNotListed', { id });
      if (configs.rows === null && configs.loading) text = t('stateParts.loading');
      else if (configs.rows === null || configs.error) text = t('longTail.c2c.C2CDashboard.jobNames.configUnread', { id });
      return { config: text, named: false, connection: null };
    }
    const connection = connections.rows?.find((row) => row.id === config.connectionId);
    return {
      config: config.name,
      named: true,
      connection: connection
        ? t('longTail.c2c.C2CDashboard.jobNames.connection', { name: connection.displayName })
        : t('longTail.c2c.C2CDashboard.jobNames.connectionUnread', { id: config.connectionId.slice(0, 8) }),
    };
  };
}

function JobCell({ job, names, mayOpen }: { job: C2CJob; names: ReturnType<ReturnType<typeof useJobNames>>; mayOpen: boolean }): JSX.Element {
  return (
    <>
      <p className={names.named ? 'font-medium' : 'text-muted-foreground'}>
        {names.named && mayOpen
          ? <HashLink hash={`configs&config=${encodeURIComponent(job.configId)}`} className="text-primary hover:underline">{names.config}</HashLink>
          : names.config}
      </p>
      {names.connection && <p className="text-xs text-muted-foreground">{names.connection}</p>}
      <p className="font-mono text-xs text-muted-foreground">{shortId(job)}</p>
    </>
  );
}
