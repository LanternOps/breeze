// Reaper- and worker-generated error text is sometimes prefixed with an
// internal routing tag, e.g. `[stale-backup-reaper] snapshot lease expired`.
// That tag is implementation detail, not something a user should have to
// decode, so strip it wherever an error message reaches the UI. Display-only
// — the underlying errorLog data is never mutated.
const INTERNAL_TAG_PREFIX = /^\[[a-z0-9]+(?:-[a-z0-9]+)*\]\s+/;

export function stripInternalTagPrefix(message: string): string {
  return message.replace(INTERNAL_TAG_PREFIX, '');
}

// A scheduled backup skipped because the previous run of the same selection was
// still running is stored as a `cancelled` job whose error log starts with
// `Skipped:` (apps/api/src/services/backupJobCreation.ts). The backup never
// started and nothing failed, so the UI presents it as a neutral "Skipped".
const SKIPPED_PREFIX = /^Skipped:/;

export function isSkippedBackupMessage(status: string, message: string | null | undefined): boolean {
  return status === 'cancelled' && !!message && SKIPPED_PREFIX.test(stripInternalTagPrefix(message).trimStart());
}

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
