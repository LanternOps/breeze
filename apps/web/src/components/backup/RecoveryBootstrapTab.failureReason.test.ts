import { describe, expect, it } from 'vitest';

import { restoreFailureReason } from './RecoveryBootstrapTab';

describe('restoreFailureReason', () => {
  it('prefers the terminal error the agent now sets (#5479)', () => {
    expect(
      restoreFailureReason({
        error: 'system state not applied: artifact .resolv.conf.bak failed verification, discarding: size mismatch',
        warnings: ['something else'],
      }),
    ).toBe('system state not applied: artifact .resolv.conf.bak failed verification, discarding: size mismatch');
  });

  it('falls back to the first warning for recoveries from an older agent', () => {
    expect(restoreFailureReason({ warnings: ['', '   ', 'artifact x failed verification'] })).toBe(
      'artifact x failed verification',
    );
  });

  it('returns null when there is nothing to show', () => {
    expect(restoreFailureReason(null)).toBeNull();
    expect(restoreFailureReason(undefined)).toBeNull();
    expect(restoreFailureReason({})).toBeNull();
    expect(restoreFailureReason({ error: '   ', warnings: [] })).toBeNull();
    expect(restoreFailureReason({ error: 42, warnings: 'not-an-array' })).toBeNull();
  });

  it('never presents a warning on a completed recovery as its failure reason', () => {
    expect(
      restoreFailureReason({
        status: 'completed',
        warnings: ['restored from an unattested snapshot: files were not checked against a snapshot attestation'],
      }),
    ).toBeNull();
  });

  it('skips informational warnings when looking for a failure reason', () => {
    expect(
      restoreFailureReason({
        status: 'partial',
        code: 'system_state_requires_rebuild',
        warnings: [
          'system_state_requires_rebuild: system state is applied by a bare-metal rebuild; this recovery restored files only',
          'unattested snapshot: files were not checked against a snapshot attestation',
          'vault copy differs from backup; restored from primary storage: snapshots/s1/manifest.json',
          'C:\\Data\\x.bin: access denied',
        ],
      }),
    ).toBe('C:\\Data\\x.bin: access denied');
    expect(
      restoreFailureReason({
        status: 'failed',
        warnings: ['system_state_requires_rebuild: system state is applied by a bare-metal rebuild; this recovery restored files only'],
      }),
    ).toBeNull();
  });

  it('gives the lost file, not the note about its folder, as the reason', () => {
    // Texts of the agent: restore_places.go, note and placeTakenWarning.
    const lost =
      'could not restore /srv/data/Same.bin: /srv/Data/Same.bin is already in its place, and the target folder does not tell upper and lower case apart. Breeze kept what it restored first. To get /srv/data/Same.bin too, restore it on its own to another folder, or restore everything to a folder that does';
    expect(
      restoreFailureReason({
        status: 'partial',
        warnings: [
          '1 folder(s) have the same place in the target folder as another folder of the backup, so each pair is now one folder. It has the files of both, but the owner, permissions and attributes of only one: /srv/data (with /srv/Data)',
          lost,
        ],
      }),
    ).toBe(lost);
  });
});
