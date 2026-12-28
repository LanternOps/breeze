import { describe, expect, it } from 'vitest';

import { formatSkipReason, isSkippedBackupMessage } from './backupErrorText';

describe('isSkippedBackupMessage', () => {
  it('is true only for a cancelled job whose message starts with Skipped:', () => {
    expect(isSkippedBackupMessage('cancelled', 'Skipped: the previous run is still running')).toBe(true);
    expect(isSkippedBackupMessage('cancelled', '[tag] Skipped: still running')).toBe(true);
    expect(isSkippedBackupMessage('cancelled', 'Cancelled by user')).toBe(false);
    expect(isSkippedBackupMessage('cancelled', null)).toBe(false);
    expect(isSkippedBackupMessage('failed', 'Skipped: x')).toBe(false);
  });
});

describe('formatSkipReason', () => {
  const fmt = (iso: string) => `<${iso}>`;

  it('replaces an embedded ISO timestamp using the supplied formatter', () => {
    expect(
      formatSkipReason('Skipped: the previous run is still running (started 2026-12-08T06:02:50.069Z)', fmt),
    ).toBe('Skipped: the previous run is still running (started <2026-12-08T06:02:50.069Z>)');
  });

  it('handles a timestamp without milliseconds or with an offset', () => {
    expect(formatSkipReason('Skipped: (started 2026-12-08T06:02:50Z)', fmt)).toBe('Skipped: (started <2026-12-08T06:02:50Z>)');
    expect(formatSkipReason('Skipped: (started 2026-12-08T06:02:50+02:00)', fmt)).toBe(
      'Skipped: (started <2026-12-08T06:02:50+02:00>)',
    );
  });

  it('leaves the text unchanged when there is no ISO timestamp', () => {
    expect(formatSkipReason('Skipped: still running', fmt)).toBe('Skipped: still running');
  });
});
