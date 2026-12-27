/**
 * The check at delivery of a DR run's restore commands. A rehearsal runs only
 * steps that have a rehearsal form (DR_REHEARSAL_STEP_TYPES), which is also
 * checked at start and at dispatch; a run that was stopped restores nothing
 * more. Leaf module: the claim (commandClaimEligibility.ts) and the DR service
 * both import it.
 */
import { eq } from 'drizzle-orm';
import { DR_STEP_BARE_METAL_REBUILD, hasDrRehearsalForm, normalizeDrStepType } from '@breeze/shared/constants';
import type { db } from '../db';
import { bareMetalRecoveries, drExecutions } from '../db/schema';
import { PG_UUID_REGEX } from '../utils/uuid';

/** The refusal code at start and at delivery. */
export const REHEARSAL_NOT_SUPPORTED = 'rehearsal_not_supported';
/** The reason on a command that was still waiting when its run was stopped. */
export const DR_RUN_STOPPED = 'dr_run_stopped';
/** What the run shows for a step refused at dispatch or at delivery. */
export const NO_REHEARSAL_FORM_MESSAGE = 'This step type has no rehearsal form';

type DrCommand = { type: string; payload: unknown };

function payloadOf(command: DrCommand): Record<string, unknown> {
  return command.payload && typeof command.payload === 'object' && !Array.isArray(command.payload)
    ? command.payload as Record<string, unknown>
    : {};
}

/** The recovery that a rebuild command runs, or null. The recovery, not the command, names the run. */
function rebuildRecoveryId(command: DrCommand): string | null {
  if (normalizeDrStepType(command.type) !== DR_STEP_BARE_METAL_REBUILD) return null;
  const { recoveryId } = payloadOf(command);
  return typeof recoveryId === 'string' && PG_UUID_REGEX.test(recoveryId) ? recoveryId : null;
}

/**
 * A restore command of a DR run, of a step type that a rehearsal does not run,
 * or a rebuild, which can be of one. No other command needs the run to be read.
 */
export function needsDrRunCheck(command: DrCommand): boolean {
  if (rebuildRecoveryId(command)) return true;
  if (normalizeDrStepType(command.type) === null || hasDrRehearsalForm(command.type)) return false;
  const { drExecutionId, executionType } = payloadOf(command);
  return typeof drExecutionId === 'string' || executionType === 'rehearsal';
}

/**
 * The refusal of such a command when its run was stopped or is a rehearsal,
 * else null. The row of the run decides, in both directions; the payload counts
 * only when there is no row to read. So a failover or a failback is delivered.
 * A failed read throws and the claim holds the command for the next one.
 */
export async function drRunDeliveryRefusal(
  reader: Pick<typeof db, 'select'>,
  command: DrCommand,
): Promise<typeof REHEARSAL_NOT_SUPPORTED | typeof DR_RUN_STOPPED | null> {
  if (!needsDrRunCheck(command)) return null;
  const recoveryId = rebuildRecoveryId(command);
  if (recoveryId) {
    const [run] = await reader
      .select({ status: drExecutions.status })
      .from(bareMetalRecoveries)
      .innerJoin(drExecutions, eq(drExecutions.id, bareMetalRecoveries.drExecutionId))
      .where(eq(bareMetalRecoveries.id, recoveryId))
      .limit(1);
    return run?.status === 'aborted' ? DR_RUN_STOPPED : null;
  }
  const { drExecutionId, executionType } = payloadOf(command);
  let runType = executionType;
  if (typeof drExecutionId === 'string' && PG_UUID_REGEX.test(drExecutionId)) {
    const [run] = await reader
      .select({ executionType: drExecutions.executionType, status: drExecutions.status })
      .from(drExecutions)
      .where(eq(drExecutions.id, drExecutionId))
      .limit(1);
    if (run?.status === 'aborted') return DR_RUN_STOPPED;
    if (run) runType = run.executionType;
  }
  return runType === 'rehearsal' ? REHEARSAL_NOT_SUPPORTED : null;
}

/** True for the stored row of a command that the claim refused with this reason. */
export function wasRefusedAsRehearsal(command: { status: string; result: unknown } | undefined): boolean {
  const result = command?.result;
  return command?.status === 'cancelled'
    && !!result && typeof result === 'object'
    && (result as { reason?: unknown }).reason === REHEARSAL_NOT_SUPPORTED;
}
