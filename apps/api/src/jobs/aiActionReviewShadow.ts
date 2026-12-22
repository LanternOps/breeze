/**
 * AI auto mode, wave 1, the silent trial (#11990).
 *
 * Every 15 minutes: take a few AI tool calls that a person has already
 * approved, rejected or let expire, ask the action reviewer what it would have
 * answered, and store that for scripts/ai-action-review-report.ts. Nothing
 * here can delay, show or skip an approval card, and no route reads the result.
 *
 * Off unless BREEZE_AI_ACTION_REVIEW_SHADOW_PARTNER_IDS lists a partner. An
 * empty list makes no database read, no Redis call and no model call. The
 * worker itself is always constructed, like its neighbours.
 *
 * Several workers: BullMQ hands a tick to one of them, and a Redis lease keeps
 * a slow or re-run tick from paying for the same calls twice. The UNIQUE on
 * execution_id is the guarantee; the lease only saves money.
 *
 * Cost: at most AI_ACTION_REVIEW_DAILY_CAP reviews a day (UTC) over all
 * partners, counted from the stored rows.
 *
 * The model call runs outside any database context (#1105). A call the
 * reviewer could not answer is stored as a failure and not retried. Model and
 * budget are per customer, so after `no_model` or `budget` the customer's
 * other calls wait for the next tick. Storing that one refusal keeps the batch
 * moving: an unrecorded one would come back first in every tick.
 */
import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { aiActionReviewShadowPartnerIds } from '../config/env';
import { reviewAction } from '../services/aiActionReview/review';
import { countReviewsSince, saveReview } from '../services/aiActionReview/store';
import { buildActionReviewInput, findDecidedCalls } from '../services/aiActionReview/subject';
import { getBullMQConnection, getRedisConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';

export const AI_ACTION_REVIEW_QUEUE = 'ai-action-review-shadow';
export const AI_ACTION_REVIEW_BATCH = 10;
export const AI_ACTION_REVIEW_DAILY_CAP = 200;
const WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
/** No new review starts after this; the lease outlives it by more than one model call. */
export const AI_ACTION_REVIEW_TICK_BUDGET_MS = 5 * 60 * 1000;
const LEASE_KEY = 'ai-action-review-shadow:lease';
const LEASE_TTL_MS = 2 * AI_ACTION_REVIEW_TICK_BUDGET_MS;
const RELEASE_LEASE = "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) end return 0";

export interface ShadowTickResult { reviewed: number; failed: number; skipped: number }

let queue: Queue | null = null;
let worker: Worker | null = null;

export async function runAiActionReviewShadow(now: Date = new Date()): Promise<ShadowTickResult> {
  const result: ShadowTickResult = { reviewed: 0, failed: 0, skipped: 0 };
  const partnerIds = aiActionReviewShadowPartnerIds();
  if (partnerIds.size === 0) return result;

  const redis = getRedisConnection();
  const token = randomUUID();
  if (await redis.set(LEASE_KEY, token, 'PX', LEASE_TTL_MS, 'NX') !== 'OK') {
    console.warn('[AiActionReviewShadow] another run holds the lease; skipping this tick');
    return result;
  }
  try {
    await reviewPartners(partnerIds, now, result);
  } finally {
    await redis.eval(RELEASE_LEASE, 1, LEASE_KEY, token).catch((err: unknown) => {
      console.warn('[AiActionReviewShadow] lease not released; it expires by itself:', err);
    });
  }
  if (result.reviewed + result.failed + result.skipped > 0) {
    console.log(`[AiActionReviewShadow] reviewed=${result.reviewed} failed=${result.failed} skipped=${result.skipped}`);
  }
  return result;
}

async function reviewPartners(partnerIds: ReadonlySet<string>, now: Date, result: ShadowTickResult): Promise<void> {
  const startedAt = Date.now();
  const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  let remaining = AI_ACTION_REVIEW_DAILY_CAP - await countReviewsSince(midnight);
  const refusedOrgs = new Set<string>();
  let firstError: unknown;

  for (const partnerId of partnerIds) {
    if (remaining <= 0) break;
    const calls = await findDecidedCalls(partnerId, {
      since: new Date(now.getTime() - WINDOW_MS),
      limit: Math.min(AI_ACTION_REVIEW_BATCH, remaining),
    });
    for (const call of calls) {
      if (Date.now() - startedAt >= AI_ACTION_REVIEW_TICK_BUDGET_MS) return;
      if (refusedOrgs.has(call.orgId)) continue;
      try {
        const input = await buildActionReviewInput(call, partnerId);
        if (!input) { result.skipped++; continue; }
        const outcome = await reviewAction(input, {
          partnerId, orgId: call.orgId, idempotencyKey: `ai-action-review:${call.executionId}`,
        });
        remaining--;
        if (!(await saveReview(call, input, outcome))) result.skipped++;
        else if (outcome.kind === 'failed') result.failed++;
        else result.reviewed++;
        if (outcome.kind === 'failed' && (outcome.cause === 'no_model' || outcome.cause === 'budget')) {
          refusedOrgs.add(call.orgId);
          console.warn(`[AiActionReviewShadow] review refused (${outcome.cause}) for org ${call.orgId}; its other calls wait`);
        }
      } catch (err) {
        result.skipped++;
        console.error(`[AiActionReviewShadow] review of execution ${call.executionId} failed:`, err);
        if (firstError === undefined) {
          firstError = err;
          captureException(err instanceof Error ? err : new Error(String(err)));
        }
      }
    }
  }
}

export async function initializeAiActionReviewShadow(): Promise<void> {
  try {
    worker = new Worker(AI_ACTION_REVIEW_QUEUE, async () => runAiActionReviewShadow(), {
      connection: getBullMQConnection(), concurrency: 1,
    });
    attachWorkerObservability(worker, 'aiActionReviewShadow');
    worker.on('error', (error) => console.error('[AiActionReviewShadow] Worker error:', error));
    worker.on('failed', (job, error) => console.error(`[AiActionReviewShadow] Job ${job?.id} failed:`, error));

    queue ??= new Queue(AI_ACTION_REVIEW_QUEUE, { connection: getBullMQConnection() });
    for (const job of await queue.getRepeatableJobs()) await queue.removeRepeatableByKey(job.key);
    await queue.add('review-decided-calls', {}, {
      jobId: AI_ACTION_REVIEW_QUEUE,
      repeat: { pattern: jobSchedule('ai-action-review-shadow') },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 50 },
    });
    console.log('[AiActionReviewShadow] Worker initialized');
  } catch (error) {
    console.error('[AiActionReviewShadow] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownAiActionReviewShadow(): Promise<void> {
  if (worker) { await worker.close(); worker = null; }
  if (queue) { await queue.close(); queue = null; }
}
