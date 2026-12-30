/**
 * Closes a CIS remediation action whose `apply_cis_remediation` command ended
 * without a recorded result (#15470).
 *
 * `processRemediationAction` (jobs/cisJobs.ts) leaves the action `in_progress`
 * on its command, and the agent-result handler (`handleCisCommandResult`) is
 * the only other writer. A command that expires, times out or is cancelled
 * never reaches that handler, so the reaper and the cancel propagation call
 * {@link settleCisRemediationWithoutResult}, and the reaper's
 * `cisRemediations` pass ({@link repairCisRemediations}) closes what they
 * missed.
 *
 * Provisional, like the command's own server timeout: the result handler
 * writes without a status condition, so a real answer that arrives later
 * replaces what is written here.
 */
import { and, asc, eq, isNotNull, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { cisRemediationActions, deviceCommands } from '../db/schema';
import type { ClaimCancelReason } from './commandClaimEligibility';
import { cancelledMessage } from './commandCancelPropagation';
import { SERVER_TIMEOUT_RESULT_STATUS } from './commandResultAcceptance';
import { captureException } from './sentry';
import { PG_UUID_REGEX } from '../utils/uuid';

export type CisRemediationEnd =
  /** The device never claimed the command. */
  | 'not_delivered'
  /** The device had the command and the server stopped waiting. */
  | 'no_answer'
  /** The device answered, but nothing recorded it on the action. */
  | 'not_recorded'
  | 'cancelled';

const FAILED_MESSAGE: Record<Exclude<CisRemediationEnd, 'cancelled'>, string> = {
  not_delivered: 'The device did not check in in time. Nothing was changed.',
  no_answer: 'The device did not report a result. The change may have been applied; run a scan to check.',
  not_recorded: 'The device answered, but the result was not recorded. Run a scan to check.',
};

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

/**
 * What a cancelled command says on its action: the reason its cancel stored on
 * the command. A suspension or an offboarding also cancels a command the device
 * already has (`executed_at` is set), and no result is accepted after that.
 */
function cancelMessage(command: { executedAt: Date | null; result: unknown } | undefined): string {
  const stored = (command?.result ?? {}) as Record<string, unknown>;
  const reason = text(stored.reason) ?? text(stored.error);
  if (command?.executedAt) {
    return `Cancelled after the device received it${reason ? ` (${reason})` : ''}. The change may have been applied; run a scan to check.`;
  }
  // Also the sentence of an action that was cancelled before its command was written (jobs/cisJobs.ts).
  if (reason === 'device_moved_org') return 'The device moved to another organization before the change was sent.';
  const generic = cancelledMessage();
  if (!reason) return generic;
  const named = cancelledMessage(reason as ClaimCancelReason);
  return named === generic ? `${generic} (${reason})` : named;
}

/**
 * Close the action that waits on `commandId`, through `executor` (the caller's
 * transaction). Only an `in_progress` action is written, so an outcome that is
 * already recorded stays. `executed_at` and the before/after states are the
 * device's evidence and are left alone.
 *
 * `actionId` is the one in the command's payload. It finds the action by its
 * primary key: `command_id` has no index. Without a valid one the action is
 * found by `commandId` alone.
 *
 * Call it after the command row is terminal: a cancel's reason is read there.
 *
 * @returns whether an action was closed.
 */
export async function settleCisRemediationWithoutResult(
  executor: Pick<typeof db, 'select' | 'update'>,
  input: { commandId: string; actionId?: unknown; end: CisRemediationEnd; completedAt: Date; commandStatus?: string },
): Promise<boolean> {
  const { commandId, actionId, end, completedAt } = input;
  let error: string;
  if (end === 'cancelled') {
    const [command] = await executor
      .select({ executedAt: deviceCommands.executedAt, result: deviceCommands.result })
      .from(deviceCommands)
      .where(eq(deviceCommands.id, commandId))
      .limit(1);
    error = cancelMessage(command);
  } else {
    error = FAILED_MESSAGE[end];
  }
  // The keys the result handler writes, so a reader finds them in one place.
  const outcome = {
    commandId,
    commandStatus: input.commandStatus ?? (end === 'cancelled' ? 'cancelled' : SERVER_TIMEOUT_RESULT_STATUS),
    error,
    completedAt: completedAt.toISOString(),
  };
  const closed = await executor
    .update(cisRemediationActions)
    .set({
      status: end === 'cancelled' ? 'cancelled' : 'failed',
      details: sql`coalesce(${cisRemediationActions.details}, '{}'::jsonb) || ${JSON.stringify(outcome)}::jsonb`,
    })
    .where(and(
      typeof actionId === 'string' && PG_UUID_REGEX.test(actionId) ? eq(cisRemediationActions.id, actionId) : undefined,
      eq(cisRemediationActions.commandId, commandId),
      eq(cisRemediationActions.status, 'in_progress'),
    ))
    .returning({ id: cisRemediationActions.id });
  return closed.length > 0;
}

/** Open actions one reaper pass closes at most. */
export const CIS_REMEDIATION_REPAIR_BATCH = 100;

/** The result handler runs after the command row is written; leave it this long. */
export const CIS_REMEDIATION_REPAIR_GRACE_MS = 15 * 60 * 1000;

type FinishedCommand = {
  status: string | null;
  executedAt: Date | null;
  result: unknown;
};

/** How a finished (or missing) command ended, read from its stored row. */
function endOf(command: FinishedCommand): { end: CisRemediationEnd; commandStatus: string } {
  if (command.status === null) return { end: 'no_answer', commandStatus: 'unknown' };
  if (command.status === 'cancelled') return { end: 'cancelled', commandStatus: 'cancelled' };
  if (command.status === 'completed') return { end: 'not_recorded', commandStatus: 'completed' };
  const result = command.result as Record<string, unknown> | null;
  // Only the server stamps `timedOutBy`; an answer from the device never carries it.
  const endedByServer = !result || (result.status === SERVER_TIMEOUT_RESULT_STATUS && result.timedOutBy != null);
  if (!endedByServer) return { end: 'not_recorded', commandStatus: 'failed' };
  // A claim stamps executed_at and a release clears it.
  return {
    end: command.executedAt === null ? 'not_delivered' : 'no_answer',
    commandStatus: SERVER_TIMEOUT_RESULT_STATUS,
  };
}

/**
 * Reaper pass (`cisRemediations`): close `in_progress` actions whose command
 * finished more than {@link CIS_REMEDIATION_REPAIR_GRACE_MS} ago or no longer
 * exists. That is an action from before #15470, or one whose settle or result
 * write failed. In a healthy system this finds nothing. Each action closes in
 * its own savepoint with the catch outside, so one failure does not cost the
 * rest. Runs in the reaper's system context. Returns the number closed.
 */
export async function repairCisRemediations(limit = CIS_REMEDIATION_REPAIR_BATCH): Promise<number> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - CIS_REMEDIATION_REPAIR_GRACE_MS);
  const stranded = await db
    .select({
      actionId: cisRemediationActions.id,
      commandId: cisRemediationActions.commandId,
      status: deviceCommands.status,
      executedAt: deviceCommands.executedAt,
      completedAt: deviceCommands.completedAt,
      result: deviceCommands.result,
    })
    .from(cisRemediationActions)
    .leftJoin(deviceCommands, eq(deviceCommands.id, cisRemediationActions.commandId))
    .where(and(
      eq(cisRemediationActions.status, 'in_progress'),
      isNotNull(cisRemediationActions.commandId),
      or(
        isNull(deviceCommands.id),
        and(
          notInArray(deviceCommands.status, ['pending', 'sent']),
          or(
            lt(deviceCommands.completedAt, cutoff),
            and(isNull(deviceCommands.completedAt), lt(deviceCommands.createdAt, cutoff)),
          ),
        ),
      ),
    ))
    .orderBy(asc(cisRemediationActions.createdAt), asc(cisRemediationActions.id))
    .limit(limit);

  let closed = 0;
  for (const row of stranded) {
    const commandId = row.commandId!;
    try {
      if (await withDbTransaction(() =>
        settleCisRemediationWithoutResult(db, { commandId, actionId: row.actionId, completedAt: row.completedAt ?? now, ...endOf(row) }))) closed++;
    } catch (err) {
      console.error('[cisRemediationSettle] could not close a stranded remediation action', {
        actionId: row.actionId,
        commandId,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, { area: 'cisRemediation.repair' });
    }
  }
  return closed;
}
