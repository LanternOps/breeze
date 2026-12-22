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
 * Cost: at most AI_ACTION_REVIEW_DAILY_CAP model calls a day (UTC) over all
 * partners, counted from the stored rows.
 *
 * The model call runs outside any database context (#1105).
 *
 * No answer. A failure that may pass is stored and asked again a day later, at
 * most three times (services/aiActionReview/attempts.ts). It also ends the
 * tick for that customer: the next call would meet the same missing model,
 * empty budget or silent provider, and each unanswered call may leave a hold
 * on the customer's budget. The batch is then fetched again without them, so
 * their calls do not hold up anybody else's. A customer who still carries such
 * a hold is left out from the start (orgsWithOpenHold).
 */
import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { aiActionReviewShadowPartnerIds } from '../config/env';
import { REVIEW_RETRY_AFTER_MS, isTemporary, modelWasAsked, reviewKey } from '../services/aiActionReview/attempts';
import { reviewAction } from '../services/aiActionReview/review';
import { countModelCallsSince, orgsWithOpenHold, saveReview } from '../services/aiActionReview/store';
import { buildActionReviewInput, findDecidedCalls, type DecidedCall } from '../services/aiActionReview/subject';
import { safeErrorMessage } from '../services/aiModels/safeDbError';
import { getBullMQConnection, getRedisConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';

export const AI_ACTION_REVIEW_QUEUE = 'ai-action-review-shadow';
/** Model calls per partner and tick. */
export const AI_ACTION_REVIEW_BATCH = 10;
/** Fetches per partner and tick; each one after the first leaves out customers that just failed. */
export const AI_ACTION_REVIEW_MAX_FETCHES = 5;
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

interface Tick {
  now: Date;
  result: ShadowTickResult;
  /** Customers not to ask about again in this tick. */
  stopped: Set<string>;
  /** Model calls left today. */
  remaining: number;
  timeIsUp: () => boolean;
  reported: boolean;
}

async function reviewPartners(partnerIds: ReadonlySet<string>, now: Date, result: ShadowTickResult): Promise<void> {
  const startedAt = Date.now();
  const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const tick: Tick = {
    now, result, stopped: new Set(await orgsWithOpenHold()),
    remaining: AI_ACTION_REVIEW_DAILY_CAP - await countModelCallsSince(midnight),
    timeIsUp: () => Date.now() - startedAt >= AI_ACTION_REVIEW_TICK_BUDGET_MS,
    reported: false,
  };
  for (const partnerId of partnerIds) await reviewPartner(partnerId, tick);
}

async function reviewPartner(partnerId: string, tick: Tick): Promise<void> {
  let batch = AI_ACTION_REVIEW_BATCH;
  for (let fetches = 0; fetches < AI_ACTION_REVIEW_MAX_FETCHES; fetches++) {
    const limit = Math.min(batch, tick.remaining);
    if (limit <= 0 || tick.timeIsUp()) return;
    const calls = await findDecidedCalls(partnerId, {
      since: new Date(tick.now.getTime() - WINDOW_MS),
      retryBefore: new Date(tick.now.getTime() - REVIEW_RETRY_AFTER_MS),
      limit,
      excludeOrgIds: [...tick.stopped],
    });
    const stoppedBefore = tick.stopped.size;
    for (const call of calls) {
      if (tick.timeIsUp()) return;
      if (tick.stopped.has(call.orgId)) continue;
      if (await reviewCall(call, partnerId, tick)) { batch--; tick.remaining--; }
    }
    // Without a customer to leave out, the next fetch would bring nothing new.
    if (tick.stopped.size === stoppedBefore) return;
  }
}

/** True when a model was asked. Never throws. */
async function reviewCall(call: DecidedCall, partnerId: string, tick: Tick): Promise<boolean> {
  const { result, stopped } = tick;
  let asked = false;
  try {
    const input = await buildActionReviewInput(call, partnerId);
    if (!input) { result.skipped++; return false; }
    const outcome = await reviewAction(input, { partnerId, orgId: call.orgId, idempotencyKey: reviewKey(call) });
    const failure = outcome.kind === 'failed' ? outcome.cause : null;
    asked = modelWasAsked(failure);
    if (isTemporary(failure)) {
      stopped.add(call.orgId);
      console.warn(`[AiActionReviewShadow] no review for org ${call.orgId} (${failure}); its other calls wait for a later tick`);
    }
    if (!(await saveReview(call, input, outcome))) result.skipped++;
    else if (failure) result.failed++;
    else result.reviewed++;
  } catch (err) {
    result.skipped++;
    // A failed statement carries its values, and one of them is the reviewer's sentence about the conversation.
    console.error(`[AiActionReviewShadow] review of execution ${call.executionId} failed: ${safeErrorMessage(err)}`);
    if (!tick.reported) {
      tick.reported = true;
      // Sentry gets the class, the stack and the SQLSTATE: services/sentry.ts drops every message and value.
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }
  return asked;
}

export async function initializeAiActionReviewShadow(): Promise<void> {
  try {
    worker = new Worker(AI_ACTION_REVIEW_QUEUE, async () => runAiActionReviewShadow(), {
      connection: getBullMQConnection(), concurrency: 1,
    });
    attachWorkerObservability(worker, 'aiActionReviewShadow');
    worker.on('error', (error) => console.error('[AiActionReviewShadow] Worker error:', error));
    worker.on('failed', (job, error) => console.error(`[AiActionReviewShadow] Job ${job?.id} failed: ${safeErrorMessage(error)}`));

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
