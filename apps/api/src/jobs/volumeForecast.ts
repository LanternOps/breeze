import { Queue, Worker, type Job } from 'bullmq';

import { db, withSystemDbAccessContext } from '../db';
import { deviceVolumes } from '../db/schema';
import { utcDay } from '../services/deviceVolumeHistory';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { computeOrgVolumeForecasts } from '../services/volumeForecastRun';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';

/**
 * Disk space over time W03a (#13090, contract C4): the nightly stored volume
 * forecast. `scan-orgs` runs daily on the registry slot (00:33 UTC) and
 * enqueues one `compute-org` job per org that has catalog rows, keyed by org
 * and UTC day so a duplicate scan does not double the work. The worker runs one
 * org at a time; an org's failure fails (and retries) only that org's job.
 *
 * To stop it: remove the `volume-forecast` scheduler from the queue (or drop
 * `volumeForecast` from the process's worker set). Nothing else reads the
 * stored forecast yet, and stale rows keep their `forecast_computed_for`.
 */
export { computeOrgVolumeForecasts, onVolumeForecastsComputed } from '../services/volumeForecastRun';

const LOG_PREFIX = '[VolumeForecast]';
const QUEUE_NAME = 'volume-forecast';
const SCAN_JOB = 'scan-orgs';
const COMPUTE_JOB = 'compute-org';

interface ComputeOrgData { orgId: string; today: string }

let queue: Queue | null = null;
let worker: Worker | null = null;

export function getVolumeForecastQueue(): Queue {
  if (!queue) queue = new Queue(QUEUE_NAME, { connection: getBullMQConnection() });
  return queue;
}

/**
 * Read the org ids in their own short system context, then enqueue after it
 * has closed: `addBulk` is a Redis round trip that must not run while a pooled
 * connection sits idle in a transaction. Every org with catalog rows is
 * included, holding orgs too: their stored forecasts are cleared.
 */
async function scanOrgs(): Promise<{ queued: number; today: string }> {
  const today = utcDay(new Date());
  const rows = await withSystemDbAccessContext(
    () => db.selectDistinct({ orgId: deviceVolumes.orgId }).from(deviceVolumes),
    'volume-forecast-scan',
  );
  if (rows.length > 0) {
    await getVolumeForecastQueue().addBulk(rows.map(({ orgId }) => ({
      name: COMPUTE_JOB,
      data: { orgId, today } satisfies ComputeOrgData,
      opts: {
        jobId: `volume-forecast-${orgId}-${today}`,
        attempts: 2,
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 500 },
      },
    })));
  }
  return { queued: rows.length, today };
}

function computeData(data: unknown): ComputeOrgData {
  const d = data as Partial<ComputeOrgData> | null;
  if (typeof d?.orgId !== 'string' || typeof d.today !== 'string') {
    throw new Error(`${LOG_PREFIX} ${COMPUTE_JOB} needs an orgId and a today`);
  }
  return { orgId: d.orgId, today: d.today };
}

async function processVolumeForecast(job: Job | { name: string; data: unknown }): Promise<unknown> {
  // No context wrapper: computeOrgVolumeForecasts opens its own per-chunk system contexts and
  // refuses to run inside a held one.
  switch (job.name) {
    case SCAN_JOB:
      return scanOrgs();
    case COMPUTE_JOB: {
      // The day the scan ran for, not the day the job runs: a retry after midnight computes the same day.
      const { orgId, today } = computeData(job.data);
      return computeOrgVolumeForecasts(orgId, today);
    }
    default:
      throw new Error(`${LOG_PREFIX} unknown job name ${job.name}`);
  }
}

export async function initializeVolumeForecastWorker(): Promise<void> {
  try {
    worker = new Worker(QUEUE_NAME, processVolumeForecast, {
      connection: getBullMQConnection(),
      // One org at a time: database load on hosted regions is the main risk.
      concurrency: 1,
      lockDuration: 300_000,
    });
    attachWorkerObservability(worker, 'volumeForecast');
    worker.on('error', (error) => {
      console.error(`${LOG_PREFIX} Worker error:`, error);
      captureException(error);
    });
    worker.on('failed', (job, error) => {
      console.error(`${LOG_PREFIX} Job ${job?.name} ${job?.id} failed:`, error);
      captureException(error);
    });

    // Cron slot from the registry, never `every:` (epoch-anchored).
    await getVolumeForecastQueue().upsertJobScheduler('volume-forecast', { pattern: jobSchedule('volume-forecast') }, {
      name: SCAN_JOB, data: {}, opts: { removeOnComplete: { count: 5 }, removeOnFail: { count: 10 } },
    });

    console.log(`${LOG_PREFIX} Worker initialized`);
  } catch (error) {
    console.error(`${LOG_PREFIX} Failed to initialize:`, error);
    throw error;
  }
}

export async function shutdownVolumeForecastWorker(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
  if (queue) {
    await queue.close();
    queue = null;
  }
}
