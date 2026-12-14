import { Queue, Worker } from 'bullmq';
import { sql } from 'drizzle-orm';
import { getBullMQConnection } from '../services/redis';
import { recordRetentionRun } from '../services/retentionMetrics';
import { captureException } from '../services/sentry';
import { pruneInCtidBatches, warnOnRetentionBacklog } from './retentionBatch';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';

const QUEUE_NAME = 'helper-principal-token-retention';
const TABLE = 'helper_principal_tokens';
let queue: Queue | null = null;
let worker: Worker | null = null;

export async function runHelperPrincipalTokenRetention() {
  const result = await pruneInCtidBatches({
    table: TABLE,
    where: sql`coalesce(revoked_at, expires_at) < now() - interval '31 days'`,
    batchSize: 1000,
    // Up to one million issuances per daily run, releasing the lock and
    // connection after each batch. Report any remaining backlog.
    maxBatches: 1000,
    label: 'helperPrincipalTokenRetention',
  });
  warnOnRetentionBacklog('[HelperPrincipalTokenRetention]', TABLE, result);
  recordRetentionRun('helper_principal_token_retention', { rowsDeleted: result.deleted, incomplete: result.hasMore });
  return result;
}

export async function initializeHelperPrincipalTokenRetention(): Promise<void> {
  if (worker) return;
  queue = new Queue(QUEUE_NAME, { connection: getBullMQConnection() });
  worker = new Worker(QUEUE_NAME, runHelperPrincipalTokenRetention, { connection: getBullMQConnection(), concurrency: 1 });
  attachWorkerObservability(worker, 'helperPrincipalTokenRetention');
  worker.on('failed', (_job, err) => captureException(err));
  worker.on('error', err => captureException(err));
  try {
    await queue.upsertJobScheduler(QUEUE_NAME, { pattern: jobSchedule('helper-principal-token-retention') }, {
      name: 'sweep',
      opts: { removeOnComplete: { count: 5 }, removeOnFail: { count: 10 } },
    });
  } catch (err) {
    await shutdownHelperPrincipalTokenRetention();
    throw err;
  }
}

export async function shutdownHelperPrincipalTokenRetention(): Promise<void> {
  await worker?.close();
  worker = null;
  await queue?.close();
  queue = null;
}
