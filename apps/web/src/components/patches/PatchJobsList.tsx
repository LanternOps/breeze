import { useEffect } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ResponsiveTable, DataCard, CardField } from '../shared/ResponsiveTable';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useOrgScope } from '../../hooks/useOrgScope';
import { asList, hasList } from '@/lib/asList';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import '../../lib/i18n';
import { useKnownTotal } from '../shared/list/useKnownTotal';
import { EmptyState, ReadRegion, readBody, useRead } from '../shared/states';
import { EntityLink } from '../shared/EntityLink';
import HashLink from '../shared/HashLink';
import { jobsPageFromHash, withJobsPage, withOpenJob } from './patchesHash';
import { patchJobName } from './patchJobName';
import { PATCH_CHIP } from './patchChips';

export type PatchJobStatus = 'scheduled' | 'running' | 'completed' | 'failed' | 'cancelled';

export type PatchJobRow = {
  id: string;
  orgId: string | null;
  name: string;
  status: PatchJobStatus;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  devicesTotal: number;
  devicesCompleted: number;
  devicesFailed: number;
  createdByName: string | null;
};

const JOBS_PAGE_LIMIT = 25;

const STATUS_STYLES: Record<PatchJobStatus, string> = {
  scheduled: PATCH_CHIP.info,
  running: PATCH_CHIP.warn,
  completed: PATCH_CHIP.good,
  failed: PATCH_CHIP.bad,
  cancelled: PATCH_CHIP.neutral,
};

function normalizeJob(row: Record<string, unknown>): PatchJobRow {
  return {
    id: String(row.id ?? ''),
    orgId: typeof row.orgId === 'string' ? row.orgId : null,
    name: typeof row.name === 'string' ? row.name : '',
    status: (typeof row.status === 'string' ? row.status : 'scheduled') as PatchJobStatus,
    scheduledAt: typeof row.scheduledAt === 'string' ? row.scheduledAt : null,
    startedAt: typeof row.startedAt === 'string' ? row.startedAt : null,
    completedAt: typeof row.completedAt === 'string' ? row.completedAt : null,
    devicesTotal: Number(row.devicesTotal ?? 0),
    devicesCompleted: Number(row.devicesCompleted ?? 0),
    devicesFailed: Number(row.devicesFailed ?? 0),
    createdByName: typeof row.createdByName === 'string' ? row.createdByName : null,
  };
}

async function loadJobs(url: string): Promise<{ jobs: PatchJobRow[]; total: number }> {
  const body = await readBody<{ pagination?: { total?: unknown } } | null>(await fetchWithAuth(url));
  if (!hasList(body, 'jobs', 'items')) throw new Error('patch jobs: the answer has no list');
  const jobs = asList<Record<string, unknown>>(body, 'jobs', 'items').map(normalizeJob);
  return { jobs, total: Number(body?.pagination?.total) || jobs.length };
}

type PatchJobsListProps = {
  onSelectJob: (jobId: string) => void;
};

export default function PatchJobsList({ onSelectJob }: PatchJobsListProps) {
  const { t } = useTranslation('patches');
  // In the address, so that a reload or a link shows the same page. The list is never drawn on the server.
  const [page, showPage] = useHashState(jobsPageFromHash(window.location.hash), jobsPageFromHash);
  const setPage = (next: number) => {
    showPage(next);
    replaceUrl(`${window.location.pathname}${window.location.search}${withJobsPage(window.location.hash, next)}`);
  };
  const scope = useOrgScope();
  const organizations = useOrgStore((state) => state.organizations);
  const organizationsLoaded = useOrgStore((state) => state.organizationsLoaded);
  const read = useRead(`/patches/jobs?page=${page}&limit=${JOBS_PAGE_LIMIT}`, loadJobs);
  const total = useKnownTotal('patch-jobs', read.data?.total ?? null) ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / JOBS_PAGE_LIMIT));
  // The list became shorter than the page on screen: that is no empty list.
  const pastEnd = read.data !== null && page > totalPages;
  useEffect(() => {
    if (pastEnd) setPage(totalPages);
  }, [pastEnd, totalPages]);

  /** The way in for the keyboard and for a new tab; a click elsewhere on the row opens the job too. */
  const renderName = (job: PatchJobRow) => (
    <HashLink
      hash={withOpenJob(window.location.hash, job.id)}
      onClick={(event) => event.stopPropagation()}
      className="hover:underline"
    >
      {patchJobName(job.name)}
    </HashLink>
  );

  const renderOrg = (job: PatchJobRow) => {
    const org = organizations.find((o) => o.id === job.orgId);
    if (org) return <EntityLink kind="org" id={org.id} name={org.name} tone="muted" />;
    return organizationsLoaded ? t('patchJobsList.unknownOrganization') : t('patchJobsList.notScheduled');
  };

  // Not after a failure: another page may well be readable.
  const turning = read.data === null && !read.error;

  const renderDevices = (job: PatchJobRow) =>
    job.devicesFailed > 0
      ? t('patchJobsList.devicesSummaryWithFailed', {
          completed: job.devicesCompleted,
          total: job.devicesTotal,
          failed: job.devicesFailed,
        })
      : t('patchJobsList.devicesSummary', { completed: job.devicesCompleted, total: job.devicesTotal });

  const renderDate = (value: string | null) => (value ? formatDateTime(value) : t('patchJobsList.notScheduled'));

  const drawJobs = (jobs: PatchJobRow[]) => {
    // The list can hold jobs of other organizations than the selected one: then each is named.
    const showOrg = scope.scope === 'all'
      || (scope.scope === 'org' && jobs.some((job) => job.orgId !== null && job.orgId !== scope.orgId));
    return (
      <ResponsiveTable
        table={
          <table className="w-full text-sm" data-testid="patch-jobs-table">
            <thead className="border-b bg-muted/40 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-4 py-3">{t('patchJobsList.columns.name')}</th>
                {showOrg && <th className="px-4 py-3">{t('patchJobsList.columns.organization')}</th>}
                <th className="px-4 py-3">{t('patchJobsList.columns.status')}</th>
                <th className="px-4 py-3">{t('patchJobsList.columns.devices')}</th>
                <th className="px-4 py-3">{t('patchJobsList.columns.createdBy')}</th>
                <th className="px-4 py-3">{t('patchJobsList.columns.scheduled')}</th>
                <th className="px-4 py-3">{t('patchJobsList.columns.started')}</th>
                <th className="px-4 py-3">{t('patchJobsList.columns.completed')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {jobs.map((job) => (
                <tr
                  key={job.id}
                  data-testid={`patch-job-row-${job.id}`}
                  onClick={() => onSelectJob(job.id)}
                  className="cursor-pointer transition hover:bg-muted/40"
                >
                  <td className="max-w-xs truncate px-4 py-3 font-medium">{renderName(job)}</td>
                  {showOrg && <td className="max-w-48 truncate px-4 py-3 text-muted-foreground">{renderOrg(job)}</td>}
                  <td className="px-4 py-3">
                    <span className={cn('inline-flex w-fit items-center rounded-full border px-2.5 py-1 text-xs font-medium', STATUS_STYLES[job.status])}>
                      {t(/* i18n-dynamic */ `patchJobsList.status.${job.status}`)}
                    </span>
                  </td>
                  <td className="px-4 py-3">{renderDevices(job)}</td>
                  <td className="px-4 py-3">{job.createdByName ?? t('patchJobsList.createdBySystem')}</td>
                  <td className="px-4 py-3">{renderDate(job.scheduledAt)}</td>
                  <td className="px-4 py-3">{renderDate(job.startedAt)}</td>
                  <td className="px-4 py-3">{renderDate(job.completedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        }
        cards={
          <>
            {jobs.map((job) => (
              <DataCard key={job.id} onClick={() => onSelectJob(job.id)}>
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-medium">{renderName(job)}</span>
                  <span className={cn('inline-flex shrink-0 items-center rounded-full border px-2.5 py-1 text-xs font-medium', STATUS_STYLES[job.status])}>
                    {t(/* i18n-dynamic */ `patchJobsList.status.${job.status}`)}
                  </span>
                </div>
                <div className="mt-2 space-y-1">
                  {showOrg && <CardField label={t('patchJobsList.columns.organization')}>{renderOrg(job)}</CardField>}
                  <CardField label={t('patchJobsList.columns.devices')}>{renderDevices(job)}</CardField>
                  <CardField label={t('patchJobsList.columns.createdBy')}>{job.createdByName ?? t('patchJobsList.createdBySystem')}</CardField>
                  <CardField label={t('patchJobsList.columns.scheduled')}>{renderDate(job.scheduledAt)}</CardField>
                </div>
              </DataCard>
            ))}
          </>
        }
      />
    );
  };

  return (
    <div className="space-y-4">
      <ReadRegion
        read={pastEnd ? { ...read, data: null } : read}
        label={t('patchesPage.tabs.jobs')}
        errorTitle={t('patchesPage.errors.fetchJobs')}
        layout="rows"
        testId="patch-jobs"
      >
        {({ jobs }) => (jobs.length === 0
          ? <EmptyState title={t('patchJobsList.empty')} testId="patch-jobs-empty" />
          : drawJobs(jobs))}
      </ReadRegion>

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <button
            type="button"
            data-testid="patch-jobs-prev-page"
            onClick={() => setPage(Math.max(1, page - 1))}
            disabled={page <= 1 || turning}
            className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ChevronLeft className="h-4 w-4" />
            {t('patchJobsList.actions.previousPage')}
          </button>
          <span>{t('patchJobsList.pagination', { page, totalPages })}</span>
          <button
            type="button"
            data-testid="patch-jobs-next-page"
            onClick={() => setPage(Math.min(totalPages, page + 1))}
            disabled={page >= totalPages || turning}
            className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('patchJobsList.actions.nextPage')}
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  );
}
