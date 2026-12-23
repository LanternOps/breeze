/**
 * The order rule for the types an agent keeps the last command of
 * (`typesDeliveredInOrder`, #15086): a command is not handed over while an older
 * one of its group, for the same device and target role, may still arrive. That is
 * one which is
 * - `pending` within its delivery deadline, or
 * - `sent` without an answer, and claimed less than `inFlightWindowMs` ago: the
 *   time a delivery can be on its way, as command reconcile counts it.
 *
 * Why it holds when two processes claim at the same moment. A claim turns
 * `pending` into `sent` in one committed UPDATE, so in every snapshot the older
 * command is one or the other from its insert until it ends. The look is a
 * statement of the newer one's own claim transaction, which runs READ COMMITTED
 * and has locked the newer row: the older one, whoever claims it and however far
 * that has come, is seen in one of the two states. The look locks nothing, and a
 * command waits only for strictly older ones (`created_at`, then `id`), so two
 * claims cannot wait for each other.
 *
 * Not seen: an older one whose insert commits after the newer one was claimed, and
 * one whose delivery is still tried, or given back, when the time is over.
 */
import { and, eq, gt, inArray, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { RECONCILE_LIMITS } from '@breeze/shared';
import type { db } from '../db';
import { neverAutoPrepare } from '../db/autoPrepare';
import { deviceCommands } from '../db/schema';
import type { HoldBehindOlder } from './commandClaimEligibility';
import { typesDeliveredInOrder } from './commandReconcilePolicy';

type Reader = Pick<typeof db, 'select'>;
type OrderedCommand = { readonly id: string; readonly type: string };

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
      sql`(${deviceCommands.createdAt}, ${deviceCommands.id}) < (${own.createdAt}, ${own.id})`,
    ))
    .where(and(
      inArray(own.id, ordered.map(({ id }) => id)),
      or(...[...new Set(ordered.map(({ type }) => type))].map((type) =>
        and(eq(own.type, type), inArray(deviceCommands.type, [...typesDeliveredInOrder(type)])))),
      inArray(deviceCommands.status, ['pending', 'sent']),
      or(
        and(
          eq(deviceCommands.status, 'pending'),
          or(isNull(deviceCommands.deliverBy), gt(deviceCommands.deliverBy, now)),
        ),
        and(
          eq(deviceCommands.status, 'sent'),
          gt(deviceCommands.executedAt, new Date(now.getTime() - windowMs)),
          // A claim stamped by a clock that ran ahead must not hold for as long as it did.
          lt(deviceCommands.executedAt, new Date(now.getTime() + windowMs)),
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
