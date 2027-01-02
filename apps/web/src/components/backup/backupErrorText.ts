// Shared with the API, which must recognise a skipped scheduled occurrence the
// same way (#13805): one implementation in @breeze/shared.
export { isSkippedBackupMessage, stripInternalTagPrefix } from '@breeze/shared';

const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g;

/** Replace ISO-8601 timestamps embedded in a skip reason with the app's formatted date-time. */
export function formatSkipReason(message: string, formatTimestamp: (iso: string) => string): string {
  return message.replace(ISO_TIMESTAMP, (iso) => {
    const formatted = formatTimestamp(iso);
    return formatted && formatted !== iso ? formatted : iso;
  });
}

/** Cut error text down for a table cell. Keep the full text in the cell's title. */
export function truncateErrorSummary(message: string): string {
  return message.length > 60 ? `${message.slice(0, 57)}...` : message;
}

/**
 * A run that the agent's own update or restart ended. It is stored as failed,
 * but nothing is wrong and the next run continues it, so every row and banner
 * shows it as neutral "Interrupted", like its badge (#14315).
 */
export function isInterruptedBackup(job: { status?: string | null; failureCause?: string | null } | null | undefined): boolean {
  return job?.status === 'failed' && job.failureCause === 'agent_restarted';
}

/** The status chip of such a run. */
export const INTERRUPTED_STATUS_CLASS = 'text-muted-foreground bg-muted';
