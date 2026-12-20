import { classifyBackupFailureDetail, splitReparseSkipNotice, stripInlineIndexDropNote } from '@breeze/shared';
import { redactAiToolOutputText } from './aiToolOutput';

const FAILURE_SUMMARY_MAX_CHARS = 200;

export const HELPER_STOPPED = {
  backup: 'The session with the backup helper ended early. Run the backup again.',
  verification: 'The session with the backup helper ended early. Run the verification again.',
  restore: 'The session with the backup helper ended early. Run the restore again.',
} as const;

export function backupHelperStopped(errorLog: string): boolean {
  return classifyBackupFailureDetail({ status: 'failed', errorLog }).cause === 'helper_stopped';
}

export type BackupFailureFields = {
  failureCategory: ReturnType<typeof classifyBackupFailureDetail>['category'];
  failureCause: ReturnType<typeof classifyBackupFailureDetail>['cause'];
  failureSummary: string | null;
};

/**
 * Why a backup job failed, in the form both the AI tools (#11768) and the
 * device Backup tab (#13805) show it, so the assistant and the page say the
 * same thing: the category, the optional finer cause, and one redacted,
 * truncated line.
 *
 * The line is the log's LAST one, without the reparse-skip note or the
 * inline file-index note: the agent writes scan warnings such as "walk error
 * for ..." first and the reaper appends the terminal reason with "\n", which
 * is also the line the category is read from. Null for a job with no category (nothing failed) or no text.
 * The summary is agent text: the AI tools fence it via RAW_TEXT_FIELDS_BY_TOOL.
 */
export function backupFailureFields(job: { status: string; errorLog?: string | null; agentRestarted?: boolean }): BackupFailureFields {
  const { category, cause } = classifyBackupFailureDetail({
    status: job.status, errorLog: job.errorLog, agentRestarted: job.agentRestarted,
  });
  if (cause === 'helper_stopped') {
    return { failureCategory: category, failureCause: cause, failureSummary: HELPER_STOPPED.backup };
  }
  // The inline file-index note ("|| bounded: snapshot file index omitted ...")
  // rides the reason's own line; it says nothing about why the run failed.
  const lines = (splitReparseSkipNotice(stripInlineIndexDropNote(job.errorLog).warning).diagnostic ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  const failureSummary = category && last
    ? redactAiToolOutputText(last).slice(0, FAILURE_SUMMARY_MAX_CHARS)
    : null;
  return { failureCategory: category, failureCause: cause, failureSummary };
}
