/**
 * Event deliveries that are still owed.
 *
 * In the default mode the handlers of an event run in the process that
 * publishes it (services/eventBus.ts). This module keeps what is left to do in
 * Postgres (`event_delivery_receipts`), so that a handler that fails, Redis that
 * is away, or a process that ends too early, does not lose the event:
 *
 *  - **Redis was away.** `storeUnpublishedEvent` stores the whole event
 *    (subscriber '*'), in the caller's transaction when there is one, and the
 *    regular pass publishes it.
 *  - **A handler failed.** `recordFailedDeliveries` stores one row per failed
 *    subscriber with the event. The regular pass runs only that handler again.
 *    Handlers that succeeded are not run again, and nothing waits behind the row.
 *  - **An event announces rows of the same transaction.** `stageEvents` stores
 *    the event with them (subscriber '*'), publishes it after the commit and
 *    settles the row. If the process ends in between, the pass publishes it.
 *
 * A repeat has the id of the first time: it is the same event to every consumer
 * that keeps track of ids.
 *
 * LIMITS. A failed handler runs again after 1, 5, 10 and 15 minutes, so five
 * runs in about half an hour, and never later than an hour after the first: a
 * handler can start a script on a device, which must not happen hours late. A
 * stored event is published for up to 24 hours. After that the row stays
 * `failed` with its reason (30 days), and it is logged and counted.
 *
 * SPEED. The pass is started by the ticket outbox tick, every five seconds in one of
 * the worker processes. It publishes WHOLE_EVENT_LANES stored events at the same time, so a long list is worked off
 * at a steady pace and not all at once. Every handler with owed deliveries has a
 * lane of its own: one that is slow or hangs holds up only itself.
 *
 * ORDER. Stored events are published in the order they occurred, and in one process
 * those about one device, alert or ticket strictly one after the other. With a long
 * list a second worker process can take the next part of it at the same time, and an
 * event that happens in the seconds after Redis is back can overtake the list. So a
 * handler reads the present state, as it must for a repeated event. An event that had
 * to be repeated can reach that one handler after a later event.
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { isPgForeignKeyViolation, isTransientLockError } from '../utils/pgErrors';
import { assertInTransaction, db, joinHeldTransaction, runAfterDbContextCommit, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { eventDeliveryReceipts } from '../db/schema/eventDispatch';
import { organizations } from '../db/schema/orgs';
import { eventDispatchMode } from '../config/env';
import { safeErrorMessage } from './aiModels/safeDbError';
import { currentFlowExecutionFrame } from './flows/flowExecutionContext';
import { captureException } from './sentry';
import { recordEventDeliveryRetry } from './eventOutboxMetrics';
import { getSubscriberById, isEventTooOldFor } from './eventSubscriberRegistry';
import { isSubscriberId } from './eventSubscriberIds';
import { runEventHandler, whenHandlerEnds } from './eventHandlerRun';
import { getRedisConnection } from './redis';
import { isRedisUnavailable } from './redisWait';
import type { BreezeEvent, EventType, PublishOptions } from './eventBus';

/** `subscriber_id` of a row that stands for the whole event. */
export const WHOLE_EVENT = '*';

/** Wait after the first, second, ... failed run. No entry left: no further run. */
export const HANDLER_RETRY_WAIT_SECONDS = [60, 300, 600, 900] as const;
const HANDLER_RETRY_MAX_AGE_MS = 60 * 60 * 1000;
const STAGED_EVENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** A stored event is first left to the process that stored it. */
const STAGED_EVENT_GRACE_SECONDS = 60;
/** How long a pass has a row before another worker may take it over. */
const CLAIM_SECONDS = 5 * 60;
/** How long the pass waits for one handler. */
const HANDLER_WAIT_MS = 30 * 1000;
/** Stored events that are published at the same time. */
const WHOLE_EVENT_LANES = 8;
const WHOLE_EVENT_BATCH = 100;
/** Handlers that run owed deliveries at the same time, each its own. */
const MAX_HANDLER_LANES = 8;
/** One turn of a lane; what is left waits for the next tick. */
const LANE_BUDGET_MS = 20_000;
const HANDLER_LANE_LIMIT = 50;
/** Rows one statement stores. */
const STORE_BATCH = 500;
const MAX_ERROR_LENGTH = 500;

export interface DeliveryFailure {
  subscriberId: string;
  error: unknown;
}

const seconds = (n: number): SQL => sql`${n} * interval '1 second'`;

/** As jsonb takes it: no NUL characters and no half characters. */
const cleanText = (text: string): string => text.replaceAll('\u0000', '').replace(LONE_SURROGATE, '\ufffd');
const jsonSafe = (value: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(value), (_key, part: unknown) => {
  if (typeof part === 'string') return cleanText(part);
  if (part === null || typeof part !== 'object' || Array.isArray(part)) return part;
  return Object.fromEntries(Object.entries(part).map(([key, inner]) => [cleanText(key), inner]));
}) as Record<string, unknown>;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

const errorText = (error: unknown): string =>
  (error instanceof Error ? safeErrorMessage(error) : String(error)).slice(0, MAX_ERROR_LENGTH);

function reportGivenUp(row: { eventId: string; subscriberId: string; eventType: string; orgId: string; attempts: number }, reason: string): void {
  recordEventDeliveryRetry(row.subscriberId, 'given_up');
  const detail = JSON.stringify({ errorId: 'EVENT_DELIVERY_GIVEN_UP', ...row, reason });
  console.error('[EventOutbox] delivery given up', detail);
  captureException(new Error(`Event delivery given up: ${row.eventType} to ${row.subscriberId}`), undefined, {
    errorId: 'EVENT_DELIVERY_GIVEN_UP', eventId: row.eventId, orgId: row.orgId,
  });
}

/**
 * Store that these subscribers still need `event`. Throws when it cannot be
 * stored, so that a publisher with an outbox keeps its row.
 */
export async function recordFailedDeliveries(event: BreezeEvent, failures: readonly DeliveryFailure[]): Promise<void> {
  if (failures.length === 0) return;
  // In shadow mode the mirror row of this event and subscriber is a 'shadow' row.
  const mode = eventDispatchMode() === 'shadow' ? 'shadow' : 'local';
  try {
    await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      for (const failure of failures) {
        const lastError = errorText(failure.error);
        await db.insert(eventDeliveryReceipts).values({
          eventId: event.id, subscriberId: failure.subscriberId, orgId: event.orgId, eventType: event.type,
          mode, status: 'failed', attempts: 1, lastError,
          event: jsonSafe(event),
          nextAttemptAt: sql`now() + ${seconds(HANDLER_RETRY_WAIT_SECONDS[0])}`,
        }).onConflictDoUpdate({
          target: [eventDeliveryReceipts.eventId, eventDeliveryReceipts.subscriberId],
          // The router's mirror row of the shadow mode becomes the owed delivery.
          // Any other row stays: a delivery that is already owed keeps its own
          // schedule, and one that succeeded or was given up is done.
          set: {
            status: 'failed', attempts: 1, lastError, updatedAt: sql`now()`,
            event: sql`excluded.event`, nextAttemptAt: sql`excluded.next_attempt_at`,
          },
          setWhere: sql`${eventDeliveryReceipts.status} = 'planned' AND ${eventDeliveryReceipts.nextAttemptAt} IS NULL`,
        });
      }
    }, 'eventOutbox.recordFailed'));
  } catch (error) {
    // The organization was removed meanwhile: nobody is left to deliver to.
    if (isPgForeignKeyViolation(error)) {
      console.warn('[EventOutbox] organization of a failed delivery is gone', JSON.stringify({ eventId: event.id, orgId: event.orgId }));
      return;
    }
    throw error;
  }
  for (const failure of failures) recordEventDeliveryRetry(failure.subscriberId, 'stored');
}

/**
 * A run that counted as failed, because nobody waited for it any longer, did
 * finish: the handler does not run again. `attempts` is the number of that run; a
 * later one that has begun since then goes its own way.
 */
export async function settleLateSuccess(eventId: string, subscriberId: string, attempts: number): Promise<void> {
  await runOutsideDbContext(() => withSystemDbAccessContext(() => db.update(eventDeliveryReceipts)
    .set({ status: 'delivered', deliveredAt: sql`now()`, lastError: null, nextAttemptAt: null, event: null, updatedAt: sql`now()` })
    .where(and(
      eq(eventDeliveryReceipts.eventId, eventId), eq(eventDeliveryReceipts.subscriberId, subscriberId),
      eq(eventDeliveryReceipts.status, 'failed'), eq(eventDeliveryReceipts.attempts, attempts),
    )), 'eventOutbox.settleLate'));
}

export interface StagedEvent {
  type: EventType;
  orgId: string;
  payload: Record<string, unknown>;
  source: string;
  /** `eventId` is required: see `stableEventId`. */
  options: PublishOptions & { eventId: string };
  /** The id was made for this one publish, so the row is not needed any more once it is out. */
  generatedId?: true;
}

type UnpublishedEvent = { eventId: string; orgId: string; eventType: string; dueAt: string; event: Record<string, unknown> };

let eventsStored = 0;
/** The time of the event, so that the pass takes them in order; events of the same millisecond get the next microseconds. */
function dueInOrder(occurredAt: string): string {
  const at = new Date(Math.min(Date.parse(occurredAt), Date.now())).toISOString();
  return `${at.slice(0, -1)}${String(eventsStored++ % 1000).padStart(3, '0')}Z`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Store an event that could not be published. In the caller's transaction when it
 * still holds one, so the event and the change that it announces stay together;
 * otherwise in a transaction of its own. Rejects when it cannot be stored.
 *
 * A few events belong to a partner and not to an organization, and an organization
 * that is being merged is locked. They get no row: this process publishes them
 * itself once Redis is back.
 */
export async function storeUnpublishedEvent(event: BreezeEvent, about: { generatedId: boolean }, cause: unknown): Promise<void> {
  const { timestamp, ...metadata } = event.metadata;
  const stored: StagedEvent = {
    type: event.type, orgId: event.orgId, payload: event.payload, source: event.source,
    options: { ...metadata, eventId: event.id, occurredAt: timestamp, priority: event.priority, siteId: event.siteId },
    ...(about.generatedId ? { generatedId: true as const } : {}),
  };
  if (await storeRow({ eventId: event.id, orgId: event.orgId, eventType: event.type, dueAt: dueInOrder(timestamp), event: jsonSafe(stored) })) {
    noteStored(cause);
    return;
  }
  void publishWhenRedisIsBack(stored);
}

async function storeRow(row: UnpublishedEvent): Promise<boolean> {
  if (!UUID.test(row.orgId)) return false;
  try {
    const ids = await joinHeldTransaction(() => insertUnpublished([row]));
    if (ids?.length === 1) return true;
  } catch (error) {
    // The caller's transaction is broken; it was before, or it is now.
    console.error('[EventOutbox] an event could not be stored in the transaction of its change', row.eventId, error);
  }
  return storeOutside(row);
}

/**
 * Returns the ids that were stored: not those that were stored before, and not
 * those of an organization that does not exist or that this scope cannot see.
 * Those are left out by the SELECT, because an error would spoil the caller's
 * transaction.
 */
async function insertUnpublished(rows: readonly UnpublishedEvent[]): Promise<string[]> {
  const stored = await db.execute<{ eventId: string }>(sql`
    INSERT INTO ${eventDeliveryReceipts} (event_id, subscriber_id, org_id, event_type, mode, status, event, next_attempt_at)
    SELECT r."eventId", ${WHOLE_EVENT}, r."orgId", r."eventType", 'local', 'planned', r.event, r."dueAt"
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb)
        AS r("eventId" text, "orgId" uuid, "eventType" text, "dueAt" timestamptz, event jsonb)
      JOIN ${organizations} AS o ON o.id = r."orgId"
     WHERE public.breeze_has_org_access(r."orgId")
    ON CONFLICT DO NOTHING
    RETURNING event_id AS "eventId"`);
  return stored.map((row) => row.eventId);
}

type WaitingStore = { row: UnpublishedEvent; done: (stored: boolean) => void; failed: (error: unknown) => void };
const waitingStores: WaitingStore[] = [];
let storing: Promise<void> | null = null;

/** Store in a transaction of its own; false when the organization does not exist or is locked. Many at the same time share one. */
function storeOutside(row: UnpublishedEvent): Promise<boolean> {
  return new Promise<boolean>((done, failed) => {
    waitingStores.push({ row, done, failed });
    storing ??= (async () => {
      // Cleared in the same turn in which the list was found empty.
      try {
        while (waitingStores.length > 0) await storeTogether(waitingStores.splice(0, STORE_BATCH));
      } finally {
        storing = null;
      }
    })();
  });
}

async function storeTogether(batch: readonly WaitingStore[]): Promise<void> {
  const orgIds = [...new Set(batch.map((item) => item.row.orgId.toLowerCase()))];
  try {
    const known = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      await db.execute(sql`SELECT set_config('lock_timeout', '3s', true)`);
      await insertUnpublished(batch.map((item) => item.row));
      const orgs = await db.select({ id: organizations.id }).from(organizations).where(inArray(organizations.id, orgIds));
      return new Set(orgs.map((org) => org.id));
    }, 'eventOutbox.store'));
    for (const item of batch) item.done(known.has(item.row.orgId.toLowerCase()));
  } catch (error) {
    if (orgIds.length > 1) {
      // One of them is at fault, for example because it is being merged and its
      // row is locked. The others are stored without it.
      for (const orgId of orgIds) await storeTogether(batch.filter((item) => item.row.orgId.toLowerCase() === orgId));
    } else if (isTransientLockError(error)) {
      // This process publishes them itself, like events without an organization.
      for (const item of batch) item.done(false);
    } else if (batch.length > 1) {
      for (const item of batch) await storeTogether([item]);
    } else {
      batch[0]!.failed(error);
    }
  }
}

let storedSinceNote = 0;
let noteTimer: ReturnType<typeof setTimeout> | null = null;
/** One line for all events of ten seconds. */
function noteStored(cause: unknown): void {
  storedSinceNote += 1;
  recordEventDeliveryRetry(WHOLE_EVENT, 'stored');
  if (noteTimer) return;
  const reason = errorText(cause);
  noteTimer = setTimeout(() => {
    console.warn(`[EventOutbox] ${storedSinceNote} event(s) could not be published and are stored for the next pass: ${reason}`);
    storedSinceNote = 0;
    noteTimer = null;
  }, 10_000);
  noteTimer.unref();
}

/** Tries every second for up to an hour, as long as the process runs. Never rejects. */
async function publishWhenRedisIsBack(event: StagedEvent): Promise<void> {
  console.warn('[EventOutbox] an event without a row waits for Redis in this process', event.type, event.options.eventId);
  const { getEventBus } = await import('./eventBus');
  for (let tries = 0; tries < 3_600; tries++) {
    await new Promise((resolve) => { setTimeout(resolve, 1_000).unref(); });
    try {
      await getEventBus().publishStored(event.type, event.orgId, event.payload, event.source, event.options);
      return;
    } catch (error) {
      if (!isRedisUnavailable(error)) {
        captureException(error, undefined, { errorId: 'event-without-row-not-published', eventType: event.type });
        console.error('[EventOutbox] an event without a row was not published', event.type, error);
        return;
      }
    }
  }
}

/**
 * Store events in the open transaction, together with the rows they announce,
 * and publish them once it has committed. An id that is already stored is not
 * stored or published a second time (receipts of delivered events are kept for
 * 7 days). Must be called inside a transaction.
 */
export async function stageEvents(events: readonly StagedEvent[]): Promise<void> {
  if (events.length === 0) return;
  assertInTransaction('stageEvents');
  const occurredAt = new Date().toISOString();
  // The publish runs outside a flow step, so the step's ancestry goes with the event.
  const frame = currentFlowExecutionFrame();
  const byId = new Map(events.map((event) => [event.options.eventId, {
    ...event, options: {
      ...event.options, occurredAt: event.options.occurredAt ?? occurredAt,
      ...(frame ? { flowRunId: frame.runId, flowChainDepth: frame.chainDepth } : {}),
    },
  }]));
  const stored: string[] = [];
  const all = [...byId.values()];
  for (let i = 0; i < all.length; i += 200) {
    const rows = await db.insert(eventDeliveryReceipts).values(all.slice(i, i + 200).map((event) => ({
      eventId: event.options.eventId, subscriberId: WHOLE_EVENT, orgId: event.orgId, eventType: event.type,
      mode: 'local', status: 'planned', event: jsonSafe(event),
      nextAttemptAt: sql`now() + ${seconds(STAGED_EVENT_GRACE_SECONDS)}`,
    }))).onConflictDoNothing().returning({ eventId: eventDeliveryReceipts.eventId });
    stored.push(...rows.map((row) => row.eventId));
  }
  if (stored.length === 0) return;
  runAfterDbContextCommit('eventOutbox.publishStaged', async () => {
    for (const eventId of stored) {
      try {
        const [row] = await claim(and(eq(eventDeliveryReceipts.eventId, eventId), eq(eventDeliveryReceipts.subscriberId, WHOLE_EVENT), eq(eventDeliveryReceipts.status, 'planned'))!);
        if (row && (await deliver(row)) === 'no_redis') return;
      } catch (error) {
        // The rows are durable; the regular pass takes over.
        captureException(error, undefined, { errorId: 'event-outbox-publish-staged-failed', eventId });
        console.error('[EventOutbox] publishing a stored event failed; the next pass repeats it', eventId, error);
      }
    }
  });
}

type ClaimedDelivery = {
  eventId: string;
  subscriberId: string;
  orgId: string;
  eventType: string;
  attempts: number;
  event: Record<string, unknown> | null;
  /** When it was due, in seconds. */
  dueAt: number;
  ageMs: number;
};

/** Take rows that match, the longest due first; nobody else runs them until the claim expires. */
async function claim(where: SQL, limit = 1): Promise<ClaimedDelivery[]> {
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => db.execute<ClaimedDelivery>(sql`
    WITH due AS (
      SELECT event_id, subscriber_id, next_attempt_at FROM ${eventDeliveryReceipts}
       WHERE ${where} AND next_attempt_at IS NOT NULL
       ORDER BY next_attempt_at LIMIT ${limit} FOR UPDATE SKIP LOCKED
    )
    UPDATE ${eventDeliveryReceipts} AS r
       SET status = 'delivering', attempts = r.attempts + 1, updated_at = now(),
           next_attempt_at = now() + ${seconds(CLAIM_SECONDS)}
      FROM due WHERE r.event_id = due.event_id AND r.subscriber_id = due.subscriber_id
    RETURNING r.event_id AS "eventId", r.subscriber_id AS "subscriberId", r.org_id AS "orgId",
      r.event_type AS "eventType", r.attempts, r.event,
      extract(epoch FROM due.next_attempt_at)::float8 AS "dueAt",
      (extract(epoch FROM now()::timestamp - r.created_at) * 1000)::float8 AS "ageMs"
  `), 'eventOutbox.claim'));
  // RETURNING gives no order.
  return [...rows].sort((a, b) => a.dueAt - b.dueAt);
}

/** Write the outcome of a run, unless another worker has taken the row over. */
async function settle(row: ClaimedDelivery, values: Partial<typeof eventDeliveryReceipts.$inferInsert> | Record<string, unknown>): Promise<void> {
  await runOutsideDbContext(() => withSystemDbAccessContext(() => db.update(eventDeliveryReceipts)
    .set({ ...values, updatedAt: sql`now()` } as never)
    .where(and(
      eq(eventDeliveryReceipts.eventId, row.eventId), eq(eventDeliveryReceipts.subscriberId, row.subscriberId),
      eq(eventDeliveryReceipts.status, 'delivering'), eq(eventDeliveryReceipts.attempts, row.attempts),
    )), 'eventOutbox.settle'));
}

const giveUp = async (row: ClaimedDelivery, reason: string): Promise<'given_up'> => {
  await settle(row, { status: 'failed', lastError: reason.slice(0, MAX_ERROR_LENGTH), nextAttemptAt: null, event: null });
  reportGivenUp({ eventId: row.eventId, subscriberId: row.subscriberId, eventType: row.eventType, orgId: row.orgId, attempts: row.attempts }, reason);
  return 'given_up';
};

/** Wait before run `attempts + 1`, or undefined when there is none. */
function nextWaitSeconds(row: ClaimedDelivery): number | undefined {
  if (row.subscriberId === WHOLE_EVENT) return Math.min(900, 60 * 2 ** Math.min(row.attempts - 1, 4));
  return HANDLER_RETRY_WAIT_SECONDS[row.attempts - 1];
}

async function run(row: ClaimedDelivery): Promise<'delivered' | 'too_old_for_subscriber'> {
  if (row.subscriberId === WHOLE_EVENT) {
    const { getEventBus } = await import('./eventBus');
    const stored = row.event as unknown as StagedEvent;
    // Several slow handlers can take longer than the claim.
    const renew = setInterval(() => {
      settle(row, { nextAttemptAt: sql`now() + ${seconds(CLAIM_SECONDS)}` }).catch(reportPass);
    }, 60_000);
    try {
      await getEventBus().publishStored(stored.type, row.orgId, stored.payload, stored.source, stored.options);
    } finally {
      clearInterval(renew);
    }
    return 'delivered';
  }
  const subscriber = isSubscriberId(row.subscriberId) ? getSubscriberById(row.subscriberId) : undefined;
  if (!subscriber) throw new UnknownSubscriberError(row.subscriberId);
  // The row follows its organization through a merge; the stored event does not.
  const event = { ...(row.event as unknown as BreezeEvent), orgId: row.orgId };
  if (isEventTooOldFor(subscriber, event)) return 'too_old_for_subscriber';
  await runEventHandler(getRedisConnection(), subscriber.handler, event, HANDLER_WAIT_MS);
  return 'delivered';
}

class UnknownSubscriberError extends Error {
  constructor(id: string) { super(`no subscriber "${id}" is registered`); }
}

/** `no_redis`: nothing happened, and the row is due as before. */
type Outcome = 'delivered' | 'failed' | 'given_up' | 'no_redis';

/** Run one claimed delivery and write down how it went. */
async function deliver(row: ClaimedDelivery): Promise<Outcome> {
  if (!row.event) return giveUp(row, 'the stored event is missing');
  const maxAge = row.subscriberId === WHOLE_EVENT ? STAGED_EVENT_MAX_AGE_MS : HANDLER_RETRY_MAX_AGE_MS;
  if (row.ageMs > maxAge) return giveUp(row, `not repeated: older than ${maxAge / 3_600_000} h`);
  // A worker that ended while it ran the handler leaves its run counted.
  if (row.subscriberId !== WHOLE_EVENT && row.attempts > HANDLER_RETRY_WAIT_SECONDS.length + 1) {
    return giveUp(row, 'the last run did not finish');
  }
  try {
    if (await run(row) === 'too_old_for_subscriber') return await giveUp(row, 'the event is too old for this subscriber');
  } catch (error) {
    if (row.subscriberId === WHOLE_EVENT && isRedisUnavailable(error)) {
      await giveBack(row);
      return 'no_redis';
    }
    const wait = error instanceof UnknownSubscriberError ? undefined : nextWaitSeconds(row);
    const message = errorText(error);
    if (wait === undefined) return giveUp(row, message);
    await settle(row, { status: 'failed', lastError: message, nextAttemptAt: sql`now() + ${seconds(wait)}` });
    whenHandlerEnds(error, { id: row.eventId, type: row.eventType as EventType, orgId: row.orgId }, row.subscriberId,
      () => settleLateSuccess(row.eventId, row.subscriberId, row.attempts));
    if (row.subscriberId !== WHOLE_EVENT) recordEventDeliveryRetry(row.subscriberId, 'failed');
    console.error('[EventOutbox] delivery failed again', JSON.stringify({
      errorId: 'EVENT_DELIVERY_RETRY_FAILED', eventId: row.eventId, eventType: row.eventType, orgId: row.orgId,
      subscriberId: row.subscriberId, attempts: row.attempts, nextInSeconds: wait, error: message,
    }));
    return 'failed';
  }
  if (row.subscriberId === WHOLE_EVENT && row.event.generatedId === true) await remove(row);
  else await settle(row, { status: 'delivered', deliveredAt: sql`now()`, lastError: null, nextAttemptAt: null, event: null });
  if (row.subscriberId !== WHOLE_EVENT || row.attempts > 1) recordEventDeliveryRetry(row.subscriberId, 'delivered');
  return 'delivered';
}

/** As if it had not been claimed. */
const giveBack = (row: ClaimedDelivery): Promise<void> =>
  settle(row, { status: 'planned', attempts: row.attempts - 1, nextAttemptAt: sql`to_timestamp(${row.dueAt}::float8)` });

/** Nobody asks again for an id that was made for one publish. */
async function remove(row: ClaimedDelivery): Promise<void> {
  await runOutsideDbContext(() => withSystemDbAccessContext(() => db.delete(eventDeliveryReceipts)
    .where(and(eq(eventDeliveryReceipts.eventId, row.eventId), eq(eventDeliveryReceipts.subscriberId, row.subscriberId))), 'eventOutbox.remove'));
}

export interface OwedDeliveriesResult { delivered: number; failed: number; givenUp: number }

const none = (): OwedDeliveriesResult => ({ delivered: 0, failed: 0, givenUp: 0 });
function count(result: OwedDeliveriesResult, outcome: Outcome): void {
  if (outcome === 'given_up') result.givenUp++;
  else if (outcome !== 'no_redis') result[outcome]++;
}

/** Set at shutdown: no lane takes another row. */
let stopping = false;

/** Events about one of these are published one after the other. */
function subjectOf(row: ClaimedDelivery): string {
  const payload = (row.event as unknown as StagedEvent | null)?.payload ?? {};
  for (const key of ['deviceId', 'alertId', 'ticketId', 'incidentId'] as const) {
    if (typeof payload[key] === 'string') return payload[key];
  }
  return row.orgId;
}

/** The lane of the whole events: a batch at a time, WHOLE_EVENT_LANES subjects at the same time. */
async function publishStoredEvents(budgetMs: number): Promise<OwedDeliveriesResult> {
  const result = none();
  const startedAt = Date.now();
  let redis = true;
  while (redis && !stopping && Date.now() - startedAt < budgetMs) {
    const rows = await claim(sql`subscriber_id = ${WHOLE_EVENT} AND next_attempt_at <= now()`, WHOLE_EVENT_BATCH);
    const claimedAt = Date.now();
    const subjects = new Map<string, ClaimedDelivery[]>();
    for (const row of rows) {
      const subject = subjectOf(row);
      const list = subjects.get(subject);
      if (list) list.push(row); else subjects.set(subject, [row]);
    }
    const waiting = [...subjects.values()];
    await Promise.all(Array.from({ length: Math.min(WHOLE_EVENT_LANES, waiting.length) }, async () => {
      for (let list = waiting.shift(); list; list = waiting.shift()) {
        for (const row of list) {
          // The rest goes back while the claim still holds.
          if (!redis || stopping || Date.now() - claimedAt > (CLAIM_SECONDS * 1000) / 2) { await giveBack(row); continue; }
          const outcome = await deliver(row);
          if (outcome === 'no_redis') redis = false;
          count(result, outcome);
        }
      }
    }));
    if (rows.length < WHOLE_EVENT_BATCH) break;
  }
  return result;
}

/** The lane of one handler: one row at a time, so that it holds only the row it runs. */
async function runHandlerLane(subscriberId: string, budgetMs: number): Promise<OwedDeliveriesResult> {
  const result = none();
  const startedAt = Date.now();
  for (let i = 0; i < HANDLER_LANE_LIMIT && !stopping && Date.now() - startedAt < budgetMs; i++) {
    const [row] = await claim(sql`subscriber_id = ${subscriberId} AND next_attempt_at <= now()`);
    if (!row) break;
    count(result, await deliver(row));
  }
  return result;
}

/** Handlers with deliveries that are due, the longest due first. */
async function handlersWithDueDeliveries(): Promise<string[]> {
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => db.execute<{ subscriberId: string }>(sql`
    SELECT subscriber_id AS "subscriberId" FROM ${eventDeliveryReceipts}
     WHERE next_attempt_at <= now() AND subscriber_id <> ${WHOLE_EVENT}
     GROUP BY subscriber_id ORDER BY min(next_attempt_at)`), 'eventOutbox.due'));
  return rows.map((row) => row.subscriberId);
}

/** One pass over everything that is due. */
export async function runOwedDeliveries(options: { budgetMs?: number } = {}): Promise<OwedDeliveriesResult> {
  const { budgetMs = LANE_BUDGET_MS } = options;
  const results = [await publishStoredEvents(budgetMs)];
  const subscribers = await handlersWithDueDeliveries();
  await Promise.all(Array.from({ length: Math.min(MAX_HANDLER_LANES, subscribers.length) }, async () => {
    for (let id = subscribers.shift(); id; id = subscribers.shift()) results.push(await runHandlerLane(id, budgetMs));
  }));
  return results.reduce((sum, part) => ({
    delivered: sum.delivered + part.delivered, failed: sum.failed + part.failed, givenUp: sum.givenUp + part.givenUp,
  }));
}

/** The lanes that run now in this process. */
const lanes = new Map<string, Promise<void>>();
let looking: Promise<void> | null = null;

function startLane(name: string, run: () => Promise<OwedDeliveriesResult>): void {
  if (lanes.has(name)) return;
  lanes.set(name, run()
    .then((result) => {
      if (result.delivered + result.failed + result.givenUp > 0) console.log('[EventOutbox] pass', JSON.stringify({ lane: name, ...result }));
    })
    .catch(reportPass)
    .finally(() => { lanes.delete(name); }));
}

function reportPass(error: unknown): void {
  console.error('[EventOutbox] pass failed', error);
  captureException(error);
}

/**
 * Start a lane for the stored events and one for each handler with something to
 * do, unless it still runs from an earlier tick. Never throws and never makes the
 * caller wait.
 */
export function startOwedDeliveriesPass(): void {
  if (stopping) return;
  startLane(WHOLE_EVENT, () => publishStoredEvents(LANE_BUDGET_MS));
  looking ??= handlersWithDueDeliveries()
    .then((ids) => {
      for (const id of ids) {
        if (lanes.size > MAX_HANDLER_LANES) break;
        startLane(id, () => runHandlerLane(id, LANE_BUDGET_MS));
      }
    })
    .catch(reportPass)
    .finally(() => { looking = null; });
}

/** End the lanes after the row they are at (shutdown). */
export async function finishOwedDeliveriesPass(): Promise<void> {
  stopping = true;
  try {
    await looking;
    await Promise.all(lanes.values());
  } finally {
    stopping = false;
  }
}
