import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Drawer } from '../shared/Drawer';
import ReadFailed from '../shared/ReadFailed';
import { fetchWithAuth } from '../../stores/auth';
import '../../lib/i18n';
import { LoadErrorState, LoadingState, NotFoundState, StateRegion, readBody, useRead } from '../shared/states';
import { jobEnded, jobTime, type PatchJobStatus } from './PatchJobsList';
import { patchJobName } from './patchJobName';
import { PatchJobResultsList } from './PatchJobResultsList';
import { listedResults, normalizeResult, type PatchJobResultRow } from './patchJobResults';
import { useQuietPoll } from './useQuietPoll';

const POLL_INTERVAL_MS = 30000;

type PatchJobDetailPayload = {
  id: string;
  name: string;
  status: PatchJobStatus;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdByName: string | null;
  results: PatchJobResultRow[];
};

function normalizeJob(row: Record<string, unknown>): PatchJobDetailPayload {
  // Without its list the job would read as "no results yet".
  if (!Array.isArray(row.results)) throw new Error('patch job: the answer has no results');
  const rawResults: unknown[] = row.results;
  return {
    id: String(row.id ?? ''),
    name: typeof row.name === 'string' ? row.name : '',
    status: (typeof row.status === 'string' ? row.status : 'scheduled') as PatchJobStatus,
    scheduledAt: typeof row.scheduledAt === 'string' ? row.scheduledAt : null,
    startedAt: typeof row.startedAt === 'string' ? row.startedAt : null,
    completedAt: typeof row.completedAt === 'string' ? row.completedAt : null,
    createdByName: typeof row.createdByName === 'string' ? row.createdByName : null,
    results: rawResults.map((r) => normalizeResult(r as Record<string, unknown>)),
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
  const read = useRead(`/patches/jobs/${jobId}`, loadJob, { keepOnFailure: () => true });
  const job = read.data;
  useQuietPoll({ active: job !== null && !jobEnded(job), busy: read.loading, everyMs: POLL_INTERVAL_MS, read: read.reload });

  const results = useMemo(() => listedResults(job?.results ?? []), [job]);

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
            {read.error && (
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
              <h3 className="text-sm font-semibold">{t('patchJobDetail.resultsTitle', { count: results.length })}</h3>
              {results.length === 0 ? (
                <p data-testid="patch-job-detail-results-empty" className="rounded-md border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
                  {t('patchJobDetail.resultsEmpty')}
                </p>
              ) : (
                <>
                  {results.some((row) => row.state === 'restartNeeded') && (
                    <p data-testid="patch-job-detail-restart-note" className="text-xs text-muted-foreground">{t('patchJobDetail.restartNote')}</p>
                  )}
                  <PatchJobResultsList key={jobId} jobId={jobId} rows={results} />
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
