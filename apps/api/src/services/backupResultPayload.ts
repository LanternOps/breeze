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

/** The text for backup details that arrived in a shape the server cannot read. */
export function unreadableBackupResultError(error: Parameters<typeof describeZodIssues>[0]): string {
  return `${NO_RESTORE_POINT_ERROR} (Malformed backup result payload: ${describeZodIssues(error)})`;
}

export type BackupResultPayload =
  | { ok: true; data: ParsedBackupCommandResult }
  | { ok: false; error: string };

/**
 * Reads what the device sent with a backup result. `ok: false` only for a
 * completed result without readable details or a snapshot, which must end the
 * job failed with `error`. A failed result is always `ok`: its own error says
 * what happened, whatever else came with it.
 */
export function readBackupResultPayload(resultStatus: string, payload: unknown): BackupResultPayload {
  const parsed = backupCommandResultSchema.safeParse(payload ?? {});
  if (resultStatus !== 'completed') return { ok: true, data: parsed.success ? parsed.data : {} };
  if (!parsed.success) return { ok: false, error: unreadableBackupResultError(parsed.error) };
  if (completedWithoutRestorePoint(resultStatus, parsed.data.status, parsed.data)) return { ok: false, error: NO_RESTORE_POINT_ERROR };
  return { ok: true, data: parsed.data };
}
