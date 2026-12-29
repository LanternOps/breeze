/**
 * Wisp autonomy ladder W02 (#12956, R9; plan D8; wave map C7 "Suspension
 * (derived)") — derived suspension of a Wisp operation, and a person's
 * acknowledgement of the attempts that suspend it.
 *
 * Nothing about a suspension is stored. It is read from the attempts:
 *
 *  - An **adverse attempt** is a Wisp row (`trigger_kind = 'wisp_assessment'`)
 *    that either
 *      - failed after its command was sent: `status = 'failed'` with
 *        `wisp_dispatch = 'dispatched'`, or — a row written before dispositions
 *        existed — no disposition, `executed_at` set and not `execution_lost`
 *        (kind `failed`, adverse at `status_changed_at`); or
 *      - was seen not to hold: `wisp_verification = 'did_not_hold'` (kind
 *        `did_not_hold`, adverse at `wisp_verified_at`).
 *    `unknown`, `indeterminate` and `not_dispatched` never suspend.
 *  - An **unconfirmed attempt** (W03b, plan D7) is a POLICY-AUTHORISED Wisp row
 *    (`decided_via = 'policy'`, `wisp_unattended_reason = 'authorized'`)
 *    whose disposition is `indeterminate` ("could not confirm"), kind
 *    `unconfirmed`, shown at its terminal time
 *    (`COALESCE(status_changed_at, created_at)`, the time a dispatched failure
 *    shows). It is not adverse: it does not suspend person-approved work and
 *    does not end a promotion. Unacknowledged, it blocks UNATTENDED work
 *    ({@link readWispOperationBlocked}), is listed beside the adverse attempts
 *    ({@link pageWispSuspensions}) and is acknowledged the same way
 *    ({@link acknowledgeWispAttempts}). A person-approved attempt that ended
 *    `indeterminate` is never unconfirmed.
 *  - An `(org, op key)` is **suspended** while it has an unacknowledged
 *    (`wisp_ack_at IS NULL`) adverse attempt. The suspension is org-wide: it
 *    applies to every grant of the org, which is why no read here takes a
 *    grant. A failure that commits after an acknowledgement suspends the
 *    operation again.
 *
 * The rule above is the same one the lifecycle trigger applies to the
 * acknowledgement and to deletion
 * (newest definition: migrations/2027-02-02-160000-action-intents-wisp-unattended.sql); keep the
 * three in step.
 *
 * **Adverse time on the wire.** `adverseAt` is the database value rendered as
 * text in UTC with microseconds (`YYYY-MM-DDTHH:MM:SS.ffffffZ`), never via a
 * JS `Date` (milliseconds). The acknowledgement compares the text it is sent
 * against the same rendering, so the page must echo it back exactly: a time
 * that differs by a microsecond is "not as shown".
 *
 * **Legacy rows** (Wisp rows written before W02 carry no `wisp_op_key`) are
 * keyed from their stored `action_name` + `arguments` with the one
 * `canonicalPolicyKey`. The adverse index covers them too (its predicate does
 * not mention the key), but the per-operation read cannot filter them by key
 * in SQL: it pre-filters on the tool name and keys at most
 * {@link WISP_LEGACY_SUSPENSION_SCAN_LIMIT} candidate rows in JS, and throws
 * (a fault, which callers treat as "suspended") past that bound rather than
 * answer from a partial scan.
 *
 * **Writers.** This file is the only writer of the `wisp_ack_*` columns
 * (`__tests__/wispAckWriters.contract.test.ts`). The acknowledgement runs on
 * the caller's request-scoped executor, outside system scope: the lifecycle
 * trigger accepts it only from `breeze_current_user_id()`.
 */
import { sql, type SQL } from 'drizzle-orm';
import { WISP_ACKNOWLEDGE_MAX_ATTEMPTS, type WispAcknowledgeKind } from '@breeze/shared';
import { db as ambientDb, assertInTransaction, getCurrentDbAccessContext, type Database } from '../../db';
import { canonicalPolicyKey } from '../actionIntents/canonicalPolicyKey';
import { wispOperationLockKey } from './effectIdentity';

export type WispAdverseKind = 'failed' | 'did_not_hold';

/** One unacknowledged adverse attempt of an operation. */
export interface AdverseAttempt {
  intentId: string;
  kind: WispAdverseKind;
  /** The adverse time, exactly as the database holds it (see the header). */
  adverseAt: string;
  deviceId: string | null;
}

export interface WispSuspensionCursor {
  adverseAt: string;
  intentId: string;
}

/** One listed attempt: adverse, or (W03b) unconfirmed, with the time the page shows. */
export interface WispListedAttempt {
  intentId: string;
  kind: WispAcknowledgeKind;
  /** The adverse time, or an unconfirmed attempt's terminal time, exactly as the database holds it. */
  adverseAt: string;
  deviceId: string | null;
}

export interface WispSuspensionPage {
  items: Array<WispListedAttempt & { opKey: string }>;
  next: WispSuspensionCursor | null;
}

/** An attempt as the page showed it. */
export interface WispShownAttempt {
  intentId: string;
  kind: WispAcknowledgeKind;
  adverseAt: string;
}

export interface AcknowledgeWispAttemptsInput {
  orgId: string;
  opKey: string;
  attempts: WispShownAttempt[];
  /** The signed-in person; the lifecycle trigger requires it to be the session's user. */
  userId: string;
  reason: string;
}

export type AcknowledgeWispAttemptsResult =
  | { acknowledged: string[]; alreadyAcknowledged: string[]; stillSuspended: boolean }
  | { refused: 'not_as_shown' | 'wrong_operation' | 'too_many' };

/** Suspensions are paged this many at a time. */
export const WISP_SUSPENSION_PAGE_SIZE = 50;

/** The acknowledgement reason, trimmed, is 1..500 characters (mirrors `action_intents_wisp_ack_shape_chk`). */
export const WISP_ACK_REASON_MAX_LENGTH = 500;

/** The wire form of an adverse time: UTC, microseconds. */
export const WISP_ADVERSE_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** At most this many legacy (unkeyed) candidate rows are keyed per operation read. */
export const WISP_LEGACY_SUSPENSION_SCAN_LIMIT = 10_000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The reason as stored: trimmed, 1..500 characters (counted in code points,
 * as Postgres `char_length` counts them). Null when it does not fit.
 */
export function normalizeWispAckReason(reason: string): string | null {
  const trimmed = reason.trim();
  const length = [...trimmed].length;
  return length >= 1 && length <= WISP_ACK_REASON_MAX_LENGTH ? trimmed : null;
}

// --- SQL fragments (alias `a` = action_intents) ------------------------------

/** Adverse, acknowledged or not (D8). The trigger's rule, verbatim. */
const ADVERSE = sql`(
  a.trigger_kind = 'wisp_assessment'
  AND (
    (a.status = 'failed'
     AND (a.wisp_dispatch = 'dispatched'
          OR (a.wisp_dispatch IS NULL
              AND a.executed_at IS NOT NULL
              AND a.error_code IS DISTINCT FROM 'execution_lost')))
    OR a.wisp_verification = 'did_not_hold'
  )
)`;

/**
 * Unacknowledged and adverse. The redundant middle conjuncts are the partial
 * index's own predicate (`action_intents_wisp_adverse_idx`), spelled out so
 * the planner can prove the index applies.
 */
const UNACKNOWLEDGED_ADVERSE = sql`(
  a.trigger_kind = 'wisp_assessment'
  AND a.wisp_ack_at IS NULL
  AND (a.status = 'failed' OR a.wisp_verification = 'did_not_hold')
  AND ${ADVERSE}
)`;

const KIND = sql`(CASE WHEN a.wisp_verification = 'did_not_hold' THEN 'did_not_hold' ELSE 'failed' END)`;

/**
 * W03b (plan D7): a policy-authorised attempt that could not be confirmed,
 * acknowledged or not. The lifecycle trigger's acknowledgement rule
 * (migrations/2027-02-02-160000-action-intents-wisp-unattended.sql) admits
 * exactly these besides the adverse ones; keep the two in step.
 */
const UNCONFIRMED = sql`(
  a.trigger_kind = 'wisp_assessment'
  AND a.decided_via = 'policy'
  AND a.wisp_unattended_reason = 'authorized'
  AND a.wisp_dispatch = 'indeterminate'
)`;

/** Unconfirmed and not yet acknowledged: what blocks unattended work besides the suspension. */
const UNACKNOWLEDGED_UNCONFIRMED = sql`(${UNCONFIRMED} AND a.wisp_ack_at IS NULL)`;

/**
 * An attempt's terminal time as timestamptz. `status_changed_at` is stamped on
 * every status change (and defaults to the insert time); `created_at` only
 * stands in for a row that somehow has none, so the time is never NULL. It is
 * a dispatched failure's adverse time and an unconfirmed attempt's shown time.
 */
const TERMINAL_AT = sql`COALESCE(a.status_changed_at, a.created_at)`;

/** The adverse time as timestamptz. */
const ADVERSE_AT = sql`(CASE WHEN a.wisp_verification = 'did_not_hold' THEN a.wisp_verified_at ELSE ${TERMINAL_AT} END)`;

/**
 * The kind a page shows for a listed attempt, and the kind an acknowledgement
 * must name: adverse first (`did_not_hold`, then a failure), then
 * `unconfirmed`; NULL for an attempt that is neither (never acknowledged).
 */
const SHOWN_KIND = sql`(CASE
  WHEN a.wisp_verification = 'did_not_hold' THEN 'did_not_hold'
  WHEN ${ADVERSE} THEN 'failed'
  WHEN ${UNCONFIRMED} THEN 'unconfirmed'
END)`;

/**
 * The time a page shows beside {@link SHOWN_KIND}: the adverse time. An
 * unconfirmed attempt is never `did_not_hold` there (adverse comes first), so
 * it is shown at {@link TERMINAL_AT}. ONE expression for the list, its cursor
 * and the acknowledgement.
 */
const SHOWN_AT = ADVERSE_AT;

/**
 * The adverse predicate (acknowledged or not, legacy rule included) and the
 * adverse time, over alias `a` = action_intents. Exported so W03a's credit
 * cutoff (`wispCredit.ts`) reads the one rule rather than a copy. The
 * unconfirmed predicate and the terminal time are exported for the same
 * reason (the late-failure revoke in `promotions.ts`).
 */
export {
  ADVERSE as WISP_ADVERSE_SQL,
  ADVERSE_AT as WISP_ADVERSE_AT_SQL,
  UNCONFIRMED as WISP_UNCONFIRMED_SQL,
  TERMINAL_AT as WISP_TERMINAL_AT_SQL,
};

/** The shown (adverse) time as wire text: UTC, microseconds. */
const ADVERSE_AT_TEXT = sql`to_char(${SHOWN_AT} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

interface AttemptRow {
  id: string;
  kind: WispAdverseKind;
  adverse_at: string;
  scope_device_id: string | null;
}

async function rowsOf<T>(executor: Database, statement: SQL): Promise<T[]> {
  return Array.from((await executor.execute(statement)) as unknown as Iterable<T>);
}

/** The op key of a row: the stored key, else the legacy key from its stored arguments. */
function rowOpKey(row: { wisp_op_key: string | null; action_name: string; args: unknown }): string {
  if (row.wisp_op_key !== null) return row.wisp_op_key;
  const args = row.args !== null && typeof row.args === 'object' && !Array.isArray(row.args)
    ? (row.args as Record<string, unknown>)
    : {};
  return canonicalPolicyKey(row.action_name, args);
}

function byAdverseOrder(x: AdverseAttempt, y: AdverseAttempt): number {
  if (x.adverseAt !== y.adverseAt) return x.adverseAt < y.adverseAt ? -1 : 1;
  return x.intentId < y.intentId ? -1 : x.intentId > y.intentId ? 1 : 0;
}

/**
 * The unacknowledged adverse attempts of `(org, op key)`, ordered by
 * `(adverseAt, intentId)`. Non-empty = suspended (for every grant of the
 * org). Runs on the ambient context by default; reads only, every query
 * filtered by `orgId`.
 *
 * Throws when more than {@link WISP_LEGACY_SUSPENSION_SCAN_LIMIT} legacy
 * candidate rows would have to be keyed: a fault, never "not suspended".
 */
export async function readWispOperationSuspension(
  orgId: string,
  opKey: string,
  executor: Database = ambientDb,
): Promise<AdverseAttempt[]> {
  const keyed = await rowsOf<AttemptRow>(executor, sql`
    SELECT a.id, ${KIND} AS kind, ${ADVERSE_AT_TEXT} AS adverse_at, a.scope_device_id
      FROM action_intents a
     WHERE a.org_id = ${orgId}
       AND a.wisp_op_key = ${opKey}
       AND ${UNACKNOWLEDGED_ADVERSE}`);

  // Legacy rows: no stored key. The op key always starts with the tool name
  // (`canonicalPolicyKey` → `tool` or `tool:<sub-operation>`), so only rows of
  // that tool can match; the exact key is computed in JS from the arguments.
  const legacy = await rowsOf<AttemptRow & { wisp_op_key: null; action_name: string; args: unknown }>(executor, sql`
    SELECT a.id, ${KIND} AS kind, ${ADVERSE_AT_TEXT} AS adverse_at, a.scope_device_id,
           a.wisp_op_key, a.action_name, a.arguments AS args
      FROM action_intents a
     WHERE a.org_id = ${orgId}
       AND a.wisp_op_key IS NULL
       AND (a.action_name = ${opKey} OR left(${opKey}, char_length(a.action_name) + 1) = a.action_name || ':')
       AND ${UNACKNOWLEDGED_ADVERSE}
     ORDER BY a.id
     LIMIT ${WISP_LEGACY_SUSPENSION_SCAN_LIMIT + 1}`);
  if (legacy.length > WISP_LEGACY_SUSPENSION_SCAN_LIMIT) {
    throw new Error(
      `readWispOperationSuspension: more than ${WISP_LEGACY_SUSPENSION_SCAN_LIMIT} unkeyed adverse Wisp rows for one tool; refusing to answer from a partial scan`,
    );
  }

  const attempts: AdverseAttempt[] = [
    ...keyed,
    ...legacy.filter((row) => rowOpKey(row) === opKey),
  ].map((row) => ({ intentId: row.id, kind: row.kind, adverseAt: row.adverse_at, deviceId: row.scope_device_id }));
  return attempts.sort(byAdverseOrder);
}

/**
 * W03b (plan D7 "Two predicates"; wave map C7 "Suspension", C11): what blocks
 * UNATTENDED work for `(org, op key)`. A superset of the suspension above:
 *  - every unacknowledged adverse attempt ({@link readWispOperationSuspension},
 *    legacy rows included, same bound and fault); and
 *  - every unacknowledged POLICY-AUTHORISED attempt (`decided_via = 'policy'`
 *    and `wisp_unattended_reason = 'authorized'`) recorded `indeterminate`
 *    ("could not confirm"). Such an attempt does not suspend person-approved
 *    work and does not end a promotion; it holds unattended work until a person
 *    acknowledges it (kind `unconfirmed`), which stamps `wisp_ack_at`.
 * Policy-authorised attempts exist only from W03b, so every one is keyed
 * (`wisp_op_key` set); no legacy scan is needed for the second set.
 *
 * Reads only, on the ambient context by default (the caller's transaction:
 * the unattended decision and the last check). Throws on a read fault, which
 * callers treat as a fault (nothing authorised), never as "not blocked".
 */
export interface WispOperationBlock {
  blocked: boolean;
  adverse: AdverseAttempt[];
  unconfirmed: Array<{ intentId: string; deviceId: string | null }>;
}

export async function readWispOperationBlocked(
  orgId: string,
  opKey: string,
  executor: Database = ambientDb,
): Promise<WispOperationBlock> {
  const adverse = await readWispOperationSuspension(orgId, opKey, executor);
  const unconfirmed = await rowsOf<{ id: string; scope_device_id: string | null }>(executor, sql`
    SELECT a.id, a.scope_device_id
      FROM action_intents a
     WHERE a.org_id = ${orgId}
       AND a.wisp_op_key = ${opKey}
       AND ${UNACKNOWLEDGED_UNCONFIRMED}
     ORDER BY a.id`);
  return {
    blocked: adverse.length > 0 || unconfirmed.length > 0,
    adverse,
    unconfirmed: unconfirmed.map((row) => ({ intentId: row.id, deviceId: row.scope_device_id })),
  };
}

/**
 * One page (at most {@link WISP_SUSPENSION_PAGE_SIZE}) of the org's
 * unacknowledged adverse attempts and (W03b) unacknowledged unconfirmed
 * attempts (kind `unconfirmed`, at their terminal time) across every
 * operation, ordered by `(adverseAt, intentId)`, after `cursor`. Independent
 * of any operations list. `next` is the last item's position when more follow.
 *
 * The cursor is validated (wire time format, uuid) and throws a `TypeError`
 * when malformed; the route validates first.
 */
export async function pageWispSuspensions(
  orgId: string,
  cursor: WispSuspensionCursor | null,
  executor: Database = ambientDb,
): Promise<WispSuspensionPage> {
  if (cursor !== null && (!WISP_ADVERSE_AT_PATTERN.test(cursor.adverseAt) || !UUID_PATTERN.test(cursor.intentId.toLowerCase()))) {
    throw new TypeError('pageWispSuspensions: malformed cursor');
  }
  const after = cursor === null
    ? sql`TRUE`
    : sql`(${SHOWN_AT}, a.id) > (${cursor.adverseAt}::timestamptz, ${cursor.intentId.toLowerCase()}::uuid)`;

  const rows = await rowsOf<{
    id: string;
    kind: WispAcknowledgeKind;
    adverse_at: string;
    scope_device_id: string | null;
    wisp_op_key: string | null;
    action_name: string;
    args: unknown;
  }>(executor, sql`
    SELECT a.id, ${SHOWN_KIND} AS kind, ${ADVERSE_AT_TEXT} AS adverse_at, a.scope_device_id,
           a.wisp_op_key, a.action_name,
           CASE WHEN a.wisp_op_key IS NULL THEN a.arguments END AS args
      FROM action_intents a
     WHERE a.org_id = ${orgId}
       AND (${UNACKNOWLEDGED_ADVERSE} OR ${UNACKNOWLEDGED_UNCONFIRMED})
       AND ${after}
     ORDER BY ${SHOWN_AT}, a.id
     LIMIT ${WISP_SUSPENSION_PAGE_SIZE + 1}`);

  const items = rows.slice(0, WISP_SUSPENSION_PAGE_SIZE).map((row) => ({
    intentId: row.id,
    opKey: rowOpKey(row),
    kind: row.kind,
    adverseAt: row.adverse_at,
    deviceId: row.scope_device_id,
  }));
  const last = items[items.length - 1];
  return {
    items,
    next: rows.length > WISP_SUSPENSION_PAGE_SIZE && last ? { adverseAt: last.adverseAt, intentId: last.intentId } : null,
  };
}

/**
 * A person acknowledges the adverse attempts, and (W03b) the unconfirmed
 * attempts, they were shown, under the per-operation lock, in the caller's
 * transaction.
 *
 * The route (routes/aiAgentWispTrust.ts) calls this on its request-scoped executor (the
 * person's org scope and user id), then writes its audit row in the same
 * transaction. Nothing here commits, and nothing switches to system scope:
 * the lifecycle trigger accepts the write only from the session's own user.
 *
 * In order:
 *  1. more than {@link WISP_ACKNOWLEDGE_MAX_ATTEMPTS} attempts → `too_many`,
 *     before any read;
 *  2. a malformed or duplicated id, or an empty list → `wrong_operation` /
 *     `not_as_shown`, before any read;
 *  3. `pg_advisory_xact_lock(hashtextextended('wisp-operation:<org>:<op>', 0))`
 *     — the same lock a Wisp attempt's terminal transition and verdict take,
 *     so no failure of this operation commits while this runs;
 *  4. the listed rows `FOR UPDATE`, in id order;
 *  5. any id not found (another org, or not visible), not a Wisp row, or of
 *     another operation → `wrong_operation`; any whose kind or time NOW
 *     ({@link SHOWN_KIND}, {@link SHOWN_AT}) differs from what was shown, or
 *     that is neither adverse nor unconfirmed now → `not_as_shown`. So an
 *     attempt shown as `unconfirmed` that has since become adverse is
 *     refused, and so is a person-approved `indeterminate` attempt shown as
 *     `unconfirmed` (it is never unconfirmed). Either refuses the whole
 *     request with nothing written;
 *  6. rows someone already acknowledged are skipped and reported;
 *  7. the rest are stamped in one statement (rows already locked in id order):
 *     `wisp_ack_by_user_id = userId`, `wisp_ack_reason = <trimmed reason>`;
 *     the trigger stamps `wisp_ack_at`;
 *  8. `stillSuspended` = whether unattended work of the operation is still
 *     held, by the full blocking rule ({@link readWispOperationBlocked}): an
 *     unacknowledged adverse attempt, or an unacknowledged attempt Wisp could
 *     not confirm (one that committed after the page rendered keeps it held).
 *
 * This is the one transaction allowed to update several intents (plan D8).
 *
 * Throws (a fault, never a refusal) on a reason that does not fit, outside a
 * database context, or in system scope.
 */
export async function acknowledgeWispAttempts(
  input: AcknowledgeWispAttemptsInput,
  executor: Database,
): Promise<AcknowledgeWispAttemptsResult> {
  if (input.attempts.length > WISP_ACKNOWLEDGE_MAX_ATTEMPTS) return { refused: 'too_many' };

  const reason = normalizeWispAckReason(input.reason);
  if (reason === null) {
    throw new RangeError(`acknowledgeWispAttempts: the reason is 1..${WISP_ACK_REASON_MAX_LENGTH} characters after trimming`);
  }
  // A page never shows nothing, and never shows one attempt twice.
  if (input.attempts.length === 0) return { refused: 'not_as_shown' };
  const shown = new Map<string, WispShownAttempt>();
  for (const attempt of input.attempts) {
    const id = attempt.intentId.trim().toLowerCase();
    if (!UUID_PATTERN.test(id)) return { refused: 'wrong_operation' };
    if (shown.has(id)) return { refused: 'not_as_shown' };
    shown.set(id, attempt);
  }

  // Ids are compared as Postgres renders a uuid (lower case), and the lock
  // string must be byte-identical to the one the terminal transition takes.
  const orgId = input.orgId.trim().toLowerCase();

  assertInTransaction('acknowledgeWispAttempts');
  if (getCurrentDbAccessContext()?.scope === 'system') {
    throw new Error('acknowledgeWispAttempts: an acknowledgement is written by the signed-in person, never system scope');
  }

  await executor.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${wispOperationLockKey(orgId, input.opKey)}, 0))`);

  const ids = [...shown.keys()].sort();
  const idList = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
  // Step 4 on its own, short statement (it is what a waiter's
  // pg_stat_activity shows); step 5 then reads the locked rows' current
  // values in a new snapshot.
  await executor.execute(sql`
    SELECT a.id FROM action_intents a
     WHERE a.id IN (${idList})
     ORDER BY a.id
       FOR UPDATE`);
  const rows = await rowsOf<{
    id: string;
    org_id: string;
    trigger_kind: string | null;
    wisp_op_key: string | null;
    action_name: string;
    args: unknown;
    kind: WispAcknowledgeKind | null;
    adverse_at: string;
    acknowledged: boolean;
  }>(executor, sql`
    SELECT a.id, a.org_id, a.trigger_kind, a.wisp_op_key, a.action_name,
           CASE WHEN a.wisp_op_key IS NULL THEN a.arguments END AS args,
           ${SHOWN_KIND} AS kind,
           ${ADVERSE_AT_TEXT} AS adverse_at,
           (a.wisp_ack_at IS NOT NULL) AS acknowledged
      FROM action_intents a
     WHERE a.id IN (${idList})
     ORDER BY a.id`);

  const found = new Map(rows.map((row) => [row.id, row]));
  for (const id of ids) {
    const row = found.get(id);
    if (!row || row.org_id !== orgId || row.trigger_kind !== 'wisp_assessment' || rowOpKey(row) !== input.opKey) {
      return { refused: 'wrong_operation' };
    }
  }
  for (const id of ids) {
    const row = found.get(id)!;
    const attempt = shown.get(id)!;
    // Neither adverse nor unconfirmed now (kind NULL), another kind, or another time.
    if (row.kind === null || row.kind !== attempt.kind || row.adverse_at !== attempt.adverseAt) {
      return { refused: 'not_as_shown' };
    }
  }

  const alreadyAcknowledged = ids.filter((id) => found.get(id)!.acknowledged);
  const toStamp = ids.filter((id) => !found.get(id)!.acknowledged);
  let acknowledged: string[] = [];
  if (toStamp.length > 0) {
    const stamped = await rowsOf<{ id: string }>(executor, sql`
      UPDATE action_intents
         SET wisp_ack_by_user_id = ${input.userId}::uuid,
             wisp_ack_reason = ${reason}
       WHERE org_id = ${orgId}
         AND wisp_ack_at IS NULL
         AND id IN (${sql.join(toStamp.map((id) => sql`${id}::uuid`), sql`, `)})
      RETURNING id`);
    acknowledged = stamped.map((row) => row.id).sort();
    if (acknowledged.length !== toStamp.length) {
      // The rows are locked; a short count means the write was filtered (RLS).
      throw new Error('acknowledgeWispAttempts: an acknowledgement write affected fewer rows than were locked');
    }
  }

  // The full blocking rule, read in this transaction under the operation
  // lock taken above (held to commit).
  const block = await readWispOperationBlocked(orgId, input.opKey, executor);
  return { acknowledged, alreadyAcknowledged, stillSuspended: block.blocked };
}
