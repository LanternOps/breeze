/**
 * Whether a waiting `caller_verify` command still has a verification to ask about
 * (#6354), read by the claim that is about to deliver it
 * (`partitionClaimable`, services/commandClaimEligibility.ts). A leaf: every claim
 * path imports it.
 */
import { and, eq, inArray } from 'drizzle-orm';
import type { db } from '../../db';
import { callerVerifications as v } from '../../db/schema/callerVerification';

/**
 * Which of these commands belong to a verification that is still `pending`. One
 * read of cv_command_uq, in a savepoint so that a failure leaves the claim's
 * transaction usable. It takes no lock: the claim holds the command rows, and
 * whoever withdraws one locks the verification first, then its command.
 */
export async function commandsWithLiveVerification(
  tx: Pick<typeof db, 'transaction'>,
  commandIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const rows = await tx.transaction((sp) => sp
    .select({ commandId: v.agentCommandId })
    .from(v)
    .where(and(inArray(v.agentCommandId, [...commandIds]), eq(v.status, 'pending'))));
  return new Set(rows.map(({ commandId }) => commandId!));
}
