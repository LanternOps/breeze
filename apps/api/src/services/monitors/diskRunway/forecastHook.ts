/**
 * Disk space over time (#13090, contracts C4 and C7): after each org's nightly
 * forecasts are written, enqueue that org's `disk_runway` alert pass on the
 * alert queue. The forecast job runs its hook handlers after the org's writes
 * have committed and with no DB context held, for every org it processed
 * (also one where nothing was computed), so a Redis call here is legal and an
 * org whose forecasts were all cleared still gets its alerts retired.
 *
 * Registered by the `volumeForecast` worker registry entry, in the process
 * that runs the forecast job.
 */
import { hasDbAccessContext } from '../../../db';
import { getAlertQueue } from '../../../jobs/alertWorker';
import { bullmqJobId, enqueueOrReplaceStale } from '../../bullmqUtils';
import { captureException } from '../../sentry';
import { onVolumeForecastsComputed } from '../../volumeForecastRun';

export const EVALUATE_DISK_RUNWAY_JOB = 'evaluate-disk-runway';

const SEVEN_DAYS_S = 7 * 24 * 60 * 60;

/**
 * Enqueue the `disk_runway` pass for `orgId` on `today` (the day the forecast
 * scan ran for). One job per org and day: a job still waiting for the same
 * org and day is kept, a spent one (completed or failed) is replaced, so a
 * retried forecast re-runs a pass that failed. Never throws: a failed enqueue
 * is reported, and the org is evaluated again after the next night's forecast.
 */
export async function enqueueDiskRunwayEvaluation(orgId: string, today: string): Promise<void> {
  try {
    if (hasDbAccessContext()) {
      throw new Error('enqueueDiskRunwayEvaluation must run with no DB context held (#1105)');
    }
    await enqueueOrReplaceStale(
      getAlertQueue(),
      EVALUATE_DISK_RUNWAY_JOB,
      bullmqJobId('alert-disk-runway', orgId, today),
      { type: EVALUATE_DISK_RUNWAY_JOB, orgId, today },
      {
        removeOnComplete: true,
        // Kept a week for inspection; a replacement removes it sooner.
        removeOnFail: { age: SEVEN_DAYS_S },
        // The pass is idempotent (open alerts dedupe per rule, device and
        // volume), so a failed read is simply tried again.
        attempts: 3,
        backoff: { type: 'exponential', delay: 60_000 },
      },
      '[DiskRunwayHook]',
    );
  } catch (err) {
    console.error('[DiskRunwayHook] Failed to enqueue the disk runway pass', { orgId, today }, err);
    captureException(err, undefined, { area: 'monitors', issue: 'disk_runway_enqueue_failed', orgId });
  }
}

let registered = false;

/** Register {@link enqueueDiskRunwayEvaluation} with the forecast job, once per process. */
export function registerDiskRunwayForecastHook(): void {
  if (registered) return;
  registered = true;
  onVolumeForecastsComputed(enqueueDiskRunwayEvaluation);
}

export function __resetDiskRunwayForecastHookForTests(): void {
  registered = false;
}
