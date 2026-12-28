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
// `Skipped:` (scheduledBackupSkipReason in apps/api/src/services/backupJobCreation.ts,
// #13538). The backup never started and nothing failed: the web presents it as
// a neutral "Skipped", and the device status route does not count it as the
// last finished run (#13805). The message is the only marker the row carries.
const SKIPPED_PREFIX = /^Skipped:/;

export function isSkippedBackupMessage(status: string, message: string | null | undefined): boolean {
  return status === 'cancelled' && !!message && SKIPPED_PREFIX.test(stripInternalTagPrefix(message).trimStart());
}
