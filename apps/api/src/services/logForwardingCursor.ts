/**
 * Forward the event logs of an organization to its log store, from a position in
 * `device_event_logs` (`log_forwarding_cursors`, one row per organization).
 *
 * The events are in Postgres before anything is forwarded, so the position is all
 * that has to be remembered. While the destination is away nothing piles up: not
 * in memory, not in Redis, and no table grows for it. When it is back, forwarding
 * goes on from the position.
 *
 * WHOSE EVENTS. The log store of an organization receives what its devices reported
 * while they belonged to it and forwarding was switched on, and nothing else. The
 * transaction that stores an event decides that and marks the event (`to_forward`).
 * A device that moves, and an organization that is merged into another one, take
 * their stored events along, and those lose the mark. So events that still waited
 * when their device moved go to neither store.
 *
 * WHAT CAN BE MISSED
 *  - Events that waited for more than FORWARD_MAX_AGE_HOURS (72 h, a long
 *    weekend): the position moves on, with a log line.
 *  - Events that the retention of the event logs removed first.
 *  - Events of an upload during which the setting could not be read or the position
 *    not be written: Breeze keeps them all the same (routes/agents/eventlogs.ts).
 *  - A single event the destination refuses, and events of one device that it
 *    refuses while it takes those of others; they are logged.
 *
 * WHAT CAN COME TWICE. A batch whose worker stopped between the answer and the
 * note of it, or during which an older event was committed (at most FORWARD_BATCH
 * events). The document id is the id of the event and the index that of the day it
 * was stored, so the repeat replaces the first copy. An event that the agent sent
 * without an event id is stored again when its upload is repeated; the id of its
 * document comes from what it says (`contentId`), so that is one document too.
 *
 * ORDER. Events are read in the order of `created_at`, the start of the storing
 * transaction, which is not the order in which they become visible. The position
 * still never passes an event that is not visible yet, because both sides lock the
 * row of the organization:
 *  - A transaction that stores events takes the lock as its last step, keeps it
 *    until it commits, and moves a position that is past its events back
 *    (`includeInForwarding`).
 *  - The worker takes the lock to move the position, and then looks once more
 *    whether there is an event up to there that it did not read (`advance`).
 * So a transaction that had the lock first is visible to the worker, and one that
 * gets it later finds the new position.
 *
 * DELAY. Events are read once they are COMMIT_LAG_SECONDS old. By then almost every
 * transaction has committed, and few batches are sent again.
 */
import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { assertInTransaction, db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { deviceEventLogs, devices, organizations, partners } from '../db/schema';
import { logForwardingCursors } from '../db/schema/logForwarding';
import { envInt } from '../utils/envInt';
import { safeErrorMessage } from './aiModels/safeDbError';
import { getOrgForwardingConfig, indexDay, isForwardingOn, resolveForwardingDestination, sendEventLogs, type DocumentPlace, type EventLogDocument } from './logForwarding';
import { captureMessage } from './sentry';

export const COMMIT_LAG_SECONDS = 120;
export const FORWARD_MAX_AGE_HOURS = 72;
export const FORWARD_BATCH = 500;
/** Wait after the first, second, ... failure; the last one repeats. */
const RETRY_WAIT_SECONDS = [60, 120, 300, 600, 900] as const;
/**
 * A receiver that refuses this many single events one after the other refuses
 * everything: that is a fault of the destination, not of the events.
 */
const MAX_REFUSED_IN_A_ROW = 5;
/** One organization's turn. A long backlog continues with the next tick. */
const RUN_BUDGET_MS = 45_000;
const CLAIM_SECONDS = 5 * 60;
const NIL_ID = '00000000-0000-0000-0000-000000000000';

const MAX_FIELD = 256;
const MAX_MESSAGE = 4096;
const MAX_DETAILS_BYTES = 16 * 1024;
const maxRequestBytes = (): number => envInt('LOG_FORWARDING_MAX_JOB_BYTES', 1_048_576);

const lag = sql`${COMMIT_LAG_SECONDS}::int * interval '1 second'`;

/** Join: the device of event `e`, when the event is one to forward and its device is in the organization. */
const ownDevice = () => sql`${devices} AS d ON d.id = e.device_id AND d.org_id = e.org_id AND e.to_forward`;

/**
 * Take the events of this transaction into the forwarding. Call it in the
 * transaction that stores them with `to_forward`, as its last statement: other
 * uploads of the organization, and its worker, wait from here until the commit.
 *
 * The first events give the organization its position. Later ones move the position
 * back when it is past them already; events in between are sent a second time, to
 * the same place. Otherwise the row is locked and not written.
 */
export async function includeInForwarding(orgId: string): Promise<void> {
  assertInTransaction('includeInForwarding');
  // now() is also the created_at of the events, and every id is above NIL_ID.
  await db.execute(sql`
    INSERT INTO ${logForwardingCursors} AS c (org_id, position_at, position_id)
    VALUES (${orgId}, now()::timestamp, ${NIL_ID}::uuid)
    ON CONFLICT (org_id) DO UPDATE SET position_at = excluded.position_at, position_id = excluded.position_id
      WHERE (c.position_at, c.position_id) > (excluded.position_at, excluded.position_id)`);
}

/**
 * Forget the position of organizations where forwarding was switched off, so that
 * it starts anew, not with a backlog, when it is switched on again. Asked every
 * minute, because an organization without events, or one that waits after a
 * failure, does not get a turn that would notice.
 */
export async function forgetSwitchedOff(): Promise<number> {
  const rows = await inSystem('logForwarding.switchedOff', () => db.select({
    orgId: logForwardingCursors.orgId,
    org: sql<unknown>`${organizations.settings}->'logForwarding'`, partner: sql<unknown>`${partners.settings}->'eventLogs'`,
  }).from(logForwardingCursors)
    .innerJoin(organizations, eq(organizations.id, logForwardingCursors.orgId))
    .innerJoin(partners, eq(partners.id, organizations.partnerId)));
  let forgotten = 0;
  for (const row of rows) {
    if (!resolveForwardingDestination(row.partner, row.org).config && await forget(row.orgId)) forgotten += 1;
  }
  return forgotten;
}

/**
 * Remove the position, unless forwarding is on. The setting is read with the row
 * locked: when it was switched on meanwhile, events that count on this position can
 * be stored already.
 */
const forget = (orgId: string): Promise<boolean> => inSystem('logForwarding.forget', async () => {
  const [row] = await db.select({ orgId: logForwardingCursors.orgId }).from(logForwardingCursors)
    .where(eq(logForwardingCursors.orgId, orgId)).for('update');
  if (!row || await isForwardingOn(orgId)) return false;
  await db.delete(logForwardingCursors).where(eq(logForwardingCursors.orgId, orgId));
  return true;
});

/** An organization is reported when its oldest event has waited for this long, a day before the first is left out. */
const REPORT_BEHIND_HOURS = 48;

/**
 * How far behind the forwarding is: the age in seconds of the oldest event that
 * waits, of all organizations; 0 when none waits. An organization that is far
 * behind is reported once, before its events are left out.
 */
export async function measureForwarding(): Promise<number> {
  const oldest = sql`
    CROSS JOIN LATERAL (
      SELECT extract(epoch FROM now()::timestamp - e.created_at)::float8 AS age FROM ${deviceEventLogs} AS e JOIN ${ownDevice()}
       WHERE e.org_id = c.org_id AND e.created_at >= c.position_at
         AND (e.created_at, e.id) > (c.position_at, c.position_id) AND e.created_at < now()::timestamp - ${lag}
       ORDER BY e.created_at, e.id LIMIT 1
    ) AS waiting`;
  const [seconds, behind] = await inSystem('logForwarding.measure', async () => {
    const [row] = await db.execute<{ seconds: number }>(sql`
      SELECT coalesce(max(waiting.age), 0)::float8 AS seconds FROM ${logForwardingCursors} AS c ${oldest}`);
    if ((row?.seconds ?? 0) < REPORT_BEHIND_HOURS * 3_600) return [row?.seconds ?? 0, []] as const;
    const rows = await db.execute<{ orgId: string; lastError: string | null }>(sql`
      WITH behind AS (
        SELECT c.org_id FROM ${logForwardingCursors} AS c ${oldest}
         WHERE c.behind_reported_at IS NULL AND waiting.age >= ${REPORT_BEHIND_HOURS}::int * 3600
      )
      UPDATE ${logForwardingCursors} AS c SET behind_reported_at = now() FROM behind WHERE c.org_id = behind.org_id
      RETURNING c.org_id AS "orgId", c.last_error AS "lastError"`);
    return [row!.seconds, rows] as const;
  });
  for (const row of behind) {
    console.warn('[logForwarding] an organization is far behind; events that waited for three days are left out', JSON.stringify({
      errorId: 'LOG_FORWARDING_BEHIND', orgId: row.orgId, lastError: row.lastError, maxAgeHours: FORWARD_MAX_AGE_HOURS,
    }));
  }
  if (behind.length > 0) captureMessage('event logs of an organization wait for more than two days', { eventCode: 'log_forwarding_behind', level: 'warning' });
  return seconds;
}

/** Organizations with events to forward, whose last failure is long enough ago. */
export async function organizationsToForward(limit = 1_000): Promise<string[]> {
  const rows = await inSystem('logForwarding.due', () => db.execute<{ orgId: string }>(sql`
    SELECT c.org_id AS "orgId"
      FROM ${logForwardingCursors} AS c
     -- The first event of each, not EXISTS: when many organizations are behind, that
     -- becomes a join that reads the whole table.
     CROSS JOIN LATERAL (
       SELECT 1 FROM ${deviceEventLogs} AS e
        WHERE e.org_id = c.org_id AND e.created_at >= c.position_at
          AND (e.created_at, e.id) > (c.position_at, c.position_id) AND e.created_at < now()::timestamp - ${lag}
        ORDER BY e.created_at, e.id LIMIT 1
     ) AS waiting
     WHERE c.next_attempt_at <= now()
       AND (c.claimed_until IS NULL OR c.claimed_until < now())
     ORDER BY c.next_attempt_at
     LIMIT ${limit}`));
  return rows.map((row) => row.orgId);
}

export interface ForwardResult {
  outcome: 'not_due' | 'switched_off' | 'done' | 'budget' | 'failed';
  sent: number;
  refused: number;
}

type Position = { positionAt: string; positionId: string };
type Claim = Position & { token: string; failures: number };
type EventRow = Position & {
  deviceId: string; eventId: string | null; hostname: string | null; category: string; level: string; source: string; message: string;
  timestamp: string; details: unknown;
};

/** One organization's turn: send batch after batch until nothing is left, the time is up, or a batch fails. */
export async function forwardOrganization(orgId: string, options: { budgetMs?: number } = {}): Promise<ForwardResult> {
  const claim = await claimOrganization(orgId);
  if (!claim) return { outcome: 'not_due', sent: 0, refused: 0 };
  try {
    return await takeTurn(orgId, claim, options.budgetMs ?? RUN_BUDGET_MS);
  } catch (error) {
    // Not the destination: its stored key cannot be read, or the database failed.
    await release(orgId, claim, safeErrorMessage(error));
    throw error;
  }
}

async function takeTurn(orgId: string, claim: Claim, budgetMs: number): Promise<ForwardResult> {
  const result: ForwardResult = { outcome: 'done', sent: 0, refused: 0 };
  // Short context for the read only: no connection is held during a request.
  const config = await inSystem('logForwarding.config', () => getOrgForwardingConfig(orgId));
  if (!config) {
    // When it is switched on again it starts anew, not with a backlog.
    if (await forget(orgId)) return { ...result, outcome: 'switched_off' };
    await release(orgId, claim, null); // on again
    return { ...result, outcome: 'budget' };
  }

  const startedAt = Date.now();
  let batch = FORWARD_BATCH;
  let refusedInARow = 0;
  /** Before the first of them. */
  let refusedFrom: Position = claim;
  for (;;) {
    if (Date.now() - startedAt >= budgetMs) { result.outcome = 'budget'; break; }
    const rows = await readEvents(orgId, claim, batch);
    if (rows.length === 0) break;
    // As many as fit in one request, and at least one. The rest is read again.
    const taken = fitRequest(rows, orgId);
    const last = rows[taken.count - 1]!;
    let refused = 0;
    if (taken.events.length > 0) {
      let outcome: Awaited<ReturnType<typeof sendEventLogs>>;
      try {
        outcome = await sendEventLogs(config, taken.events.map((event) => event.doc), orgId, (index) => taken.events[index]!.place);
      } catch (error) {
        await release(orgId, claim, safeErrorMessage(error));
        return { ...result, outcome: 'failed' };
      }
      if (outcome.refused !== undefined) {
        const status = typeof outcome.refused === 'object' ? outcome.refused.status : undefined;
        const everyItem = typeof outcome.refused === 'object' && outcome.refused.everyItem === true;
        if (everyItem && await takesOtherDevices(config, orgId, last, taken.events, status)) {
          // These events are at fault. They are skipped, like a single one.
          refusedInARow = 0;
        } else {
          if (everyItem || (status !== 400 && status !== 413)) {
            // Wrong key, wrong address, an index that takes none of the documents:
            // nothing gets through until someone corrects it. The position stays,
            // so nothing is lost meanwhile.
            await release(orgId, claim, status === undefined ? String(outcome.refused) : `HTTP ${status}`);
            return { ...result, outcome: 'failed' };
          }
          if (taken.events.length > 1) {
            // Too large, or one event the receiver cannot read: try half of it, and
            // so get to the one event it is about.
            batch = Math.max(1, Math.floor(taken.count / 2));
            continue;
          }
          if (refusedInARow === 0) refusedFrom = { positionAt: claim.positionAt, positionId: claim.positionId };
          refusedInARow += 1;
          if (refusedInARow === MAX_REFUSED_IN_A_ROW) {
            await release(orgId, claim, `HTTP ${status} for every event`, refusedFrom);
            return { ...result, outcome: 'failed' };
          }
        }
      } else if (outcome.indexed > 0) {
        refusedInARow = 0;
      }
      refused = outcome.errors;
      result.sent += outcome.indexed;
      result.refused += refused;
    }
    batch = Math.min(FORWARD_BATCH, batch * 2);
    if (!(await advance(orgId, claim, rows.slice(0, taken.count), taken.events.length > refused))) {
      // An older event came meanwhile, or the organization was taken over. The next
      // turn starts from the row.
      result.outcome = 'budget';
      break;
    }
    claim.positionAt = last.positionAt;
    claim.positionId = last.positionId;
  }
  await release(orgId, claim, null);
  return result;
}

/** Events of other devices that are tried when all events of one device are refused. */
const PROBE_EVENTS = 5;

/**
 * One device can fill a request with events that the destination cannot take, for
 * example because of the fields in their details. It must not hold up its whole
 * organization, so a few events of other devices are tried. They are sent again in
 * their turn and replace these copies.
 */
async function takesOtherDevices(
  config: NonNullable<Awaited<ReturnType<typeof getOrgForwardingConfig>>>,
  orgId: string, after: Position, refused: readonly ForwardedEvent[], status: number | undefined,
): Promise<boolean> {
  const device = refused[0]!.doc.deviceId;
  if (status === 401 || status === 403 || status === 404 || refused.some((event) => event.doc.deviceId !== device)) return false;
  const others = fitRequest(await readEvents(orgId, after, PROBE_EVENTS, device), orgId).events;
  if (others.length === 0) return false;
  try {
    const { indexed } = await sendEventLogs(config, others.map((event) => event.doc), orgId, (index) => others[index]!.place);
    return indexed > 0;
  } catch {
    return false; // it is away now
  }
}

const inSystem = <T>(label: string, fn: () => Promise<T>): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn, label));

async function claimOrganization(orgId: string): Promise<Claim | undefined> {
  const token = randomUUID();
  const oldest = sql`now()::timestamp - ${FORWARD_MAX_AGE_HOURS}::int * interval '1 hour'`;
  const [row] = await inSystem('logForwarding.claim', () => db.execute<{
    positionAt: string; positionId: string; failures: number; skippedFrom: string | null;
  }>(sql`
    WITH before AS (
      SELECT org_id, position_at, position_id FROM ${logForwardingCursors}
       WHERE org_id = ${orgId} AND next_attempt_at <= now() AND (claimed_until IS NULL OR claimed_until < now())
       FOR UPDATE SKIP LOCKED
    )
    UPDATE ${logForwardingCursors} AS c
       SET claim_token = ${token}, claimed_until = now() + ${CLAIM_SECONDS}::int * interval '1 second',
           position_at = greatest(c.position_at, ${oldest}),
           position_id = CASE WHEN c.position_at < ${oldest} THEN ${NIL_ID}::uuid ELSE c.position_id END
      FROM before WHERE c.org_id = before.org_id
    RETURNING c.position_at::text AS "positionAt", c.position_id AS "positionId", c.failures,
      CASE WHEN before.position_at < c.position_at AND EXISTS (
        SELECT 1 FROM ${deviceEventLogs} AS e JOIN ${ownDevice()}
         WHERE e.org_id = c.org_id AND e.created_at >= before.position_at
           AND (e.created_at, e.id) > (before.position_at, before.position_id) AND e.created_at < c.position_at
      ) THEN before.position_at::text END AS "skippedFrom"`));
  if (!row) return undefined;
  if (row.skippedFrom !== null) {
    console.warn('[logForwarding] events waited too long and are not forwarded', JSON.stringify({
      errorId: 'LOG_FORWARDING_SKIPPED', orgId, from: row.skippedFrom, to: row.positionAt, maxAgeHours: FORWARD_MAX_AGE_HOURS,
    }));
    captureMessage('event logs waited too long and are not forwarded', { eventCode: 'log_forwarding_skipped', level: 'warning' });
  }
  return { token, positionAt: row.positionAt, positionId: row.positionId, failures: row.failures };
}

async function readEvents(orgId: string, position: Position, limit: number, exceptDevice?: string): Promise<EventRow[]> {
  // The texts are bounded here, not only below: one row can hold megabytes. An
  // event that is not one to forward, or whose device is not in the organization,
  // gets no hostname and is skipped.
  return inSystem('logForwarding.read', () => db.execute<EventRow>(sql`
    SELECT e.id AS "positionId", e.created_at::text AS "positionAt", e.device_id AS "deviceId", e.event_id AS "eventId", d.hostname,
           e.category, e.level, e.source, left(e.message, ${MAX_MESSAGE}) AS message, e.timestamp::text AS timestamp,
           CASE WHEN octet_length(e.details::text) <= ${4 * MAX_DETAILS_BYTES} THEN e.details END AS details
      FROM ${deviceEventLogs} AS e
      LEFT JOIN ${ownDevice()}
     WHERE e.org_id = ${orgId} AND e.created_at >= ${position.positionAt}::timestamp
       AND (e.created_at, e.id) > (${position.positionAt}::timestamp, ${position.positionId}::uuid)
       AND e.created_at < now()::timestamp - ${lag}
       ${exceptDevice ? sql`AND e.device_id <> ${exceptDevice} AND d.id IS NOT NULL` : sql``}
     ORDER BY e.created_at, e.id
     LIMIT ${limit}`)) as Promise<EventRow[]>;
}

type ForwardedEvent = { doc: EventLogDocument; place: DocumentPlace };

/** `count` rows are done with this request; `events` are the ones that are sent. */
function fitRequest(rows: EventRow[], orgId: string): { count: number; events: ForwardedEvent[] } {
  const events: ForwardedEvent[] = [];
  const limit = maxRequestBytes();
  let bytes = 0;
  for (const [index, row] of rows.entries()) {
    if (row.hostname === null) continue;
    const doc: EventLogDocument = {
      deviceId: row.deviceId, orgId, hostname: row.hostname.slice(0, 255),
      category: row.category, level: row.level, source: row.source.slice(0, MAX_FIELD), message: row.message,
      timestamp: new Date(row.timestamp).toISOString(), details: boundedDetails(row.details),
    };
    bytes += Buffer.byteLength(JSON.stringify(doc), 'utf-8');
    if (events.length > 0 && bytes > limit) return { count: index, events };
    // The day Breeze stored the event, however late it is sent or sent again.
    const day = indexDay(new Date(`${row.positionAt.replace(' ', 'T')}Z`));
    events.push({ doc, place: { day, id: row.eventId === null ? contentId(doc, day, row.details) : row.positionId } });
  }
  return { count: rows.length, events };
}

/**
 * Without the hostname: a device can be renamed between two copies. With the
 * details as they are stored: `doc` leaves out the ones that are too large to send.
 */
const contentId = (doc: EventLogDocument, day: string, details: unknown): string => createHash('sha256').update(JSON.stringify([
  doc.orgId, doc.deviceId, day, doc.category, doc.level, doc.source, doc.message, doc.timestamp, details ?? null,
])).digest('hex');

function boundedDetails(details: unknown): unknown {
  if (details === null || details === undefined) return undefined;
  return JSON.stringify(details).length <= MAX_DETAILS_BYTES ? details : undefined;
}

const held = (orgId: string, claim: Claim) => sql`${logForwardingCursors.orgId} = ${orgId} AND ${logForwardingCursors.claimToken} = ${claim.token}`;

/**
 * Move the position past `done`, the events this turn has read. False when it is not
 * where this turn left it, or when there is an event before the last of them that was
 * not visible as they were read: the lock is held, so none can follow after the look.
 */
async function advance(orgId: string, claim: Claim, done: readonly EventRow[], delivered: boolean): Promise<boolean> {
  const to = done.at(-1)!;
  return inSystem('logForwarding.advance', async () => {
    const [row] = await db.select({ orgId: logForwardingCursors.orgId }).from(logForwardingCursors)
      .where(sql`${held(orgId, claim)} AND ${logForwardingCursors.positionAt} = ${claim.positionAt}::timestamp
        AND ${logForwardingCursors.positionId} = ${claim.positionId}::uuid`).for('update');
    if (!row) return false;
    const [late] = await db.execute(sql`
      SELECT 1 FROM ${deviceEventLogs} AS e
       WHERE e.org_id = ${orgId} AND e.to_forward AND e.created_at >= ${claim.positionAt}::timestamp
         AND (e.created_at, e.id) > (${claim.positionAt}::timestamp, ${claim.positionId}::uuid)
         AND (e.created_at, e.id) < (${to.positionAt}::timestamp, ${to.positionId}::uuid)
         AND e.id <> ALL(${sql.param(done.map((event) => event.positionId))}::uuid[])
       LIMIT 1`);
    if (late) return false;
    await db.update(logForwardingCursors).set({
      positionAt: sql`${to.positionAt}::timestamp`, positionId: to.positionId,
      claimedUntil: sql`now() + ${CLAIM_SECONDS}::int * interval '1 second'`,
      ...(delivered ? { lastSuccessAt: sql`now()`, behindReportedAt: null } : {}),
    }).where(held(orgId, claim));
    return true;
  });
}

/** Give the organization back; with an error, it waits before its next turn. `backTo` takes the skipped events back in. */
async function release(orgId: string, claim: Claim, error: string | null, backTo?: Position): Promise<void> {
  const failures = error === null ? 0 : claim.failures + 1;
  const wait = RETRY_WAIT_SECONDS[Math.min(failures, RETRY_WAIT_SECONDS.length) - 1] ?? 0;
  if (error !== null) {
    console.warn(`[logForwarding] org=${orgId} not forwarded (failure ${failures}), next try in ${wait} s: ${JSON.stringify(error.slice(0, 300))}`);
  }
  await inSystem('logForwarding.release', () => db.update(logForwardingCursors).set({
    claimToken: null, claimedUntil: null, failures, lastError: error?.slice(0, 300) ?? null,
    nextAttemptAt: sql`now() + ${wait}::int * interval '1 second'`,
    // Unless it was moved further back meanwhile (includeInForwarding).
    ...(backTo ? {
      positionId: sql`CASE WHEN ${logForwardingCursors.positionAt} >= ${backTo.positionAt}::timestamp THEN ${backTo.positionId}::uuid ELSE ${logForwardingCursors.positionId} END`,
      positionAt: sql`least(${logForwardingCursors.positionAt}, ${backTo.positionAt}::timestamp)`,
    } : {}),
  }).where(held(orgId, claim)));
}
