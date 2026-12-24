import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { Drawer } from '../shared/Drawer';
import { fetchWithAuth } from '../../stores/auth';
import '../../lib/i18n';
import { LoadErrorState, LoadingState, NotFoundState, StateRegion, readBody, useRead } from '../shared/states';
import type { PatchJobStatus } from './PatchJobsList';
import { patchJobName } from './patchJobName';
import { PATCH_CHIP } from './patchChips';

/**
 * Skip reasons that get a sentence on the device row: an update ring deleted or
 * disabled under a queued job (#8909), nothing approved, everything left to a
 * vendor lane, the two a job that names its updates (an AI-initiated install)
 * records at dispatch, and the one it records when its queued install is
 * cancelled at delivery (#12493), the version-hold skips and delivery cancel
 * (#14133), and a patch, or all of them, left out for a decline or a deferral. Other skip codes are internal and stay unshown.
 */
const RING_SKIP_REASONS: ReadonlySet<string> = new Set([
  'ring_deleted',
  'ring_disabled',
  'ring_unavailable',
  'all_managed_by_vendor_updates',
  'no_approved_patches',
  'requested_patches_not_eligible',
  'invalid_patch_ids',
  'requested_patches_no_longer_eligible',
  'held_version',
  'agent_too_old_for_held_package',
  'all_patches_held',
  'held_versions_changed',
  'deferred_by_decision',
  'declined',
  'all_patches_left_out_by_decision',
]);

/** The two reasons the API records today; any other non-empty string shows a generic line. */
type RestartHoldReason = 'bitlocker_agent_too_old' | 'bitlocker_suspend_failed' | (string & {});

const KNOWN_RESTART_HOLD_REASONS: ReadonlySet<string> = new Set([
  'bitlocker_agent_too_old',
  'bitlocker_suspend_failed',
]);

type PatchJobResultRow = {
  id: string;
  deviceId: string;
  deviceHostname: string | null;
  patchId: string | null;
  patchTitle: string | null;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  rebootRequired: boolean;
  rebootedAt: string | null;
  errorMessage: string | null;
  /** #13202: why the job's restart of the device was held; carried on the device's summary row. */
  restartHoldReason: RestartHoldReason | null;
};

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

function normalizeResult(row: Record<string, unknown>): PatchJobResultRow {
  return {
    id: String(row.id ?? ''),
    deviceId: String(row.deviceId ?? ''),
    deviceHostname: typeof row.deviceHostname === 'string' ? row.deviceHostname : null,
    patchId: typeof row.patchId === 'string' ? row.patchId : null,
    patchTitle: typeof row.patchTitle === 'string' ? row.patchTitle : null,
    status: typeof row.status === 'string' ? row.status : 'pending',
    startedAt: typeof row.startedAt === 'string' ? row.startedAt : null,
    completedAt: typeof row.completedAt === 'string' ? row.completedAt : null,
    rebootRequired: Boolean(row.rebootRequired),
    rebootedAt: typeof row.rebootedAt === 'string' ? row.rebootedAt : null,
    errorMessage: typeof row.errorMessage === 'string' ? row.errorMessage : null,
    restartHoldReason: typeof row.restartHoldReason === 'string' && row.restartHoldReason !== '' ? row.restartHoldReason : null,
  };
}

/**
 * The device's summary row (no patch) exists only to carry a restart hold when
 * it is a clean "completed" row with nothing else to say. It is not a patch
 * result, so it is not listed or counted; the hold shows on the device instead.
 */
function isHoldOnlyRow(row: PatchJobResultRow): boolean {
  return row.patchId === null
    && row.restartHoldReason !== null
    && row.status === 'completed'
    && row.errorMessage === null
    && !row.rebootRequired;
}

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

type ListedEntry = { row: PatchJobResultRow; holdOnly: boolean };

export default function PatchJobDetail({ jobId, onClose }: PatchJobDetailProps) {
  const { t } = useTranslation('patches');
  const read = useRead(`/patches/jobs/${jobId}`, loadJob);
  const job = read.data;

  // One hold line per device, on the first entry listed for it; a device whose
  // only row is the hold gets a bare device entry (no status chip, no "—" patch).
  const entries: ListedEntry[] = [];
  const holdByDevice = new Map<string, RestartHoldReason>();
  for (const row of job?.results ?? []) {
    if (row.restartHoldReason !== null && !holdByDevice.has(row.deviceId)) holdByDevice.set(row.deviceId, row.restartHoldReason);
  }
  const hasListedRow = new Set<string>();
  for (const row of job?.results ?? []) {
    if (!isHoldOnlyRow(row)) {
      entries.push({ row, holdOnly: false });
      hasListedRow.add(row.deviceId);
    }
  }
  for (const row of job?.results ?? []) {
    if (isHoldOnlyRow(row) && !hasListedRow.has(row.deviceId)) {
      entries.push({ row, holdOnly: true });
      hasListedRow.add(row.deviceId);
    }
  }
  const holdShownFor = new Set<string>();
  const renderHold = (deviceId: string) => {
    const reason = holdByDevice.get(deviceId);
    if (reason === undefined || holdShownFor.has(deviceId)) return null;
    holdShownFor.add(deviceId);
    return (
      <span data-testid={`patch-job-result-restart-hold-${deviceId}`} className="break-words text-xs text-warning-ink">
        {KNOWN_RESTART_HOLD_REASONS.has(reason)
          ? t(/* i18n-dynamic */ `patchJobDetail.restartHold.${reason}`)
          : t('patchJobDetail.restartHold.unknown')}
      </span>
    );
  };

  return (
    <Drawer open onClose={onClose} title={(job && patchJobName(job.name)) ?? t('patchJobDetail.title')} width="max-w-xl" dataTestId="patch-job-detail-drawer">
      <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
        <StateRegion label={t('patchJobDetail.title')} className="space-y-5">
        {read.error?.kind === 'notFound' ? (
          <NotFoundState
            object={t('patchJobDetail.object')}
            detail={<p>{t('patchJobDetail.notFound')}</p>}
            homeHref="/patches#jobs"
            testId="patch-job-detail-not-found"
          />
        ) : read.error ? (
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
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <dt className="text-muted-foreground">{t('patchJobDetail.summary.status')}</dt>
              <dd className="text-right font-medium">{t(/* i18n-dynamic */ `patchJobsList.status.${job.status}`)}</dd>
              <dt className="text-muted-foreground">{t('patchJobDetail.summary.createdBy')}</dt>
              <dd className="text-right">{job.createdByName ?? t('patchJobsList.createdBySystem')}</dd>
              <dt className="text-muted-foreground">{t('patchJobDetail.summary.scheduled')}</dt>
              <dd className="text-right">{job.scheduledAt ? formatDateTime(job.scheduledAt) : t('patchJobsList.notScheduled')}</dd>
              <dt className="text-muted-foreground">{t('patchJobDetail.summary.started')}</dt>
              <dd className="text-right">{job.startedAt ? formatDateTime(job.startedAt) : t('patchJobsList.notScheduled')}</dd>
              <dt className="text-muted-foreground">{t('patchJobDetail.summary.completed')}</dt>
              <dd className="text-right">{job.completedAt ? formatDateTime(job.completedAt) : t('patchJobsList.notScheduled')}</dd>
            </dl>

            <section>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t('patchJobDetail.resultsTitle', { count: entries.length })}
              </h3>
              {entries.length === 0 ? (
                <p data-testid="patch-job-detail-results-empty" className="mt-2 rounded-md border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
                  {t('patchJobDetail.resultsEmpty')}
                </p>
              ) : (
                <ul className="mt-2 divide-y rounded-md border" data-testid="patch-job-detail-results">
                  {entries.map(({ row: result, holdOnly }) => holdOnly ? (
                    <li key={result.id} className="flex flex-col gap-1 px-3 py-2 text-sm">
                      <span className="min-w-0 truncate font-medium">{result.deviceHostname ?? result.deviceId}</span>
                      {renderHold(result.deviceId)}
                    </li>
                  ) : (
                    <li key={result.id} className="flex flex-col gap-1 px-3 py-2 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span className="min-w-0 truncate font-medium">{result.deviceHostname ?? result.deviceId}</span>
                        <span
                          className={cn(
                            'shrink-0 rounded-full border px-2 py-0.5 text-xs font-medium',
                            result.status === 'completed' && PATCH_CHIP.good,
                            result.status === 'failed' && PATCH_CHIP.bad,
                            (result.status === 'running' || result.status === 'queued') && PATCH_CHIP.warn,
                            (result.status === 'pending' || result.status === 'skipped') && PATCH_CHIP.neutral,
                          )}
                        >
                          {result.status}
                        </span>
                      </div>
                      <span className="truncate text-xs text-muted-foreground">{result.patchTitle ?? '—'}</span>
                      {result.status === 'failed' && result.errorMessage && (
                        <span data-testid={`patch-job-result-error-${result.id}`} className="break-words text-xs text-red-600 dark:text-red-400">
                          {result.errorMessage}
                        </span>
                      )}
                      {result.status === 'skipped' && result.errorMessage && RING_SKIP_REASONS.has(result.errorMessage) && (
                        <span data-testid={`patch-job-result-skip-reason-${result.id}`} className="break-words text-xs text-muted-foreground">
                          {t(/* i18n-dynamic */ `patchJobDetail.skipReasons.${result.errorMessage}`)}
                        </span>
                      )}
                      {renderHold(result.deviceId)}
                      <div className="flex flex-wrap gap-x-4 text-xs text-muted-foreground">
                        <span>{t('patchJobDetail.columns.started')}: {result.startedAt ? formatDateTime(result.startedAt) : t('patchJobsList.notScheduled')}</span>
                        <span>{t('patchJobDetail.columns.completed')}: {result.completedAt ? formatDateTime(result.completedAt) : t('patchJobsList.notScheduled')}</span>
                        {result.rebootRequired && (
                          <span>
                            {t('patchJobDetail.columns.reboot')}: {result.rebootedAt ? t('patchJobDetail.rebootDone') : t('patchJobDetail.rebootRequired')}
                          </span>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
        </StateRegion>
      </div>
    </Drawer>
  );
}
