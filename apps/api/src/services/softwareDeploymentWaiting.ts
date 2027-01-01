/**
 * The rows of a `policy_window` deployment (`window_wait_until` is set): a
 * device whose install could not begin waits for its next window again, and an
 * answer, a timeout or a cancel reaches only the attempt it belongs to. Rows of
 * the other schedules never come here; each path asks {@link policyWindowRowOf}
 * first.
 *
 * Every function that writes expects the row locked, before any command
 * (softwareInstallRowLock.ts).
 */
import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { db } from '../db';
import { deploymentResults, deviceCommands } from '../db/schema';
import { SERVER_TIMEOUT_RESULT_STATUS } from './commandResultAcceptance';
import { terminalPayloadErasureSet } from './sensitiveCommandPayload';
import { lockPendingRowsOfDevice } from './softwareDeploymentDeviceExit';
import { deploymentIdOfInstall, isPolicyWindowRow, type InstallRowLock } from './softwareInstallRowLock';

type Reader = Pick<typeof db, 'select'>;
type Writer = Pick<typeof db, 'select' | 'update'>;

export type LockedInstallRow = Extract<InstallRowLock, { kind: 'locked' }>['row'];

/** The one text of §4 that fits a row whose install was queued at least once. */
export const NOT_STARTED_IN_ITS_WINDOWS =
  'The install could not begin on this device in its maintenance windows in 35 days. The device was offline, or not ready in time. The software was not installed.';
export const AGENT_INSTALLED_AGAIN =
  'The agent was installed again before it answered. The software may be installed.';
/** What a cancel says of an install that was sent once: nobody knows if the device has it. `why`: the reason of a refusal. */
export const cancelledAfterSending = (why?: string): string =>
  `Cancelled after it was sent to the device once${why ? `: ${why}` : ''}. The device may have it all the same.`;

/** The locked row, when it belongs to a `policy_window` deployment. */
export function policyWindowRowOf(lock: InstallRowLock | undefined): LockedInstallRow | null {
  return lock?.kind === 'locked' && isPolicyWindowRow(lock.row) ? lock.row : null;
}

/** Which attempt an install command belongs to. The payload of a closed command keeps it. */
export function attemptOf(payload: unknown): number {
  const attempt = (payload as { retryCount?: unknown } | null | undefined)?.retryCount;
  return typeof attempt === 'number' ? attempt : 0;
}

/**
 * The row that a command may still end: pending, and linked to this command. For
 * a `policy_window` row also: not waiting, and at the attempt of the command, so
 * an old command never ends a row that waits or has a newer one.
 */
export function rowOfCommandCondition(command: { id: string; type: string; payload: unknown }): SQL {
  const linkedAndPending = [eq(deploymentResults.deviceCommandId, command.id), eq(deploymentResults.status, 'pending')];
  if (deploymentIdOfInstall(command) === null) return and(...linkedAndPending)!;
  return and(
    ...linkedAndPending,
    or(isNull(deploymentResults.windowWaitUntil), atAttempt(attemptOf(command.payload))),
  )!;
}

/** Not waiting, and at this attempt. */
const atAttempt = (attempt: number): SQL =>
  and(isNull(deploymentResults.windowNextCheckAt), eq(deploymentResults.retryCount, attempt))!;

/** Whether the command installs for a `policy_window` deployment. Without a lock: `window_wait_until` is never set later and never emptied. */
export async function isPolicyWindowInstall(
  tx: Reader,
  command: { id: string; type: string; payload: unknown },
): Promise<boolean> {
  const deploymentId = deploymentIdOfInstall(command);
  if (deploymentId === null) return false;
  const [row] = await tx
    .select({ id: deploymentResults.id })
    .from(deploymentResults)
    .innerJoin(deviceCommands, eq(deviceCommands.deviceId, deploymentResults.deviceId))
    .where(and(
      eq(deviceCommands.id, command.id),
      eq(deploymentResults.deploymentId, deploymentId),
      isNotNull(deploymentResults.windowWaitUntil),
    ))
    .limit(1);
  return row !== undefined;
}

/**
 * The install of this command did not begin, and nothing was changed on the
 * device. `row` is locked and was read under that lock. `now` is the clock of
 * this process, read after the lock was held: a path can wait long for the row,
 * and a time from before the wait would send a device back whose 35 days are over.
 * - `waiting`: waits again, first check now, attempt number plus one.
 * - `cancelled`: a person had asked to cancel, so the row ends as cancelled.
 * - `ended`: its 35 days are over, so the row ends as failed with the reason.
 * - `not_current`: nothing was written. The row has ended, waits already, names
 *   another command, or belongs to another schedule.
 */
export async function returnRowToWaiting(
  tx: Writer,
  input: { row: LockedInstallRow; commandId: string; now: Date },
): Promise<'waiting' | 'cancelled' | 'ended' | 'not_current'> {
  const { row, commandId, now } = input;
  if (row.windowWaitUntil === null || !isOpenFor(row, commandId)) return 'not_current';

  const outcome = row.cancelRequestedAt !== null ? 'cancelled' : row.windowWaitUntil > now ? 'waiting' : 'ended';
  const written = await tx
    .update(deploymentResults)
    .set(
      outcome === 'waiting'
        ? { windowNextCheckAt: now, retryCount: row.retryCount + 1 }
        : outcome === 'cancelled'
          ? { status: 'cancelled' as const, completedAt: now }
          : { status: 'failed' as const, errorMessage: NOT_STARTED_IN_ITS_WINDOWS, completedAt: now },
    )
    .where(and(
      eq(deploymentResults.id, row.id),
      eq(deploymentResults.deviceCommandId, commandId),
      eq(deploymentResults.status, 'pending'),
      atAttempt(row.retryCount),
    ))
    .returning({ id: deploymentResults.id });
  return written.length > 0 ? outcome : 'not_current';
}

const isOpenFor = (row: LockedInstallRow, commandId: string): boolean =>
  row.status === 'pending' && row.windowNextCheckAt === null && row.deviceCommandId === commandId;

/** What an answer of the agent does to its `policy_window` row. `none`: it stays on its command only. */
export type AnswerEffect = 'complete' | 'fail' | 'return' | 'none';

/**
 * Which answer counts (§2.5 of the spec). A success of this attempt or an
 * earlier one completes every row that is not completed: the software is on the
 * device. Anything else counts only for the attempt the row is at, while that
 * one is open.
 */
export function effectOfAnswer(
  row: LockedInstallRow,
  command: { id: string; attempt: number },
  answer: 'success' | 'failure' | 'window_passed',
): AnswerEffect {
  if (answer === 'success') return row.status !== 'completed' && command.attempt <= row.retryCount ? 'complete' : 'none';
  if (!isOpenFor(row, command.id) || command.attempt !== row.retryCount) return 'none';
  return answer === 'window_passed' ? 'return' : 'fail';
}

/** A send of this command was tried and given back. In rare cases the device has it all the same. */
export const wasSentOnce = (result: unknown): boolean => (result as { sentOnce?: unknown } | null | undefined)?.sentOnce === true;

/**
 * How an install that was sent once is closed: as a server timeout, which still
 * accepts a late answer (commandResultAcceptance.ts), and not as cancelled, which
 * accepts none. `cancel` is what a cancel would have written; its fields stay.
 */
export function closedAfterSending(cancel: Record<string, unknown>) {
  return {
    status: 'failed' as const,
    result: { error: cancelledAfterSending(), ...cancel, status: SERVER_TIMEOUT_RESULT_STATUS, timedOutBy: 'server' },
  };
}

/**
 * A success of an earlier attempt completed the row: the command that the row
 * names is not needed any more. Waits for a claim that holds it. One that was
 * handed over stays, as it cannot be called back; its delivery ends now, so if
 * that send fails and is given back, nobody hands it over again.
 */
export async function closeQueuedCommandOfRow(
  tx: Writer,
  input: { row: LockedInstallRow; answeredCommandId: string; now: Date },
): Promise<void> {
  const commandId = input.row.deviceCommandId;
  if (commandId === null || commandId === input.answeredCommandId) return;
  const [command] = await tx
    .select({ status: deviceCommands.status, result: deviceCommands.result })
    .from(deviceCommands)
    .where(and(eq(deviceCommands.id, commandId), inArray(deviceCommands.status, ['pending', 'sent'])))
    .for('update');
  if (!command) return;
  const locked = and(eq(deviceCommands.id, commandId), eq(deviceCommands.status, command.status));
  if (command.status === 'sent') {
    // The clock that a claim compares with.
    await tx.update(deviceCommands).set({ deliverBy: sql`clock_timestamp()` }).where(locked);
    return;
  }
  const cancel = {
    status: 'cancelled' as const,
    reason: 'earlier_attempt_succeeded',
    error: 'Not needed any more: an earlier install of this deployment succeeded on the device.',
  };
  await tx
    .update(deviceCommands)
    .set({
      ...(wasSentOnce(command.result) ? closedAfterSending(cancel) : { status: cancel.status, result: cancel }),
      completedAt: input.now,
      ...terminalPayloadErasureSet(),
    })
    .where(locked);
}

/**
 * Locks every pending row of the device by id, the rows of the other schedules
 * too, and answers with those of `policy_window` deployments.
 */
export async function lockPolicyWindowRowsOfDevice(tx: Reader, deviceId: string): Promise<LockedInstallRow[]> {
  return (await lockPendingRowsOfDevice(tx, deviceId)).filter(isPolicyWindowRow);
}

/**
 * The agent of the device was installed again, and no answer of the old one is
 * accepted any more. `commands` are the ones that the caller closes for it, as
 * they were before. A queued install waits again; one that the old agent had, or
 * may have had, fails: nobody can say what became of it. `now` as in
 * {@link returnRowToWaiting}.
 */
export async function endInstallsOfOldAgent(
  tx: Writer,
  input: {
    rows: readonly LockedInstallRow[];
    commands: ReadonlyArray<{ id: string; status: string; payload: unknown; result: unknown }>;
    now: Date;
  },
): Promise<void> {
  const rowOf = new Map(input.rows.map((row) => [row.deviceCommandId, row]));
  const unknownOutcome: string[] = [];
  for (const command of input.commands) {
    const row = rowOf.get(command.id);
    if (!row || !isOpenFor(row, command.id) || attemptOf(command.payload) !== row.retryCount) continue;
    if (command.status === 'pending' && !wasSentOnce(command.result)) {
      await returnRowToWaiting(tx, { row, commandId: command.id, now: input.now });
    } else {
      unknownOutcome.push(row.id);
    }
  }
  if (unknownOutcome.length === 0) return;
  await tx
    .update(deploymentResults)
    .set({ status: 'failed', errorMessage: AGENT_INSTALLED_AGAIN, completedAt: input.now })
    .where(and(inArray(deploymentResults.id, unknownOutcome), eq(deploymentResults.status, 'pending')));
}
