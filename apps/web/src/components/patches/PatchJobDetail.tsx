import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Drawer } from '../shared/Drawer';
import ReadFailed from '../shared/ReadFailed';
import { fetchWithAuth } from '../../stores/auth';
import '../../lib/i18n';
import { LoadErrorState, LoadingState, NotFoundState, StateRegion, readBody, useRead } from '../shared/states';
import { jobEnded, jobTime, type PatchJobStatus } from './PatchJobsList';
import { patchJobName } from './patchJobName';
import { PatchJobResultPages, PatchJobResultsList } from './PatchJobResultsList';
import { listedResults, normalizeResult, resultCountsOf, type PatchJobResultRow, type ResultCounts } from './patchJobResults';
import { useQuietPoll } from './useQuietPoll';

const POLL_INTERVAL_MS = 30000;

type PatchJobDetailPayload = {
  id: string;
  orgId: string | null;
  name: string;
  status: PatchJobStatus;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdByName: string | null;
  /** Of the whole job; null from a server that sends no pages. */
  counts: ResultCounts | null;
  /** Every result, when there are no pages; else the list reads them itself. */
  results: PatchJobResultRow[];
};

function normalizeJob(row: Record<string, unknown>): PatchJobDetailPayload {
  // Without its list the job would read as "no results yet".
  if (!Array.isArray(row.results)) throw new Error('patch job: the answer has no results');
  const rawResults: unknown[] = row.results;
  const counts = resultCountsOf(row.resultCounts);
  return {
    id: String(row.id ?? ''),
    orgId: typeof row.orgId === 'string' ? row.orgId : null,
    name: typeof row.name === 'string' ? row.name : '',
    status: (typeof row.status === 'string' ? row.status : 'scheduled') as PatchJobStatus,
    scheduledAt: typeof row.scheduledAt === 'string' ? row.scheduledAt : null,
    startedAt: typeof row.startedAt === 'string' ? row.startedAt : null,
    completedAt: typeof row.completedAt === 'string' ? row.completedAt : null,
    createdByName: typeof row.createdByName === 'string' ? row.createdByName : null,
    counts,
    results: counts ? [] : rawResults.map((r) => normalizeResult(r as Record<string, unknown>)),
  };
}

async function loadJob(url: string): Promise<PatchJobDetailPayload> {
  const row = (await readBody<{ data?: unknown } | null>(await fetchWithAuth(url)))?.data;
  if (!row || typeof row !== 'object') throw new Error('patch job: the answer has no job');
  return normalizeJob(row as Record<string, unknown>);
}

type PatchJobDetailProps = {
  jobId: string;
  onClose: () => void;
};

export default function PatchJobDetail({ jobId, onClose }: PatchJobDetailProps) {
  const { t } = useTranslation('patches');
  // The job and its counts; the list reads the page of results that its address names. An older server sends all of them here.
  const read = useRead(`/patches/jobs/${jobId}?page=1&limit=1`, loadJob, { keepOnFailure: () => true });
  const job = read.data;
  // The counts that came with the page on screen, until the job is read again.
  const [pageCounts, setPageCounts] = useState<ResultCounts | null>(null);
  const [pageStale, setPageStale] = useState(false);
  const [pageBehind, setPageBehind] = useState(false);
  useEffect(() => setPageCounts(null), [job]);
  useEffect(() => {
    setPageStale(false);
    setPageBehind(false);
  }, [jobId]);
  const counts = job?.counts ? (pageCounts ?? job.counts) : null;
  // The page is read again after the job, so a job that has ended is not left with the rows from before its end.
  useQuietPoll({ active: job !== null && (!jobEnded(job) || pageStale || pageBehind), busy: read.loading, everyMs: POLL_INTERVAL_MS, read: read.reload });

  const results = useMemo(() => listedResults(job?.results ?? []), [job]);
  const total = counts?.total ?? results.length;

  return (
    <Drawer open onClose={onClose} title={(job && patchJobName(job.name)) ?? t('patchJobDetail.title')} width="max-w-4xl" dataTestId="patch-job-detail-drawer">
      <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
        <StateRegion label={t('patchJobDetail.title')} className="space-y-5">
        {read.error?.kind === 'notFound' ? (
          <NotFoundState
            object={t('patchJobDetail.object')}
            detail={<p>{t('patchJobDetail.notFound')}</p>}
            homeHref="/patches#jobs"
            testId="patch-job-detail-not-found"
          />
        ) : read.error && !job ? (
          <LoadErrorState
            error={read.error}
            onRetry={read.reload}
            title={t('patchJobDetail.errors.load')}
            size="sm"
            testId="patch-job-detail-error"
          />
        ) : !job ? (
          <LoadingState layout="rows" label={t('patchJobDetail.loading')} testId="patch-job-detail-loading" />
        ) : (
          <>
            {(read.error || pageStale) && (
              <ReadFailed
                variant="warning"
                message={t('common:stateParts.error.refreshFailed')}
                onRetry={read.reload}
                retrying={read.loading}
                testId="patch-job-detail-stale"
                retryTestId="patch-job-detail-stale-retry"
              />
            )}
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <dt className="text-muted-foreground">{t('patchJobDetail.summary.status')}</dt>
              <dd className="text-right font-medium">{t(/* i18n-dynamic */ `patchJobsList.status.${job.status}`)}</dd>
              <dt className="text-muted-foreground">{t('patchJobDetail.summary.createdBy')}</dt>
              <dd className="text-right">{job.createdByName ?? t('patchJobsList.createdBySystem')}</dd>
              <dt className="text-muted-foreground">{t('patchJobDetail.summary.scheduled')}</dt>
              <dd className="text-right">{jobTime(job.scheduledAt, false)}</dd>
              <dt className="text-muted-foreground">{t('patchJobDetail.summary.started')}</dt>
              <dd className="text-right">{jobTime(job.startedAt, job.status === 'running')}</dd>
              <dt className="text-muted-foreground">{t('patchJobDetail.summary.completed')}</dt>
              <dd className="text-right">{jobTime(job.completedAt, jobEnded(job))}</dd>
            </dl>

            <section className="space-y-2">
              <h3 className="text-sm font-semibold">{t('patchJobDetail.resultsTitle', { count: total })}</h3>
              {total === 0 ? (
                <p data-testid="patch-job-detail-results-empty" className="rounded-md border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
                  {t('patchJobDetail.resultsEmpty')}
                </p>
              ) : counts ? (
                <PatchJobResultPages
                  key={jobId}
                  jobId={jobId}
                  orgId={job.orgId}
                  counts={counts}
                  refreshToken={read.loadedAt?.getTime() ?? 0}
                  onCounts={setPageCounts}
                  onStale={setPageStale}
                  onBehind={setPageBehind}
                />
              ) : (
                <>
                  {results.some((row) => row.state === 'restartNeeded' && row.restartedAt === undefined) && (
                    <p data-testid="patch-job-detail-restart-note" className="text-xs text-muted-foreground">{t('patchJobDetail.restartNote')}</p>
                  )}
                  <PatchJobResultsList key={jobId} jobId={jobId} orgId={job.orgId} rows={results} />
                </>
              )}
            </section>
          </>
        )}
        </StateRegion>
      </div>
    </Drawer>
  );
}
