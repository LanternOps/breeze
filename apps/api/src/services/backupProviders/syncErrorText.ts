/**
 * What `backup_provider_connections.last_sync_error` may say to a person. The
 * integrations page and the connection health panel show the column as it is, so
 * a failure of Breeze's own (a missing root id, a failed query) is stored as a
 * sentence and its own text goes to the log. A vendor's answer
 * (`ProviderRequestError`) is written for a person already and stays.
 */
export const SYNC_ERROR_TEXT = {
  accountUnknown:
    'Breeze does not know which account this connection reads. Test the connection, then sync again. If the test fails, enter the credentials again.',
  credentialsUnreadable:
    'Breeze could not read the stored credentials of this connection. Enter the credentials again.',
  alertsNotUpdated:
    'The backup data was synced, but its alerts could not be updated. The next sync tries again.',
  internal:
    'Breeze could not finish the sync because of an internal error. Sync again. If it keeps failing, contact your Breeze administrator.',
} as const;

const STORED_INTERNAL_TEXT: ReadonlyArray<readonly [RegExp, string]> = [
  [/has no vendor root id/, SYNC_ERROR_TEXT.accountUnknown],
  [/has no usable credentials|credentials are not valid JSON/, SYNC_ERROR_TEXT.credentialsUnreadable],
  [/^alerts: /, SYNC_ERROR_TEXT.alertsNotUpdated],
  [/^\[(?:backup-provider-reauth|BackupProviderSync)\]|^Failed query|^Unknown backup provider |^Cove statistics row /, SYNC_ERROR_TEXT.internal],
];

/** A stored sync error as it is shown. Rows and health incidents can hold internal text until their next sync. */
export function shownSyncError(stored: string | null): string | null {
  if (!stored) return stored;
  return STORED_INTERNAL_TEXT.find(([pattern]) => pattern.test(stored))?.[1] ?? stored;
}
