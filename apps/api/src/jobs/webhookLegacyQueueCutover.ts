/**
 * Resumable cut-over from the retired Redis-list webhook queue (#10530).
 *
 * Before W1-B the delivery worker kept pending retries only in the Redis list
 * `breeze:webhooks:delivery` and moved exhausted jobs to `breeze:webhooks:dlq`.
 * Retry state now lives on the `webhook_deliveries` row, so on the first boot
 * after the upgrade this drains both lists; recovery resumes unfinished entries.
 *
 * Only the database is trusted. A queued entry names a delivery by id; when
 * that stored row is still waiting (or failed on the attempt the entry
 * recorded) it is re-driven through the BullMQ wake-up with its stored
 * generation, never one the entry carries. A dead-letter entry is dropped: the
 * old worker recorded every fan-out delivery as a row before sending, so its
 * failed row is already there for the manual-retry route, and nothing is
 * created from an entry's payload. The DLQ held org payloads that org erasure
 * could not reach; once drained they are gone from Redis.
 *
 * The cut-over runs to completion once. When a pass leaves no legacy list or
 * processing list behind, a completion marker is written and later boots and
 * recovery sweeps never read those list names again.
 * Safe to delete one release after it ships.
 */
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, withSystemDbAccessContext } from '../db';
import { webhookDeliveries, webhooks } from '../db/schema';
import { getRedisConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { enqueueWebhookAttempt } from './webhookDeliveryQueue';
import { webhookEditedSinceRecorded } from '../services/webhookDeliveryEditedSince';

const LEGACY_DELIVERY_LIST = 'breeze:webhooks:delivery';
const LEGACY_DLQ_LIST = 'breeze:webhooks:dlq';
const DRAIN_LIMIT = 100_000;
/** Written when a pass leaves no legacy list behind; the cut-over never runs again. */
const CUTOVER_COMPLETE_KEY = 'breeze:webhooks:legacy-cutover:complete';
// Only the fields that locate a stored delivery and its recorded attempt are
// read from an entry; its payload, generation and webhook config never are.
const legacyJobSchema = z.object({
  id: z.string().uuid(),
  webhookId: z.string().uuid(),
  attempts: z.number().int().min(0),
  nextRetryAt: z.string().optional(),
});
type LegacyJob = z.infer<typeof legacyJobSchema>;
const dlqSchema = z.object({ job: legacyJobSchema });

function parseEntry<T>(raw: string, schema: z.ZodType<T>): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parsedDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

type DrainCause = 'drained' | 'drainRowGone' | 'drainResolved';

async function redriveLegacyJob(job: LegacyJob, now: Date): Promise<DrainCause> {
  const wake = await withSystemDbAccessContext(async () => {
    const [row] = await db.select({
      id: webhookDeliveries.id,
      status: webhookDeliveries.status,
      attempts: webhookDeliveries.attempts,
      errorMessage: webhookDeliveries.errorMessage,
      nextRetryAt: webhookDeliveries.nextRetryAt,
      webhookGeneration: webhookDeliveries.webhookGeneration,
      approvalGeneration: webhooks.approvalGeneration,
      webhookEditedSinceRecorded: webhookEditedSinceRecorded,
    }).from(webhookDeliveries)
      .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
      .where(and(eq(webhookDeliveries.id, job.id), eq(webhookDeliveries.webhookId, job.webhookId)))
      .limit(1);
    if (!row) return 'drainRowGone' as const;
    if (row.status !== 'pending' && row.status !== 'scheduled'
      && (row.status !== 'failed' || row.attempts !== job.attempts || job.attempts < 1
        || row.errorMessage?.startsWith('superseded_by_edit:'))) return 'drainResolved' as const;
    // A row recorded without a generation is never sent to a configuration it
    // was not recorded for: once its webhook changed after the row was
    // recorded, it stays as it is (the upgrade backfill closes the unsent ones
    // the same way). Rows that are still waiting carry a generation by now.
    if (row.webhookGeneration === null && row.webhookEditedSinceRecorded) return 'drainResolved' as const;

    const runAt = row.status === 'pending' ? now : new Date(Math.max(
      (row.status === 'scheduled' ? row.nextRetryAt?.getTime() : parsedDate(job.nextRetryAt)?.getTime()) ?? now.getTime(),
      now.getTime()
    ));
    // A row recorded before deliveries carried a generation, on a webhook not
    // changed since, takes the webhook's current one: the one it was recorded for.
    const generation = row.webhookGeneration ?? row.approvalGeneration;
    const written = await db.update(webhookDeliveries)
      .set({
        ...(row.status === 'failed' ? { status: 'scheduled' as const, failedAt: null, nextRetryAt: runAt } : {}),
        webhookGeneration: sql`COALESCE(${webhookDeliveries.webhookGeneration}, ${generation})`,
      })
      .where(and(eq(webhookDeliveries.id, job.id), eq(webhookDeliveries.status, row.status), eq(webhookDeliveries.attempts, row.attempts)))
      .returning({ id: webhookDeliveries.id });
    if (!written.length) return 'drainResolved' as const;
    return {
      data: {
        deliveryId: job.id,
        webhookId: job.webhookId,
        generation,
        attemptsMade: row.attempts,
      },
      runAt,
    };
  }, 'webhookLegacyQueueCutover.redrive');
  if (typeof wake === 'string') return wake;
  // Commit before enqueuing. A failed enqueue keeps the Redis entry, and a
  // subsequent pass can re-drive the already-converted scheduled row.
  await enqueueWebhookAttempt(wake.data, wake.runAt);
  return 'drained';
}

/** A dead-letter entry is dropped; only whether its delivery is stored is counted. */
async function dropLegacyDlqEntry(entry: z.infer<typeof dlqSchema>): Promise<'dlqAlreadyPresent' | 'dlqDropped'> {
  return withSystemDbAccessContext(async () => {
    const [existing] = await db.select({ id: webhookDeliveries.id }).from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.id, entry.job.id), eq(webhookDeliveries.webhookId, entry.job.webhookId))).limit(1);
    return existing ? 'dlqAlreadyPresent' : 'dlqDropped';
  }, 'webhookLegacyQueueCutover.dropDlq');
}

const LEGACY_LISTS = [LEGACY_DELIVERY_LIST, LEGACY_DLQ_LIST] as const;
const processingKey = (key: string) => `${key}:cutover-processing`;

async function legacyListsExist(): Promise<boolean> {
  // Redis deletes empty lists; include in-flight entries left by an interrupted pass.
  return (await getRedisConnection().exists(...LEGACY_LISTS.flatMap(key => [key, processingKey(key)]))) > 0;
}

async function cutoverComplete(): Promise<boolean> {
  return (await getRedisConnection().get(CUTOVER_COMPLETE_KEY)) !== null;
}

/** True while the cut-over has not finished and a legacy list still holds entries. */
export async function legacyWebhookQueuesPending(): Promise<boolean> {
  if (await cutoverComplete()) return false;
  return legacyListsExist();
}

export interface LegacyWebhookQueueDrainSummary {
  drained: number;
  drainRowGone: number;
  drainResolved: number;
  dlqAlreadyPresent: number;
  dlqDropped: number;
  malformed: number;
  failed: number;
  truncated: boolean;
}

/**
 * Keep each entry in a processing list until its DB/enqueue work succeeds.
 * Interrupted entries are restored on the next pass, while failures move to
 * the far end of the source list so the remaining entries can still progress.
 */
export async function drainLegacyWebhookQueues(): Promise<LegacyWebhookQueueDrainSummary> {
  const counts: LegacyWebhookQueueDrainSummary = {
    drained: 0, drainRowGone: 0, drainResolved: 0,
    dlqAlreadyPresent: 0, dlqDropped: 0,
    malformed: 0, failed: 0, truncated: false,
  };
  if (await cutoverComplete()) return counts;
  const redis = getRedisConnection();
  let consecutiveFailures = 0;
  lists: for (const key of LEGACY_LISTS) {
    const processing = processingKey(key);
    while (await redis.lmove(processing, key, 'RIGHT', 'RIGHT') !== null) { /* restore interrupted entries */ }
    // Bound this pass to the entries present at its start. Requeued failures
    // must remain for a later sweep instead of hot-looping after other successes.
    const length = await redis.llen(key);
    const limit = Math.min(length, DRAIN_LIMIT);
    for (let i = 0; i < limit; i += 1) {
      const raw = await redis.lmove(key, processing, 'RIGHT', 'LEFT');
      if (raw === null) break;
      const job = key === LEGACY_DELIVERY_LIST ? parseEntry(raw, legacyJobSchema) : null;
      const entry = key === LEGACY_DLQ_LIST ? parseEntry(raw, dlqSchema) : null;
      try {
        const cause = job ? await redriveLegacyJob(job, new Date())
          : entry ? await dropLegacyDlqEntry(entry) : 'malformed';
        await redis.lrem(processing, 1, raw);
        counts[cause] += 1;
        consecutiveFailures = 0;
      } catch (error) {
        captureException(error instanceof Error ? error : new Error(String(error)));
        console.error(`[WebhookCutover] entry-failed ${JSON.stringify({
          errorId: 'WEBHOOK_LEGACY_QUEUE_ENTRY_FAILED', key,
          deliveryId: job?.id ?? entry?.job.id,
          error: error instanceof Error ? error.message : String(error),
        })}`);
        await redis.lmove(processing, key, 'LEFT', 'LEFT');
        counts.failed += 1;
        consecutiveFailures += 1;
        if (consecutiveFailures >= 10) {
          console.error(`[WebhookCutover] aborted ${JSON.stringify({
            errorId: 'WEBHOOK_LEGACY_QUEUE_CUTOVER_ABORTED', key, consecutiveFailures,
          })}`);
          break lists;
        }
      }
      if (i === DRAIN_LIMIT - 1 && length > DRAIN_LIMIT) counts.truncated = true;
    }
  }
  if (Object.values(counts).some(Boolean)) {
    console.warn(`[WebhookCutover] legacy-queues-drained ${JSON.stringify({ errorId: 'WEBHOOK_LEGACY_QUEUE_CUTOVER', ...counts })}`);
  }
  if (!await legacyListsExist()) await redis.set(CUTOVER_COMPLETE_KEY, new Date().toISOString());
  return counts;
}
