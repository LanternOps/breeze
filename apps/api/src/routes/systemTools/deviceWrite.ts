import { createAuditLog } from '../../services/auditService';
import { findDbSaturationError } from '../../middleware/dbSaturationResponse';
import { wasBeforeCommand } from '../../services/commandPhase';
import { executeCommand, type CommandResult } from '../../services/commandQueue';
import { captureException } from '../../services/sentry';

/**
 * Runs a command that changes something on the device. An exception does not say
 * whether the command was written before it, so it becomes an outcome that is
 * not known (`classifyCommandFailure`), never a plain failure.
 *
 * Except when no database connection was free to write it: then there is no
 * command. Like other answers to a busy database, that is not reported to Sentry
 * (dbSaturationResponse.ts). It is a result and not a 503 of its own, so that a
 * request with many items still says what became of the others.
 */
export async function executeWrite(...args: Parameters<typeof executeCommand>): Promise<CommandResult> {
  try {
    return await executeCommand(...args);
  } catch (err) {
    if (wasBeforeCommand(err) && findDbSaturationError(err)) {
      console.warn(`[systemTools] ${args[1]} for device ${args[0]} was not written: no database connection was free`);
      return { status: 'failed', error: 'The server is busy. Nothing was sent to the device. Try again in a moment.', provenance: 'no_row' };
    }
    console.error(`[systemTools] ${args[1]} for device ${args[0]} ended without an answer:`, err instanceof Error ? err.message : err);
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
