import { describe, expect, it } from 'vitest';
import { isSkippedBackupMessage, stripInternalTagPrefix } from './backupSkippedOccurrence';

// One predicate for "this cancelled row is a skipped scheduled occurrence"
// (#13538), shared by the web job list and the API's lastFinishedJob (#13805).
describe('isSkippedBackupMessage', () => {
  it('is a cancelled row whose message starts with Skipped:', () => {
    expect(isSkippedBackupMessage('cancelled', 'Skipped: the previous backup of this selection was still queued')).toBe(true);
    expect(isSkippedBackupMessage('cancelled', '[backup-scheduler]   Skipped: still running')).toBe(true);
  });

  it('is not a user cancellation, another status, or no message', () => {
    expect(isSkippedBackupMessage('cancelled', 'Cancelled by user')).toBe(false);
    expect(isSkippedBackupMessage('failed', 'Skipped: x')).toBe(false);
    expect(isSkippedBackupMessage('cancelled', null)).toBe(false);
    expect(isSkippedBackupMessage('cancelled', undefined)).toBe(false);
  });

  it('strips an internal routing tag', () => {
    expect(stripInternalTagPrefix('[stale-backup-reaper] snapshot lease expired')).toBe('snapshot lease expired');
  });
});
