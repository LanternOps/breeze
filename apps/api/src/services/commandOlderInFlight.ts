/**
 * The order rule for the types an agent keeps the last command of
 * (`typesDeliveredInOrder`, #15086): a command is not handed over while an older
 * one of its group, for the same device and target role, may still arrive. That is
 * one which is
 * - `pending` within its delivery deadline, or
 * - `sent` without an answer, and claimed less than `inFlightWindowMs` ago: the
 *   time a delivery can be on its way, as command reconcile counts it. A restart
 *   schedule holds this way only with a delay of `RESTART_HOLDS_FROM_MINUTES` or more.
 *
 * Why the delay of a restart matters. The agent may have taken the older schedule
 * and only its answer was lost. Were the newer one held until after that restart,
 * the first heartbeat would bring it and the device would restart a second time.
 * With a short delay the newer one goes out at once and replaces the older, and may
 * be overtaken by it as before #15086. A command is held for `inFlightWindowMs` and
 * then until the next heartbeat, so with a heartbeat interval above about 9 minutes
 * (the default is 1, an agent's own configuration allows 60) the second restart is
 * still possible with a delay just over the limit, as it is when a person answers the
 * prompt with "restart now". Accepted: it takes a lost answer as well, the second
 * restart is announced like any other, and a longer limit would leave the default
 * delay of 15 minutes without an order.
 *
 * Why it holds when two processes claim at the same moment. A claim turns
 * `pending` into `sent` in one committed UPDATE, so in every snapshot the older
 * command is one or the other from its insert until it ends. The look is a
 * statement of the newer one's own claim transaction, which runs READ COMMITTED
 * and has locked the newer row: the older one, whoever claims it and however far
 * that has come, is seen in one of the two states. The look locks nothing, and a
 * command waits only for strictly older ones (`isQueuedBefore`), so two claims
 * cannot wait for each other.
 *
 * Not seen, so the newer one goes ahead:
 * - an older one whose insert commits after the newer one was claimed;
 * - one whose delivery is still tried, or given back, when the time is over;
 * - one that command reconcile has just sent again: that keeps the time of its claim.
 *
 * Limits of a hold:
 * - A held command keeps its place in the heartbeat's batch. Ten or more of them for
 *   one device keep everything behind them waiting until the hold ends.
 * - An older one that is held itself because its eligibility cannot be checked holds
 *   the newer one for as long, at most until the older one's delivery deadline.
 * - A stranded patch restart is not given back once a newer schedule was handed over
 *   (`releaseStrandedPatchRestart`). Was that one lost too, neither arrives.
 * - While servers from before and after `queue_seq` run together, two commands of one
 *   transaction can wait for each other: the older version goes by id. This ends when
 *   that version is gone or the time of the hold is over.
 */
import { and, eq, gt, inArray, isNull, lt, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { RECONCILE_LIMITS } from '@breeze/shared';
import type { db } from '../db';
import { neverAutoPrepare } from '../db/autoPrepare';
import { deviceCommands } from '../db/schema';
import type { HoldBehindOlder } from './commandClaimEligibility';
import { TYPES_DELIVERED_IN_ORDER, typesDeliveredInOrder } from './commandReconcilePolicy';

type Reader = Pick<typeof db, 'select'>;
type OrderedCommand = { readonly id: string; readonly type: string };

/** The least delay with which a restart schedule on its way holds a newer one. */
export const RESTART_HOLDS_FROM_MINUTES = 10;

/** A delay that is missing or not a number counts as short. The cast is reached only for a number, so no payload can fail the query. */
const restartIsNotNear = (): SQL => sql`CASE WHEN jsonb_typeof(${deviceCommands.payload}->'delayMinutes') = 'number'
  THEN (${deviceCommands.payload}->'delayMinutes')::numeric >= ${RESTART_HOLDS_FROM_MINUTES} ELSE false END`;

/** Of the table or of an alias of it. */
type OrderColumns = Readonly<Record<'createdAt' | 'queueSeq' | 'id', AnyPgColumn>>;

/**
 * Which of two commands was queued first: by age, then, as commands queued in one
 * transaction have the same age, in the order they were written (`queue_seq`,
 * #16022). Two from before that column have none and go by id.
 */
const queuePosition = ({ createdAt, queueSeq, id }: OrderColumns): SQL => sql`(${createdAt}, COALESCE(${queueSeq}, 0), ${id})`;
export const isQueuedBefore = (older: OrderColumns, newer: OrderColumns): SQL => sql`${queuePosition(older)} < ${queuePosition(newer)}`;

/**
 * The order in which a heartbeat takes the waiting commands, the same as above: a
 * stop and the start after it must not change places. Of those without a
 * `queue_seq`, the types above go by id and after the others, which go by their
 * place in the table.
 */
export const claimOrder = (): SQL[] => [
  sql`${deviceCommands.createdAt}`,
  sql`${deviceCommands.queueSeq} NULLS FIRST`,
  sql`CASE WHEN ${inArray(deviceCommands.type, [...TYPES_DELIVERED_IN_ORDER])} THEN ${deviceCommands.id} END NULLS FIRST`,
  sql`${deviceCommands}.ctid`,
];

const isOrdered = ({ type }: OrderedCommand): boolean => typesDeliveredInOrder(type).length > 0;

/**
 * Those of the commands that an older one is ahead of, as the rule above has it.
 * `ignore`: older ones the caller decides about itself. No statement for a type
 * whose order does not matter.
 */
export async function commandsBehindOlder(
  reader: Reader,
  commands: readonly OrderedCommand[],
  { now, ignore = [] }: { now: Date; ignore?: readonly string[] },
): Promise<ReadonlySet<string>> {
  const ordered = commands.filter(isOrdered);
  if (ordered.length === 0) return new Set();
  const windowMs = RECONCILE_LIMITS.inFlightWindowMs;
  const own = alias(deviceCommands, 'own');
  // #13913: never automatically prepared. `status` is bound, and only a custom
  // plan can prove the open-rows partial index usable for it. Grouped, not an
  // EXISTS or a LIMIT 1: to find one row fast the planner may walk the whole
  // fleet's open rows by age (idx_device_commands_pending_created) and find none.
  const rows = await neverAutoPrepare(reader
    .select({ id: own.id })
    .from(own)
    .innerJoin(deviceCommands, and(
      eq(deviceCommands.deviceId, own.deviceId),
      eq(deviceCommands.targetRole, own.targetRole),
      isQueuedBefore(deviceCommands, own),
    ))
    .where(and(
      inArray(own.id, ordered.map(({ id }) => id)),
      or(...[...new Set(ordered.map(({ type }) => type))].map((type) =>
        and(eq(own.type, type), inArray(deviceCommands.type, [...typesDeliveredInOrder(type)])))),
      inArray(deviceCommands.status, ['pending', 'sent']),
      or(
        and(
          eq(deviceCommands.status, 'pending'),
          // The clock that the claim of the older one asks (`withinDeliveryDeadline`).
          or(isNull(deviceCommands.deliverBy), sql`${deviceCommands.deliverBy} > clock_timestamp()`),
        ),
        and(
          eq(deviceCommands.status, 'sent'),
          gt(deviceCommands.executedAt, new Date(now.getTime() - windowMs)),
          // A claim stamped by a clock that ran ahead must not hold for as long as it did.
          lt(deviceCommands.executedAt, new Date(now.getTime() + windowMs)),
          or(ne(deviceCommands.type, 'schedule_reboot'), restartIsNotNear()),
        ),
      ),
      ignore.length > 0 ? notInArray(deviceCommands.id, [...ignore]) : undefined,
    ))
    .groupBy(own.id));
  return new Set(rows.map(({ id }) => id));
}

/**
 * The rule for the commands of one claim, given in the order they go out, or
 * undefined when none of them is of such a type. An older one of the same claim
 * goes out first and holds nothing back, unless it is itself held.
 */
export function holdBehindOlder(reader: Reader, claim: readonly OrderedCommand[], now: Date): HoldBehindOlder | undefined {
  const ordered = claim.filter(isOrdered);
  if (ordered.length === 0) return undefined;
  return async (claimable, cancelled) => {
    const mayGo = new Set(claimable.map(({ id }) => id));
    const ended = new Set(cancelled.map(({ id }) => id));
    const behind = await commandsBehindOlder(reader, ordered.filter(({ id }) => mayGo.has(id)), {
      now, ignore: ordered.map(({ id }) => id),
    });
    const stoppedGroups = new Set<string>();
    const waiting = new Set<string>();
    for (const { id, type } of ordered) {
      if (ended.has(id)) continue;
      const group = typesDeliveredInOrder(type)[0]!;
      if (mayGo.has(id) && !behind.has(id) && !stoppedGroups.has(group)) continue;
      stoppedGroups.add(group);
      if (mayGo.has(id)) waiting.add(id);
    }
    return waiting;
  };
}
