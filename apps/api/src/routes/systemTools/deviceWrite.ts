import { createAuditLog } from '../../services/auditService';
import { findDbSaturationError } from '../../middleware/dbSaturationResponse';
import { wasBeforeCommand, wasInPrecheck } from '../../services/commandPhase';
import type { DbAccessContext } from '../../db';
import { executeCommand, executeCommandWithCallerPrecheck, type CommandResult } from '../../services/commandQueue';
import { captureException } from '../../services/sentry';

/**
 * Runs a command that changes something on the device. An exception does not say
 * whether the command was written before it, so it becomes an outcome that is
 * not known (`classifyCommandFailure`), never a plain failure.
 *
 * Except when the checks before the command failed, or no database connection
 * was free to write it: then there is no command. Like other answers to a busy database, the second is not reported to Sentry
 * (dbSaturationResponse.ts). It is a result and not a 503 of its own, so that a
 * request with many items still says what became of the others.
 *
 * A route that holds no request transaction (middleware/selfManagedDbContextRoutes.ts)
 * passes the context of its caller: the checks before the command run in it, and
 * nothing is held while the device works.
 */
export async function executeWrite(
  deviceId: string,
  type: string,
  payload: Parameters<typeof executeCommand>[2],
  options: NonNullable<Parameters<typeof executeCommand>[3]>,
  callerContext?: DbAccessContext,
): Promise<CommandResult> {
  try {
    return callerContext
      ? await executeCommandWithCallerPrecheck(deviceId, type, payload ?? {}, callerContext, options)
      : await executeCommand(deviceId, type, payload, options);
  } catch (err) {
    if (wasBeforeCommand(err) && findDbSaturationError(err)) {
      console.warn(`[deviceWrite] ${type} for device ${deviceId} was not written: no database connection was free`);
      return { status: 'failed', error: 'The server is busy. Nothing was sent to the device. Try again in a moment.', provenance: 'no_row' };
    }
    if (wasInPrecheck(err)) {
      console.error(`[deviceWrite] ${type} for device ${deviceId} was not written, its checks failed:`, err instanceof Error ? err.message : err);
      captureException(err);
      return { status: 'failed', error: 'The server could not check the device. Nothing was sent to it. Try again in a moment.', provenance: 'no_row' };
    }
    console.error(`[deviceWrite] ${type} for device ${deviceId} ended without an answer:`, err instanceof Error ? err.message : err);
    captureException(err);
    return { status: 'failed', error: 'The answer of the device was lost', provenance: 'server_outcome' };
  }
}

/**
 * Records what a command did or did not do. A failure here is reported to us and
 * not thrown: the caller would answer "failed" for something the device has done.
 */
export async function auditWriteOutcome(entry: Parameters<typeof createAuditLog>[0]): Promise<void> {
  try {
    await createAuditLog(entry);
  } catch (err) {
    console.error(`[systemTools] audit log ${entry.action} failed for device ${entry.resourceId}:`, err instanceof Error ? err.message : err);
    captureException(err);
  }
}
