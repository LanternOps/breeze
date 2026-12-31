import { describe, expect, it } from 'vitest';
import { shownSyncError, SYNC_ERROR_TEXT } from './syncErrorText';

const ID = '00000000-0000-4000-8000-0000000000c1';

describe('shownSyncError', () => {
  it.each([
    [`[backup-provider-reauth] connection ${ID} has no vendor root id — re-test the connection`, SYNC_ERROR_TEXT.accountUnknown],
    [`Backup provider connection ${ID} has no usable credentials`, SYNC_ERROR_TEXT.credentialsUnreadable],
    [`Backup provider connection ${ID} credentials are not valid JSON`, SYNC_ERROR_TEXT.credentialsUnreadable],
    ['alerts: alert bus down', SYNC_ERROR_TEXT.alertsNotUpdated],
    ['Failed query: insert into "backup_provider_devices" values ($1)', SYNC_ERROR_TEXT.internal],
    ['Unknown backup provider "x" (registered: cove)', SYNC_ERROR_TEXT.internal],
    ['Cove statistics row has no AccountId (and no I0) — cannot key the device', SYNC_ERROR_TEXT.internal],
  ])('replaces stored internal text: %s', (stored, shown) => {
    expect(shownSyncError(stored)).toBe(shown);
  });

  it.each([
    null,
    'Cove login was rejected: wrong token',
    '1 customer(s) skipped: access denied or unavailable',
    ...Object.values(SYNC_ERROR_TEXT),
  ])('keeps what a person can read: %s', (stored) => {
    expect(shownSyncError(stored)).toBe(stored);
  });
});
