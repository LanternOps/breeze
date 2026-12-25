import { describeZodIssues } from '../lib/zodIssues';
import { backupCommandResultSchema, type ParsedBackupCommandResult } from '../routes/backup/resultSchemas';

/** Shown on the job when the device said "completed" and nothing says what it stored. */
export const NO_RESTORE_POINT_ERROR =
  'The device reported success but sent no backup details, so there is no restore point';

/**
 * Whether a result the agent called completed leaves no restore point. A run
 * the device skipped is not one: it reports that there was nothing to back up.
 */
export function completedWithoutRestorePoint(
  resultStatus: string,
  agentStatus: string | undefined,
  result: Pick<ParsedBackupCommandResult, 'snapshotId' | 'snapshot'>,
): boolean {
  return resultStatus === 'completed' && agentStatus !== 'skipped' && !(result.snapshot?.id ?? result.snapshotId);
}

/**
 * The error of a result whose details are in a shape the server cannot read.
 * Only a claimed success is refused for that; a failure keeps the device's own
 * error, and the shape is named only when there is none.
 */
export function unreadableBackupResultError(
  resultStatus: string,
  issue: Parameters<typeof describeZodIssues>[0],
  ownError?: string,
): string {
  const detail = `Malformed backup result payload: ${describeZodIssues(issue)}`;
  return resultStatus === 'completed' ? `${NO_RESTORE_POINT_ERROR} (${detail})` : ownError || detail;
}

export type BackupResultPayload =
  | { ok: true; data: ParsedBackupCommandResult; error?: string }
  | { ok: false; error: string };

/**
 * Reads what the device sent with a backup result. `ok: false` only for a
 * completed result without readable details or a snapshot, which must end the
 * job failed with `error`. A failed result is always `ok`: `ownError` says what
 * happened, whatever else came with it.
 */
export function readBackupResultPayload(resultStatus: string, payload: unknown, ownError?: string): BackupResultPayload {
  const parsed = backupCommandResultSchema.safeParse(payload ?? {});
  if (!parsed.success) {
    const error = unreadableBackupResultError(resultStatus, parsed.error, ownError);
    return resultStatus === 'completed' ? { ok: false, error } : { ok: true, data: {}, error };
  }
  if (completedWithoutRestorePoint(resultStatus, parsed.data.status, parsed.data)) return { ok: false, error: NO_RESTORE_POINT_ERROR };
  return { ok: true, data: parsed.data, error: ownError };
}
