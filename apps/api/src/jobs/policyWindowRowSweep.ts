/**
 * Every wait of a `policy_window` row ends. A pending row either waits for its
 * window, or its command is queued, or its command is with the device, and each
 * of the three has a clock of its own. This domain of the stale command reaper
 * is the one that ends the rows that no other path ends:
 *
 * - handed over, and no answer until the install timeout;
 * - the command has ended, but its row was not written;
 * - the command is gone, or the row names the one of an earlier attempt;
 * - still open a day after `window_wait_until`, whatever state it is in.
 *
 * A row waits for its window again only when the device cannot have begun the
 * install: a second one must never start by itself. Where nobody can know, the
 * row fails as "outcome unknown", and a late success still completes it.
 *
 * Each row has a transaction of its own, row before command, and it waits for
 * neither: what another transaction holds is left for the next run. All times are compared by the clock of the database.
 */
import { isDeepStrictEqual } from 'node:util';
import { SOFTWARE_INSTALL_SERVER_TIMEOUT_MS } from '@breeze/shared';
import { and, eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import { Counter } from 'prom-client';
import { db, withSystemDbAccessContext } from '../db';
import { deploymentResults, deviceCommands, softwareDeployments } from '../db/schema';
import type { ClaimCancelReason } from '../services/commandClaimEligibility';
import { cancelledMessage } from '../services/commandCancelPropagation';
import { RESULT_PROCESSING_FAILED_RESULT_STATUS, SERVER_TIMEOUT_RESULT_STATUS } from '../services/commandResultAcceptance';
import { metricsRegistry } from '../services/metricsRegistry';
import { terminalPayloadErasureSet } from '../services/sensitiveCommandPayload';
import { captureException } from '../services/sentry';
import { POLICY_WINDOW_SCHEDULE_TYPE } from '../services/softwareDeploymentScheduleTypes';
import { reconcileSoftwareInstallResult } from '../services/softwareDeploymentResult';
import { pgErrorCode } from '../utils/pgErrors';
import {
  AGENT_INSTALLED_AGAIN, closedAfterSending, returnRowToWaiting, wasSentOnce, type LockedInstallRow,
} from '../services/softwareDeploymentWaiting';
import { lockInstallRowsWhere } from '../services/softwareInstallRowLock';

export const DEVICE_DID_NOT_ANSWER = 'Server-side timeout: no response from agent';
export const OUTCOME_UNKNOWN = 'The outcome of this install is unknown. The software may be installed.';
export const ANSWER_NOT_PROCESSED =
  'The device answered, but Breeze could not process the answer. The software may be installed.';
export const CANCELLED_TOO_LATE =
  'The install was already with the device when the deployment was cancelled, and the device did not answer. The software may be installed.';

/** Rows tried per run. The reaper runs every two minutes. */
export const POLICY_WINDOW_SWEEP_BATCH = 500;
/** How long after `window_wait_until` a row can still be open. Every other end comes before. */
const LAST_LIMIT_MS = 24 * 60 * 60 * 1000;

/** What a row that reached the last limit was in. */
type OpenState = 'waiting' | 'queued' | 'handed_over' | 'ended' | 'missing';
const pastLimitTotal = new Counter({
  name: 'breeze_policy_window_rows_past_limit_total',
  help: 'Devices of policy window deployments still open a day after their wait was over, by what they were in. Should stay zero',
  labelNames: ['state'],
  registers: [metricsRegistry],
});

// ── Clocks, all in the database ─────────────────────────────────────────────

const longerAgoThan = (time: SQL, ms: number): SQL => sql`${time} < clock_timestamp() - make_interval(secs => ${ms / 1000})`;
/** `device_commands.executed_at` and `completed_at` have no time zone and hold UTC. */
const utc = (time: SQL): SQL => sql`(${time} AT TIME ZONE 'UTC')`;

const ATTEMPT = sql`CASE WHEN jsonb_typeof(${deviceCommands.payload}->'retryCount') = 'number' THEN (${deviceCommands.payload}->>'retryCount')::numeric ELSE 0 END`;
/** The link of the row, only while it names the command of the attempt the row is at. */
const COMMAND_OF_ATTEMPT = sql`${deviceCommands.id} = ${deploymentResults.deviceCommandId} AND ${deploymentResults.retryCount} = ${ATTEMPT}`;
/** The row names the command of an earlier attempt, and that one installed the software. */
const EARLIER_SUCCESS = sql`EXISTS (SELECT 1 FROM ${deviceCommands}
  WHERE ${deviceCommands.id} = ${deploymentResults.deviceCommandId} AND ${deviceCommands.status} = 'completed'
    AND ${deviceCommands.result}->>'status' = 'completed' AND COALESCE(${deviceCommands.result}->>'exitCode', '0') = '0'
    AND ${ATTEMPT} < ${deploymentResults.retryCount})`;
/** One install timeout since the handover, else since the start of the device, else since the one of the deployment. */
const SILENT = longerAgoThan(
  sql`COALESCE(${utc(sql`${deviceCommands.executedAt}`)}, ${deploymentResults.dispatchedAt}, ${softwareDeployments.dispatchedAt})`,
  SOFTWARE_INSTALL_SERVER_TIMEOUT_MS,
);
/** One install timeout since the answer that could not be processed. */
const NOT_SENT_AGAIN = longerAgoThan(
  utc(sql`COALESCE(${deviceCommands.completedAt}, ${deviceCommands.createdAt})`), SOFTWARE_INSTALL_SERVER_TIMEOUT_MS,
);
const PAST_LIMIT = longerAgoThan(sql`${deploymentResults.windowWaitUntil}`, LAST_LIMIT_MS);

/**
 * The next rows to try, by id. Two reads, so that each has an index: the rows
 * that wait are in the partial index of their next check, and the others are
 * reached through the deployments of this schedule.
 */
export function rowsToSweep(after: string | null, limit: number): SQL {
  const behind = after ? sql`AND ${deploymentResults.id} > ${after}::uuid` : sql``;
  return sql`
    SELECT found.id FROM (
      (SELECT ${deploymentResults.id} AS id
         FROM ${softwareDeployments}
         JOIN ${deploymentResults} ON ${deploymentResults.deploymentId} = ${softwareDeployments.id}
         LEFT JOIN ${deviceCommands} ON ${COMMAND_OF_ATTEMPT}
        WHERE ${softwareDeployments.scheduleType} = ${POLICY_WINDOW_SCHEDULE_TYPE}
          AND ${deploymentResults.status} = 'pending' AND ${deploymentResults.windowNextCheckAt} IS NULL
          AND ${deploymentResults.windowWaitUntil} IS NOT NULL
          AND (${PAST_LIMIT} OR ${EARLIER_SUCCESS} OR CASE
            WHEN ${deviceCommands.id} IS NULL OR ${deviceCommands.status} = 'sent' THEN ${SILENT}
            WHEN ${deviceCommands.status} = 'pending' THEN false
            WHEN ${deviceCommands.result} IS NULL AND ${deviceCommands.status} <> 'cancelled' AND ${deviceCommands.executedAt} IS NOT NULL THEN ${SILENT}
            WHEN ${deviceCommands.result}->>'status' = ${RESULT_PROCESSING_FAILED_RESULT_STATUS} THEN ${NOT_SENT_AGAIN}
            ELSE true END)
          ${behind}
        ORDER BY ${deploymentResults.id} LIMIT ${limit})
      UNION ALL
      (SELECT ${deploymentResults.id} AS id
         FROM ${deploymentResults}
        WHERE ${deploymentResults.status} = 'pending' AND ${deploymentResults.windowNextCheckAt} IS NOT NULL
          AND ${deploymentResults.windowWaitUntil} IS NOT NULL
          AND (${PAST_LIMIT} OR ${EARLIER_SUCCESS})
          ${behind}
        ORDER BY ${deploymentResults.id} LIMIT ${limit})
    ) AS found
    ORDER BY found.id LIMIT ${limit}`;
}

// ── What becomes of a row ───────────────────────────────────────────────────

export interface SweptRow {
  waiting: boolean;
  cancelRequested: boolean;
  /** The command of this attempt; null when it is gone, or the row names an earlier one. */
  command: { status: string; result: unknown; handedOver: boolean } | null;
  /** {@link EARLIER_SUCCESS} Everything else of an earlier attempt says nothing about the row. */
  earlierSuccess: boolean;
  /** {@link SILENT} */
  silent: boolean;
  /** {@link NOT_SENT_AGAIN} */
  notSentAgain: boolean;
}

export type RowEnd =
  /** Another clock runs. */
  | { kind: 'leave' }
  /** The device cannot have begun: waits again, or ends by the rules of {@link returnRowToWaiting}. */
  | { kind: 'return' }
  /** The command that the row names holds the answer of the device. */
  | { kind: 'answer' }
  | { kind: 'fail' | 'cancel'; message: string };

const LEAVE: RowEnd = { kind: 'leave' };
const fail = (message: string): RowEnd => ({ kind: 'fail', message });

/** Reads fields only, never a message. A command it does not know ends as unknown and never waits again. */
export function endOfRow(row: SweptRow): RowEnd {
  // Before any wait: the software is on the device, so nothing may start it again.
  if (row.earlierSuccess) return { kind: 'answer' };
  if (row.waiting) return LEAVE;
  const { command } = row;
  if (command === null) return row.silent ? fail(OUTCOME_UNKNOWN) : LEAVE;
  if (command.status === 'pending') return LEAVE;
  // Handed over, or ended with nothing stored: no answer that the row could take.
  if (command.status === 'sent' || (command.result === null && command.status !== 'cancelled' && command.handedOver)) {
    return row.silent ? fail(row.cancelRequested ? CANCELLED_TOO_LATE : DEVICE_DID_NOT_ANSWER) : LEAVE;
  }

  const stored = (command.result && typeof command.result === 'object' ? command.result : {}) as Record<string, unknown>;
  const reason = typeof stored.reason === 'string' ? stored.reason : null;
  // Only its text depends on the reason: one that is not in the list reads as the general one.
  const cancelled = (sentOnce: boolean): RowEnd =>
    ({ kind: 'cancel', message: cancelledMessage((reason ?? undefined) as ClaimCancelReason | undefined, sentOnce) });

  if (command.status === 'cancelled') {
    if (reason === 'superseded_by_reattach') return fail(AGENT_INSTALLED_AGAIN);
    return command.handedOver ? fail(OUTCOME_UNKNOWN) : cancelled(wasSentOnce(stored));
  }
  if (stored.status === RESULT_PROCESSING_FAILED_RESULT_STATUS) return row.notSentAgain ? fail(ANSWER_NOT_PROCESSED) : LEAVE;
  // Only the server writes `timedOutBy`.
  if (command.status === 'failed' && stored.status === SERVER_TIMEOUT_RESULT_STATUS && stored.timedOutBy != null) {
    return endOfGivenUp({ ...row, handedOver: command.handedOver, stored, reason, cancelled: cancelled(true) });
  }
  // The device read its windows and changed nothing. Without the code it is an ordinary failure, which starts nothing.
  if (command.status === 'failed' && stored.status === 'failed' && stored.errorCode === 'window_passed') return { kind: 'return' };
  // `completed` with a code other than 0 is a failure; the answer decides that itself.
  return stored.status === 'completed' || stored.status === 'failed' ? { kind: 'answer' } : fail(OUTCOME_UNKNOWN);
}

/** The server closed the command without an answer. */
function endOfGivenUp({ cancelRequested, handedOver, stored, reason, cancelled }: {
  cancelRequested: boolean; handedOver: boolean; stored: Record<string, unknown>; reason: string | null; cancelled: RowEnd;
}): RowEnd {
  const text = typeof stored.error === 'string' && stored.error !== '' ? stored.error : null;
  if (reason === 'delivery_refused') return fail(text ?? OUTCOME_UNKNOWN);
  if (stored.clock === 'delivery') {
    const neverTaken = !handedOver && (reason === 'not_delivered_before_deadline' || reason === 'delivery_deferred');
    // Sent once and given back: in rare cases the device has it all the same. After a cancel the row cannot start again.
    return neverTaken && (cancelRequested || !wasSentOnce(stored)) ? { kind: 'return' } : fail(OUTCOME_UNKNOWN);
  }
  if (reason === 'operator_marked_failed') return fail(text ?? OUTCOME_UNKNOWN);
  if (handedOver) return fail(cancelRequested ? CANCELLED_TOO_LATE : text ?? DEVICE_DID_NOT_ANSWER);
  // What is left is a cancel after the command was sent once (`closedAfterSending`), which keeps the reason of the cancel.
  return reason !== null && reason !== 'delivery_deferred' ? cancelled : fail(OUTCOME_UNKNOWN);
}

// ── One row ─────────────────────────────────────────────────────────────────

interface Taken {
  row: LockedInstallRow & { deviceId: string };
  /** What the row names, whatever attempt it is of. */
  linked: { id: string; type: string; status: string; payload: unknown; result: unknown; executedAt: Date | null; completedAt: Date | null } | null;
  swept: SweptRow;
  pastLimit: boolean;
  /** The time of the database. */
  now: Date;
}

/** Row, then command, without waiting. Null: one of them is busy, or the row is not open any more. */
async function take(id: string): Promise<Taken | null> {
  const [row] = await lockInstallRowsWhere(
    db,
    and(eq(deploymentResults.id, id), eq(deploymentResults.status, 'pending'), isNotNull(deploymentResults.windowWaitUntil)),
    { skipLocked: true },
  );
  if (!row) return null;

  let linked: Taken['linked'] = null;
  if (row.deviceCommandId !== null) {
    const named = eq(deviceCommands.id, row.deviceCommandId);
    [linked = null] = await db
      .select({
        id: deviceCommands.id, type: deviceCommands.type, status: deviceCommands.status,
        payload: deviceCommands.payload, result: deviceCommands.result,
        executedAt: deviceCommands.executedAt, completedAt: deviceCommands.completedAt,
      })
      .from(deviceCommands)
      .where(named)
      .for('update', { skipLocked: true });
    // A plain read sees a command that another transaction holds.
    if (!linked && (await db.select({ id: deviceCommands.id }).from(deviceCommands).where(named)).length > 0) return null;
  }

  const [times] = await db
    .select({
      ofAttempt: sql<boolean>`${deviceCommands.id} IS NOT NULL`,
      earlierSuccess: sql<boolean>`${EARLIER_SUCCESS}`,
      silent: sql<boolean>`COALESCE(${SILENT}, false)`,
      notSentAgain: sql<boolean>`COALESCE(${NOT_SENT_AGAIN}, false)`,
      pastLimit: sql<boolean>`${PAST_LIMIT}`,
      now: sql<string>`clock_timestamp()::text`,
    })
    .from(deploymentResults)
    .innerJoin(softwareDeployments, eq(softwareDeployments.id, deploymentResults.deploymentId))
    .leftJoin(deviceCommands, COMMAND_OF_ATTEMPT)
    .where(eq(deploymentResults.id, id));
  if (!times) return null;
  return {
    row,
    linked,
    swept: {
      waiting: row.windowNextCheckAt !== null,
      cancelRequested: row.cancelRequestedAt !== null,
      command: linked && times.ofAttempt
        ? { status: linked.status, result: linked.result, handedOver: linked.executedAt !== null }
        : null,
      earlierSuccess: times.earlierSuccess,
      silent: times.silent,
      notSentAgain: times.notSentAgain,
    },
    pastLimit: times.pastLimit,
    now: new Date(times.now),
  };
}

/** The row ends, so the command that it names must not reach the device any more. */
async function endDelivery({ linked, now }: Taken): Promise<void> {
  if (linked?.status === 'sent') {
    // It cannot be called back. If that send fails and is given back, nobody hands it over again.
    await db.update(deviceCommands)
      .set({ deliverBy: sql`LEAST(${deviceCommands.deliverBy}, clock_timestamp())` })
      .where(eq(deviceCommands.id, linked.id));
  } else if (linked?.status === 'pending') {
    const cancel = { status: 'cancelled' as const, reason: 'wait_is_over', error: 'Breeze does not wait for this install any more.' };
    await db.update(deviceCommands)
      .set({
        ...(wasSentOnce(linked.result) ? closedAfterSending(cancel) : { status: cancel.status, result: cancel }),
        completedAt: now,
        ...terminalPayloadErasureSet(),
      })
      .where(eq(deviceCommands.id, linked.id));
  }
}

async function endRow(taken: Taken, status: 'failed' | 'cancelled', errorMessage: string): Promise<void> {
  await endDelivery(taken);
  await db.update(deploymentResults)
    .set({ status, errorMessage, completedAt: taken.now, windowNextCheckAt: null })
    .where(eq(deploymentResults.id, taken.row.id));
}

/** Its message holds no data, so it may be logged. */
class NotEnded extends Error {}

async function applyEnd(taken: Taken, end: Exclude<RowEnd, { kind: 'leave' }>): Promise<void> {
  const { row, linked, now } = taken;
  if (end.kind === 'fail' || end.kind === 'cancel') {
    await endRow(taken, end.kind === 'fail' ? 'failed' : 'cancelled', end.message);
    return;
  }
  if (end.kind === 'return') {
    const outcome = await returnRowToWaiting(db, { row, commandId: linked!.id, now });
    if (outcome === 'not_current') throw new NotEnded('the row did not go back to waiting');
    return;
  }
  const stored = linked!.result as Record<string, unknown>;
  // The answer came when the command was closed, not now.
  const answeredAt = linked!.completedAt ?? now;
  const text = (key: string) => (typeof stored[key] === 'string' ? stored[key] : null);
  const number = (key: string) => (typeof stored[key] === 'number' ? stored[key] : null);
  await reconcileSoftwareInstallResult(linked!, row.deviceId, {
    status: stored.status === 'completed' ? 'completed' : 'failed',
    exitCode: number('exitCode'),
    stdout: text('stdout'),
    stderr: text('stderr'),
    error: text('error'),
    durationMs: number('durationMs'),
    startedAt: (linked!.executedAt ?? new Date(answeredAt.getTime() - (number('durationMs') ?? 0))).toISOString(),
    errorCode: text('errorCode'),
  }, { kind: 'locked', row });
  const answered = await db.update(deploymentResults)
    .set({ completedAt: answeredAt })
    .where(and(eq(deploymentResults.id, row.id), inArray(deploymentResults.status, ['completed', 'failed'])))
    .returning({ id: deploymentResults.id });
  if (answered.length === 0) throw new NotEnded('the row did not take the answer of its command');
}

/** What was done with the row: ended by its own rule, or by the last limit in this state. Null: nothing. */
type Done = 'by_its_rule' | OpenState | null;

const stateOf = ({ swept: { waiting, command } }: Taken): OpenState => {
  if (waiting) return 'waiting';
  if (!command) return 'missing';
  return command.status === 'pending' ? 'queued' : command.status === 'sent' ? 'handed_over' : 'ended';
};

/** Ends whatever is still open a day after the end of its wait. */
async function endByTheLastLimit(taken: Taken): Promise<Done> {
  if (!taken.pastLimit) return null;
  await endRow(taken, 'failed', OUTCOME_UNKNOWN);
  return stateOf(taken);
}

/** A transaction of its own in the system context. Null, and nothing held any more, when the row is left for the next run. */
const withRow = (id: string, decide: (taken: Taken) => Promise<Done>): Promise<Done> =>
  withSystemDbAccessContext(async () => {
    const taken = await take(id);
    return taken && decide(taken);
  }, 'policyWindowRowSweep.row');

/**
 * Its own rule first, and the last limit only when that says "leave", under one
 * lock. Only when its own rule failed, a second transaction tries the last
 * limit, and only if the rule still says the same: an answer can have come since.
 * `readable`: false when the row could not even be read.
 */
async function endOne(id: string): Promise<{ done: Done; errors: unknown[]; readable: boolean }> {
  const errors: unknown[] = [];
  let readable = false;
  let failedEnd: RowEnd = LEAVE;
  try {
    const done = await withRow(id, async (taken) => {
      readable = true;
      const end = endOfRow(taken.swept);
      if (end.kind === 'leave') return endByTheLastLimit(taken);
      failedEnd = end;
      await applyEnd(taken, end);
      return 'by_its_rule';
    });
    return { done, errors, readable: true };
  } catch (err) {
    errors.push(err);
  }
  if (failedEnd !== LEAVE) {
    try {
      const done = await withRow(id, async (taken) =>
        (isDeepStrictEqual(endOfRow(taken.swept), failedEnd) ? endByTheLastLimit(taken) : null));
      return { done, errors, readable };
    } catch (err) {
      errors.push(err);
    }
  }
  return { done: null, errors, readable };
}

/**
 * Where the next run goes on, null for the start. A run that has not reached the
 * last row leaves the last one it tried here, so rows that fail every time only
 * take their turn. Kept in memory: another process has a round of its own, and
 * nothing is ended twice.
 */
let resumeAfter: string | null = null;

/** Never the message of the database: it repeats the values of the statement. */
const causeOf = (err: unknown): string =>
  pgErrorCode(err) ?? (err instanceof NotEnded ? err.message : err instanceof Error ? err.name : typeof err);

/** Once per run. */
function reportFailures(failures: ReadonlyArray<{ id: string; cause: string }>): void {
  const causes = [...new Set(failures.map(({ cause }) => cause))].join(', ');
  const ids = [...new Set(failures.map(({ id }) => id))];
  console.error(
    `[PolicyWindowRowSweep] Could not end ${ids.length} deployment results (${causes}): `
    + ids.slice(0, 10).join(', ') + (ids.length > 10 ? ', …' : ''),
  );
  captureException(new Error(`Policy window row sweep: rows could not be ended (${causes})`));
}

/**
 * One run. Opens its own transactions, so the caller holds none: one for the
 * list, then one for each row. Returns how many rows it ended or gave back to
 * waiting. Throws when it could not read a row, after it reported the rest.
 */
export async function sweepPolicyWindowRows(options: { limit?: number } = {}): Promise<number> {
  const limit = options.limit ?? POLICY_WINDOW_SWEEP_BATCH;
  const ids = Array.from(
    await withSystemDbAccessContext(() => db.execute<{ id: string }>(rowsToSweep(resumeAfter, limit)), 'policyWindowRowSweep.list'),
    ({ id }) => id,
  );
  const pastLimit = new Map<OpenState, number>();
  const failures: Array<{ id: string; cause: string }> = [];
  let ended = 0;
  let stoppedBy: string | null = null;
  for (const id of ids) {
    resumeAfter = id;
    const { done, errors, readable } = await endOne(id);
    if (!readable) {
      // The database, not this row: the others would each wait for the same error.
      stoppedBy = causeOf(errors[0]);
      break;
    }
    for (const err of errors) failures.push({ id, cause: causeOf(err) });
    if (done !== null) ended++;
    if (done !== null && done !== 'by_its_rule') pastLimit.set(done, (pastLimit.get(done) ?? 0) + 1);
  }
  if (ids.length < limit && stoppedBy === null) resumeAfter = null;

  if (failures.length > 0) reportFailures(failures);
  if (pastLimit.size > 0) {
    for (const [state, count] of pastLimit) pastLimitTotal.inc({ state }, count);
    console.warn(
      '[PolicyWindowRowSweep] Rows were still open a day after the end of their wait and were ended as unknown: '
      + [...pastLimit].map(([state, count]) => `${state}=${count}`).join(', '),
    );
  }
  if (stoppedBy !== null) throw new Error(`The sweep stopped at a row that it could not read (${stoppedBy}), after ${ended} that it ended`);
  return ended;
}
