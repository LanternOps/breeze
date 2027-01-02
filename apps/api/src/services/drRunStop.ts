import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db';
import { bareMetalRecoveries, deviceCommands } from '../db/schema';
import { PG_UUID_REGEX } from '../utils/uuid';
import { BareMetalRecoveryError, cancelBareMetalRecovery } from './bareMetalRecoveryService';
import { cancelDeviceCommands } from './commandCancelPropagation';
import { DR_RUN_STOPPED } from './drRehearsalDelivery';

/** Closes the recoveries of a stopped DR run that have not begun, which also frees their devices for the next run. */
export async function cancelWaitingDrRecoveries(run: { id: string; orgId: string }, userId: string | null): Promise<void> {
  const waiting = await db.select({ id: bareMetalRecoveries.id }).from(bareMetalRecoveries)
    .where(and(eq(bareMetalRecoveries.drExecutionId, run.id), eq(bareMetalRecoveries.status, 'created')));
  for (const { id } of waiting) {
    try {
      await cancelBareMetalRecovery({ recoveryId: id, orgId: run.orgId, userId, reason: DR_RUN_STOPPED });
    } catch (error) {
      if (!(error instanceof BareMetalRecoveryError)) throw error; // else it ended in the meantime
    }
  }
}

/**
 * Cancels what no device of a stopped DR run has yet: its recoveries that have
 * not begun, and its restore and rebuild commands. A command that is queued at
 * the same moment is refused at delivery (drRehearsalDelivery.ts).
 */
export async function cancelWaitingDrWork(run: { id: string; orgId: string; results: unknown }, userId: string): Promise<void> {
  await cancelWaitingDrRecoveries(run, userId);
  const results = run.results as { queuedCommands?: unknown; queuedRecoveries?: unknown } | null | undefined;
  const ids = [results?.queuedCommands, results?.queuedRecoveries]
    .flatMap((queued) => (Array.isArray(queued) ? queued : []))
    .map((entry: { commandId?: unknown } | null) => entry?.commandId)
    .filter((id): id is string => typeof id === 'string' && PG_UUID_REGEX.test(id));
  if (ids.length === 0) return;
  await cancelDeviceCommands({
    result: { status: 'cancelled', reason: DR_RUN_STOPPED, cancelledBy: userId },
    where: and(
      inArray(deviceCommands.id, ids),
      eq(deviceCommands.status, 'pending'),
      sql`(${deviceCommands.payload}->>'drExecutionId' = ${run.id} OR ${deviceCommands.payload}->>'recoveryId' IN (
        SELECT r.id::text FROM ${bareMetalRecoveries} r WHERE r.dr_execution_id = ${run.id}))`,
    )!,
  });
}
