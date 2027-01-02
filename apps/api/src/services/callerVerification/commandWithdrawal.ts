/**
 * Taking a challenge's device command back, so that no prompt appears for a
 * verification that has ended (#6354, #14978). A leaf: the service and the
 * workstation deliverer both use it. Every caller has locked or changed the
 * verification row first, in the same transaction: verification, then command.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../../db';
import { deviceCommands } from '../../db/schema/devices';
import { terminalPayloadErasureSet } from '../sensitiveCommandPayload';

/** Withdraw a command that no agent has claimed. False when there is none to withdraw. */
export async function withdrawCommand(commandId: string, reason: string): Promise<boolean> {
  const withdrawn = await db.update(deviceCommands).set({
    status: 'cancelled', completedAt: new Date(),
    result: { status: 'cancelled', reason },
    ...terminalPayloadErasureSet(),
  }).where(and(eq(deviceCommands.id, commandId), eq(deviceCommands.status, 'pending'))).returning({ id: deviceCommands.id });
  return withdrawn.length === 1;
}
