import { Job, Queue, Worker } from 'bullmq';
import { and, eq, isNull, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import { db } from '../db';
import { ticketOutbox, type TicketOutboxEvent } from '../db/schema/ticketOutbox';
import { getBullMQConnection } from '../services/redis';
import { publishEvent, type EventType } from '../services/eventBus';
import { captureException } from '../services/sentry';
import { attachWorkerObservability } from './workerObservability';
import { emitTicketEvent, enqueueTicketEvent, type TicketEventInput } from '../services/ticketEvents';
import { stableEventId } from '../services/eventIds';
import { isRedisUnavailable } from '../services/redisWait';
import { finishOwedDeliveriesPass, startOwedDeliveriesPass } from '../services/eventOutbox';

/**
 * Drains the `ticket_outbox` transactional outbox (#3828 wave-6-3 task 2 —
 * docs/superpowers/plans/ai-mcp/2026-08-28-ai-agents-wave6-3-ticket-shadow.md)
 * onto the generic eventBus (`publishEvent`), with id-only payloads. This is a
 * direct clone of `intentOutboxPublisher.ts`'s claim → enqueue → mark-published
 * shape (same #1105 DB-context discipline — see that file's doc comment for
 * the full rationale) with two differences:
 *
 *  1. The target is `publishEvent` (live broadcast + local handler dispatch),
 *     not a dedicated BullMQ queue — `ticket_outbox` rows fan out to whichever
 *     eventBus subscribers exist (Task 3's durable ticket-helpdesk subscriber,
 *     webhookDelivery, automationWorker's wildcard handler, etc.), unlike
 *     intent_outbox's single named consumer.
 *  2. Six types reach bus subscribers (including wildcard webhooks and
 *     automations): ticket.created, ticket.commented, ticket.status_changed,
 *     ticket.updated, ticket.assigned and ticket.merged. Neither ticket.restored
 *     nor ticket.requester_replied reaches the bus. Restores simply drain,
 *     and requester replies only queue an internal notification job.
 *     A committed `ticket.assigned` or `ticket.created` row is ALSO what
 *     queues the assignee notification on the `ticket-events` queue (#7963 —
 *     see queueAssigneeNotification), before the row is published onto the
 *     bus.
 *
 * Payload shape: `{ ticketId, ...row.payload }`. `row.payload` was written
 * id-only by `ticketService.ts`'s `writeTicketOutbox` (structured ids/enum
 * labels only — commentId, assigneeId, from/to status — never
 * subject/description/resolutionNote/comment content), so this publisher
 * never needs to (and must never) fetch or forward ticket free-text itself.
 *
 * REPEATS. A row is published under an event id made from the row, so a repeat
 * is the same event to automations, flows, webhooks and notices. While a worker
 * publishes a row it holds it (`next_attempt_at`), and each row is marked right
 * after its publish. A publish that failed waits 10 s, 1, 5, 15 and 30 minutes;
 * after the sixth try the row is left alone and reported once. While Redis is
 * away the bus stores the event; a row that also queues a notice goes back, and no
 * try is counted. A HANDLER that
 * fails does not keep the row: the bus stores that one delivery
 * (services/eventOutbox.ts), and this file's tick also runs those.
 *
 * ORDER. Rows are published in the order they were written. A row whose publish
 * failed steps aside, so later events of the same ticket can overtake it.
 *
 * AGE. A row older than a day is not published any more: its automations would
 * act on a ticket that has long moved on. It is reported and kept for the
 * retention time, like a row that ran out of tries.
 */

const REAPER_QUEUE_NAME = 'ticket-outbox-publisher';
const PUBLISH_INTERVAL_MS = 5 * 1000; // every 5s
const MAX_PUBLISH_PER_RUN = 200;
/** Rows one claim takes; small, so that the last one is published well within CLAIM_SECONDS. */
const CLAIM_BATCH = 25;
/** After this another worker may take a claimed row over. */
const CLAIM_SECONDS = 5 * 60;
const HOLD_RENEW_MS = 60 * 1000;
const MAX_AGE_HOURS = 24;
// Rows with publish_attempts > this are considered stuck: logged as an alarm
// and left alone rather than retried forever. Exported so
// ticketOutboxRetention.ts's prune cutoff stays in sync with this threshold
// instead of duplicating the magic number (#4210).
export const MAX_PUBLISH_ATTEMPTS = 5;
/** Wait after the first, second, ... failed publish. */
const PUBLISH_RETRY_WAIT_SECONDS = [10, 60, 300, 900, 1800] as const;

// The bounded subset of TicketOutboxEvent that currently has a corresponding
// eventBus EventType literal. See the file doc comment above for why
// ticket.restored is intentionally NOT mapped here.
export const TICKET_OUTBOX_EVENT_BUS_TYPES: Partial<Record<TicketOutboxEvent, EventType>> = {
  'ticket.created': 'ticket.created',
  'ticket.commented': 'ticket.commented',
  'ticket.status_changed': 'ticket.status_changed',
  'ticket.updated': 'ticket.updated',
  'ticket.assigned': 'ticket.assigned',
  // #8972 ticket merge: { sourceTicketId, targetTicketId, sourceInternalNumber,
  // targetInternalNumber } on the survivor's row.
  'ticket.merged': 'ticket.merged',
};

type PublisherJobData = { type: 'publish-ticket-outbox'; queuedAt: string };

const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  if (typeof withSystem !== 'function') {
    throw new Error(
      '[TicketOutboxPublisher] withSystemDbAccessContext not available — publisher cannot run without system DB access',
    );
  }
  return withSystem(fn);
};

// #1105 — explicitly exits any DB access context before running `fn`. Used to
// wrap the enqueue loop so a Redis round-trip per row can never run while a
// pooled connection is pinned idle-in-transaction, even though `publishEvent`
// itself already does this internally (eventBus.ts's `publish()`) — belt and
// suspenders, matching the intentOutboxPublisher precedent exactly.
const runOutsideDbContext = <T>(fn: () => T): T => {
  const runOutside = dbModule.runOutsideDbContext;
  if (typeof runOutside !== 'function') {
    return fn();
  }
  return runOutside(fn);
};

let reaperQueue: Queue<PublisherJobData> | null = null;
let reaperWorker: Worker<PublisherJobData> | null = null;

function getQueue(): Queue<PublisherJobData> {
  if (!reaperQueue) {
    reaperQueue = new Queue<PublisherJobData>(REAPER_QUEUE_NAME, {
      connection: getBullMQConnection(),
    });
  }
  return reaperQueue;
}

type StuckOutboxRow = {
  id: number;
  ticket_id: string;
  event_type: string;
  publish_attempts: number;
};

type ClaimedOutboxRow = {
  id: number;
  org_id: string;
  ticket_id: string;
  event_type: string;
  payload: Record<string, unknown> | null;
  publish_attempts: number;
  created_at: string;
  too_old: boolean;
};

function extractRows<T>(result: unknown): T[] {
  const rows = (result as { rows?: T[] }).rows ?? (result as T[]);
  return Array.isArray(rows) ? rows : [];
}

export interface PublishOutboxResult {
  published: number;
  skipped: number;
}

/** Rows this process has already reported as stuck; the tick sees them every 5 s. */
const reportedStuckRows = new Set<number>();

/**
 * Phase 1 — DB-only work, each statement in its own short
 * `withSystemDbAccessContext` transaction (opened by the caller) so the held
 * connection never covers the enqueue loop.
 */
async function scanStuckOutboxRows(): Promise<StuckOutboxRow[]> {
  // Read-only alarm scan — never locked, never mutated.
  const stuck = await db.execute<StuckOutboxRow>(sql`
    SELECT id, ticket_id, event_type, publish_attempts
    FROM ${ticketOutbox}
    WHERE ${ticketOutbox.publishedAt} IS NULL
      AND ${ticketOutbox.publishAttempts} > ${MAX_PUBLISH_ATTEMPTS}
    ORDER BY ${ticketOutbox.id} ASC
    LIMIT ${MAX_PUBLISH_PER_RUN}
  `);
  const stuckRows = extractRows<StuckOutboxRow>(stuck);
  for (const row of stuckRows) {
    if (reportedStuckRows.has(row.id)) continue;
    // Bounded: the retention job deletes these rows, and the list is per process.
    if (reportedStuckRows.size >= 10_000) reportedStuckRows.clear();
    reportedStuckRows.add(row.id);
    const message =
      `[TicketOutboxPublisher] ticket_outbox row ${row.id} (ticket ${row.ticket_id}, `
      + `event ${row.event_type}) stuck at ${row.publish_attempts} publish attempts — skipping`;
    console.error(message);
    captureException(new Error(message));
  }
  return stuckRows;
}

/** Atomically claim due rows, hold them for CLAIM_SECONDS and bump publish_attempts. */
async function claimOutboxRows(): Promise<ClaimedOutboxRow[]> {
  const claimed = await db.execute<ClaimedOutboxRow>(sql`
    WITH due AS (
      SELECT id
      FROM ${ticketOutbox}
      WHERE ${ticketOutbox.publishedAt} IS NULL
        AND ${ticketOutbox.publishAttempts} <= ${MAX_PUBLISH_ATTEMPTS}
        AND (${ticketOutbox.nextAttemptAt} IS NULL OR ${ticketOutbox.nextAttemptAt} <= now())
      ORDER BY ${ticketOutbox.id} ASC
      LIMIT ${CLAIM_BATCH}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE ${ticketOutbox} AS o
    SET publish_attempts = o.publish_attempts + 1,
        next_attempt_at = now() + ${CLAIM_SECONDS} * interval '1 second'
    FROM due
    WHERE o.id = due.id
    RETURNING o.id, o.org_id, o.ticket_id, o.event_type, o.payload, o.publish_attempts,
      o.created_at, o.created_at < now() - ${MAX_AGE_HOURS} * interval '1 hour' AS too_old;
  `);
  // UPDATE ... RETURNING gives no order; publish in the order they were written.
  return extractRows<ClaimedOutboxRow>(claimed).sort((a, b) => Number(a.id) - Number(b.id));
}

/** The bus event of a row: the same id and time however often it is published. */
export function ticketOutboxEventIdentity(
  row: Pick<ClaimedOutboxRow, 'id' | 'ticket_id' | 'event_type' | 'created_at'>,
): { eventId: string; occurredAt: string } {
  const occurredAt = new Date(row.created_at).toISOString();
  // Every row is one event, so the row is the identity. Ticket, type and time
  // are in it because a restored database can hand out the same row id again.
  return { eventId: stableEventId('ticket-outbox', Number(row.id), row.ticket_id, row.event_type, occurredAt), occurredAt };
}

const optionalString = (value: unknown): string | null => (typeof value === 'string' ? value : null);

type CreatedTicketSource = Extract<TicketEventInput, { type: 'ticket.created' }>['payload']['source'];

/**
 * #7963: the assignee-notification job a committed `ticket.assigned` or
 * `ticket.created` row queues, or null when it queues none.
 *
 * assignTicket used to queue its job from inside the request transaction, so
 * a fast worker could read the PRE-commit assignee, conclude "reassigned
 * since" and drop the notification with no retry. createTicket did the same,
 * so a create that rolled back afterwards (a Partner API
 * `409 EXTERNAL_ID_CONFLICT`, any later failure in the request) still
 * notified the assignee of a ticket that never existed. Queuing from the
 * committed row fixes both: the worker only ever sees what committed. On a
 * create the worker notifies only the assignee, under the same dedupe key.
 *
 * The eventId is deterministic (`ticket-outbox-<row id>`): if a pass queues
 * the job but the row is not marked published, the next pass queues it again
 * and the worker's dedupe key (`ticket:<id>:assigned:<assignee>:<eventId>`)
 * suppresses the second notification.
 *
 * Null (the row still drains) when there is nobody to notify — an unassign,
 * revalidateTicketAssignee's eligibility clear, an unassigned create — and for
 * rows written before this change, which carry no actor fields: the service
 * had already queued their job itself, and queuing again under a new eventId
 * would notify twice.
 *
 * Pure, and exported so the producer→consumer contract test can feed a row
 * createTicket wrote through this exact mapping into the worker.
 */
export function assigneeNotificationFromOutboxRow(
  row: Pick<ClaimedOutboxRow, 'id' | 'org_id' | 'ticket_id' | 'event_type' | 'payload'>,
): TicketEventInput | null {
  if (row.event_type !== 'ticket.assigned' && row.event_type !== 'ticket.created') return null;
  const payload = row.payload ?? {};
  const assigneeId = optionalString(payload.assigneeId);
  if (!assigneeId || !('actorUserId' in payload)) return null;
  const common = {
    ticketId: row.ticket_id,
    orgId: row.org_id,
    partnerId: optionalString(payload.partnerId),
    actorUserId: optionalString(payload.actorUserId),
    actorPrincipalId: optionalString(payload.actorPrincipalId),
    eventId: `ticket-outbox-${row.id}`,
  };
  if (row.event_type === 'ticket.created') {
    return {
      type: 'ticket.created',
      ...common,
      payload: {
        internalNumber: optionalString(payload.internalNumber) ?? '',
        assigneeId,
        source: payload.source as CreatedTicketSource,
      },
    };
  }
  return { type: 'ticket.assigned', ...common, payload: { assigneeId } };
}

export function requesterReplyNotificationFromOutboxRow(
  row: Pick<ClaimedOutboxRow, 'id' | 'org_id' | 'ticket_id' | 'event_type' | 'payload'>,
): TicketEventInput | null {
  if (row.event_type !== 'ticket.requester_replied') return null;
  const { channel, commentId, previousTicketId, liveUserId } = row.payload ?? {};
  if (channel !== 'assist' && channel !== 'email' && channel !== 'portal') return null;
  return {
    type: row.event_type,
    ticketId: row.ticket_id,
    orgId: row.org_id,
    partnerId: null,
    actorUserId: null,
    eventId: `ticket-outbox-${row.id}`,
    payload: {
      channel,
      commentId: optionalString(commentId),
      previousTicketId: optionalString(previousTicketId),
      liveUserId: optionalString(liveUserId),
    },
  };
}

/** Throws when the job cannot be queued, so the caller leaves the row for the next pass. */
async function queueAssigneeNotification(row: ClaimedOutboxRow): Promise<void> {
  const job = assigneeNotificationFromOutboxRow(row);
  if (job) await enqueueTicketEvent(job);
}

/**
 * Phase 2 (PUBLISH) — no DB context. Caller must invoke this via
 * `runOutsideDbContext` so the Redis round-trip never runs while a pooled
 * connection is pinned idle-in-transaction (#1105). Throws when the event or a
 * notice could not be handed over; the whole row is then repeated under the same
 * ids. Only the note of a caller verification, at the end, is best effort.
 */
async function publishRow(row: ClaimedOutboxRow): Promise<void> {
  const busType = TICKET_OUTBOX_EVENT_BUS_TYPES[row.event_type as TicketOutboxEvent];
  // #7963: queue the assignee notification (assigned, created) before the
  // bus publish. Its eventId is deterministic, so when a later step of
  // this row fails and the next pass queues it again, the worker's dedupe
  // key suppresses the second notification.
  await queueAssigneeNotification(row);
  const reply = requesterReplyNotificationFromOutboxRow(row);
  if (reply) {
    await enqueueTicketEvent(reply);
  } else if (row.event_type === 'ticket.requester_replied') {
    const message = `[TicketOutboxPublisher] Invalid outbox row ${row.id} (${row.event_type})`;
    console.error(message);
    captureException(new Error(message));
  }
  // No eventBus mapping for this outbox event type (ticket.restored) —
  // the row still drains cleanly; there is simply nothing to publish.
  // See the file doc comment.
  if (!busType) return;
  // id-only by construction: ticketId + whatever id-only fields
  // ticketService.ts's writeTicketOutbox stored in row.payload (commentId,
  // assigneeId, actor and partner ids, from/to status labels — never
  // subject/description/content).
  await publishEvent(
    busType,
    row.org_id,
    { ticketId: row.ticket_id, ...(row.payload ?? {}) },
    'ticket-outbox-publisher',
    ticketOutboxEventIdentity(row),
  );
  // Caller verification (#6354): the outbox row is the durable record;
  // this post-commit emit is best-effort and never the transaction boundary.
  if (row.event_type === 'ticket.commented' && typeof row.payload?.verificationId === 'string' && typeof row.payload?.commentId === 'string') {
    await emitTicketEvent({
      type: 'ticket.commented',
      ticketId: row.ticket_id,
      orgId: row.org_id,
      partnerId: typeof row.payload.partnerId === 'string' ? row.payload.partnerId : null,
      eventId: `caller-${row.payload.verificationId}-${String(row.payload.event)}`,
      payload: { commentId: row.payload.commentId, isPublic: false, verificationId: row.payload.verificationId },
    });
  }
}

/**
 * Phase 3 — DB-only work, in its own short `withSystemDbAccessContext`
 * transaction opened by the caller. Only while this claim still holds the row
 * (`publish_attempts` is the claim's number): a worker that was overtaken
 * writes nothing.
 */
const claimedBy = (row: ClaimedOutboxRow) =>
  and(eq(ticketOutbox.id, row.id), eq(ticketOutbox.publishAttempts, row.publish_attempts), isNull(ticketOutbox.publishedAt));

/** A row whose publish takes long stays held, so that no other worker publishes it at the same time. */
async function whileHeld(row: ClaimedOutboxRow, publish: () => Promise<void>): Promise<void> {
  const renew = setInterval(() => {
    runWithSystemDbAccess(() => db.update(ticketOutbox)
      .set({ nextAttemptAt: sql`now() + ${CLAIM_SECONDS} * interval '1 second'` })
      .where(claimedBy(row))).catch((error: unknown) => {
      console.warn(`[TicketOutboxPublisher] could not hold row ${row.id} any longer:`, error);
    });
  }, HOLD_RENEW_MS);
  try {
    await publish();
  } finally {
    clearInterval(renew);
  }
}

async function markOutboxRowPublished(row: ClaimedOutboxRow): Promise<void> {
  await db
    .update(ticketOutbox)
    .set({ publishedAt: sql`now()`, nextAttemptAt: null })
    .where(claimedBy(row));
}

async function releaseFailedRow(row: ClaimedOutboxRow): Promise<void> {
  const wait = PUBLISH_RETRY_WAIT_SECONDS[row.publish_attempts - 1];
  await db
    .update(ticketOutbox)
    .set({ nextAttemptAt: wait === undefined ? null : sql`now() + ${wait} * interval '1 second'` })
    .where(claimedBy(row));
}

/** Give a row back as if it had not been claimed: Redis is away or the pass is slow, the row is not at fault. */
async function returnRow(row: ClaimedOutboxRow): Promise<void> {
  await db
    .update(ticketOutbox)
    .set({ publishAttempts: row.publish_attempts - 1, nextAttemptAt: sql`now() + interval '10 seconds'` })
    .where(claimedBy(row));
}

/** Out of tries on purpose: the stuck scan reports the row, retention removes it. */
async function retireOldRow(row: ClaimedOutboxRow): Promise<void> {
  await db
    .update(ticketOutbox)
    .set({ publishAttempts: MAX_PUBLISH_ATTEMPTS + 1, nextAttemptAt: null })
    .where(claimedBy(row));
}

/**
 * Single pass over `ticket_outbox`. Returns the number of rows successfully
 * published (including type-unmapped rows that were drained with no bus
 * publish) and the number of rows skipped as permanently stuck.
 *
 * Orchestrates its own DB-context boundaries (claim → publish → mark
 * published) so no caller may accidentally hold a DB transaction open across
 * the publish loop (#1105). Callers must invoke this directly, never wrapped
 * in an outer `withSystemDbAccessContext`.
 */
export async function publishOutboxRows(): Promise<PublishOutboxResult> {
  // Phase 1: short DB contexts that close before we return.
  const stuckRows = await runWithSystemDbAccess(scanStuckOutboxRows);
  let published = 0;
  let claimedTotal = 0;

  while (claimedTotal < MAX_PUBLISH_PER_RUN) {
    const rows = await runWithSystemDbAccess(claimOutboxRows);
    const claimedAt = Date.now();
    claimedTotal += rows.length;
    for (const [index, row] of rows.entries()) {
      if (Date.now() - claimedAt > (CLAIM_SECONDS * 1000) / 2) {
        // Slow handlers: give the rest back before another worker takes it over.
        console.warn(`[TicketOutboxPublisher] slow pass; ${rows.length - index} row(s) wait for the next one`);
        for (const waiting of rows.slice(index)) await runWithSystemDbAccess(() => returnRow(waiting));
        return { published, skipped: stuckRows.length };
      }
      if (row.too_old) {
        console.warn(`[TicketOutboxPublisher] ticket_outbox row ${row.id} (ticket ${row.ticket_id}, event ${row.event_type}) is older than ${MAX_AGE_HOURS} h; not published`);
        await runWithSystemDbAccess(() => retireOldRow(row));
        continue;
      }
      try {
        // Phase 2: explicitly outside any DB context — the claiming transaction
        // has already committed, but we exit defensively in case a future
        // caller nests `publishOutboxRows` inside its own context.
        await runOutsideDbContext(() => whileHeld(row, () => publishRow(row)));
      } catch (err) {
        if (isRedisUnavailable(err)) {
          console.warn(`[TicketOutboxPublisher] ${err.message}; ${rows.length - index} row(s) wait for the next pass`);
          for (const waiting of rows.slice(index)) await runWithSystemDbAccess(() => returnRow(waiting));
          return { published, skipped: stuckRows.length };
        }
        console.error(`[TicketOutboxPublisher] Failed to publish outbox row ${row.id}:`, err);
        captureException(err instanceof Error ? err : new Error(String(err)));
        // Leave published_at NULL; the attempt was counted by the claim.
        await runWithSystemDbAccess(() => releaseFailedRow(row));
        continue;
      }
      // Phase 3, row by row: a worker that ends here repeats one row at most.
      await runWithSystemDbAccess(() => markOutboxRowPublished(row));
      published += 1;
    }
    if (rows.length < CLAIM_BATCH) break;
  }

  if (claimedTotal >= MAX_PUBLISH_PER_RUN) {
    console.warn(
      `[TicketOutboxPublisher] Hit ${MAX_PUBLISH_PER_RUN}-item cap — backlog may be growing`,
    );
  }

  return { published, skipped: stuckRows.length };
}

function createWorker(): Worker<PublisherJobData> {
  return new Worker<PublisherJobData>(
    REAPER_QUEUE_NAME,
    async (_job: Job<PublisherJobData>) => {
      try {
        // Handlers that failed and events stored with their rows, for every
        // durable publisher. On its own: neither waits for the other, and an
        // error in the ticket outbox does not stop it.
        startOwedDeliveriesPass();
        // publishOutboxRows manages its own DB-context boundaries internally
        // (claim → publish → mark-published) — it must NOT be wrapped in an
        // outer withSystemDbAccessContext here, or the publish loop would run
        // inside a held transaction (#1105).
        const { published, skipped } = await publishOutboxRows();
        if (published > 0 || skipped > 0) {
          console.log(
            `[TicketOutboxPublisher] Published ${published} outbox row(s), ${skipped} stuck`,
          );
        }
        return { published, skipped };
      } catch (err) {
        console.error('[TicketOutboxPublisher] Run failed:', err);
        captureException(err instanceof Error ? err : new Error(String(err)));
        throw err;
      }
    },
    {
      connection: getBullMQConnection(),
      concurrency: 1,
    },
  );
}

async function scheduleRepeatableJob(): Promise<void> {
  const queue = getQueue();

  const repeatables = await queue.getRepeatableJobs();
  for (const job of repeatables) {
    if (job.name === 'publish-ticket-outbox') {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  await queue.add(
    'publish-ticket-outbox',
    { type: 'publish-ticket-outbox', queuedAt: new Date().toISOString() },
    {
      jobId: 'ticket-outbox-publisher',
      repeat: { every: PUBLISH_INTERVAL_MS },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 200 },
    },
  );
}

export async function initializeTicketOutboxPublisher(): Promise<void> {
  if (reaperWorker) return;

  reaperWorker = createWorker();
  attachWorkerObservability(reaperWorker, 'ticketOutboxPublisher');
  reaperWorker.on('error', (error) => {
    console.error('[TicketOutboxPublisher] Worker error:', error);
    captureException(error);
  });
  reaperWorker.on('failed', (job, error) => {
    console.error(`[TicketOutboxPublisher] Job ${job?.id} failed:`, error);
    captureException(error);
  });

  try {
    await scheduleRepeatableJob();
  } catch (err) {
    await reaperWorker.close();
    reaperWorker = null;
    throw err;
  }

  console.log('[TicketOutboxPublisher] Initialized');
}

export async function shutdownTicketOutboxPublisher(): Promise<void> {
  const worker = reaperWorker;
  const queue = reaperQueue;
  reaperWorker = null;
  reaperQueue = null;

  if (worker) {
    try {
      await worker.close();
    } catch (err) {
      console.error('[TicketOutboxPublisher] Error closing worker:', err);
    }
  }
  await finishOwedDeliveriesPass();
  if (queue) {
    try {
      await queue.close();
    } catch (err) {
      console.error('[TicketOutboxPublisher] Error closing queue:', err);
    }
  }
}
