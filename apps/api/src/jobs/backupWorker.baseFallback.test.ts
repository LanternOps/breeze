/**
 * #6351: the "fell back to a full copy" signal.
 *
 * `classifyMissingBaseReason` is a pure mirror of the base-candidate WHERE
 * clause in `stampDispatchPinAndIdentity`; the eligibility change itself (a
 * candidate need only be unexpired NOW, not survive the whole publish lease)
 * is proved against real Postgres in
 * `__tests__/integration/backupRetentionPins.integration.test.ts`.
 */
import { describe, it, expect, vi } from 'vitest';

// A device parked in a holding org is covered in backupWorker.test.ts; here
// every device is an ordinary customer device.
vi.mock('../services/unassignedPool/deliveryEligibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/unassignedPool/deliveryEligibility')>()),
  isParkedDevice: vi.fn(async () => false),
}));

vi.mock('../db', () => ({
  db: {},
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
  SYSTEM_DB_ACCESS_CONTEXT: { scope: 'system', orgId: null, partnerId: null },
}));

import { isBackupFullRunReason } from '@breeze/shared';
import { classifyMissingBaseReason, type BaseCandidateProbe } from './backupWorker';

const now = new Date('2026-09-20T12:00:00Z');
const identity = 'local::/srv/backups';

const LEGACY = { layout: 'legacy_flat', prefix: null } as const;
const PREFIXED = { layout: 'prefixed_flat', prefix: 'msp/acme' } as const;

function probe(overrides: Partial<BaseCandidateProbe> = {}): BaseCandidateProbe {
  return {
    expiresAt: new Date('2026-09-27T11:59:00Z'),
    storageIdentity: identity,
    keyLayout: 'legacy_flat',
    keyPrefix: null,
    backupType: 'file',
    jobStatus: 'completed',
    retired: false,
    ...overrides,
  };
}

describe('classifyMissingBaseReason', () => {
  it.each(['pending', 'running', 'completed', 'failed', 'cancelled', 'partial', 'completed_with_errors'])(
    'preserves ordinary base eligibility for %s', (jobStatus) => {
      expect(classifyMissingBaseReason(probe({ jobStatus }), { storageIdentity: identity, mode: 'file', now, keyRoot: LEGACY }))
        .toBe(['completed', 'completed_with_errors'].includes(jobStatus) ? 'no_prior_snapshot' : 'base_job_not_completed');
    },
  );

  it('rejects checkpoint coverage even with an ordinary completed job', () => {
    expect(classifyMissingBaseReason(probe({ coverageKind: 'seed_checkpoint' }), {
      storageIdentity: identity, mode: 'file', now, keyRoot: LEGACY,
    })).toBe('base_job_not_completed');
  });

  it('reports no_prior_snapshot when the device has never been backed up', () => {
    expect(classifyMissingBaseReason(null, { storageIdentity: identity, mode: 'file', now, keyRoot: LEGACY })).toBe(
      'no_prior_snapshot',
    );
  });

  it('does NOT blame expiry for the #6351 snapshot that merely expires inside the lease window', () => {
    // Expires in 6d23h; the publish lease would run 7 days. Under the old
    // `expiresAt > publishLeaseExpiresAt` rule this snapshot was rejected —
    // it is now eligible, so nothing here classifies it as a blocker.
    expect(
      classifyMissingBaseReason(probe(), { storageIdentity: identity, mode: 'file', now, keyRoot: LEGACY }),
    ).toBe('no_prior_snapshot');
  });

  it('reports base_expired only once the snapshot is genuinely past its expiry', () => {
    expect(
      classifyMissingBaseReason(probe({ expiresAt: new Date('2026-09-20T11:59:00Z') }), {
        storageIdentity: identity,
        mode: 'file',
        now,
        keyRoot: LEGACY,
      }),
    ).toBe('base_expired');
  });

  it('treats a null expiry (no GFS window) as eligible', () => {
    expect(
      classifyMissingBaseReason(probe({ expiresAt: null }), {
        storageIdentity: identity,
        mode: 'file',
        now,
        keyRoot: LEGACY,
      }),
    ).toBe('no_prior_snapshot');
  });

  it('reports storage_identity_changed when the bucket/path was edited', () => {
    expect(
      classifyMissingBaseReason(probe({ storageIdentity: 'local::/srv/old' }), {
        storageIdentity: identity,
        mode: 'file',
        now,
        keyRoot: LEGACY,
      }),
    ).toBe('storage_identity_changed');
  });

  it('reports backup_type_mismatch for a system_image dispatch over file snapshots', () => {
    expect(
      classifyMissingBaseReason(probe({ backupType: 'file' }), {
        storageIdentity: identity,
        mode: 'system_image',
        now,
        keyRoot: LEGACY,
      }),
    ).toBe('backup_type_mismatch');
  });

  it('accepts a legacy null backupType as a file snapshot', () => {
    expect(
      classifyMissingBaseReason(probe({ backupType: null }), {
        storageIdentity: identity,
        mode: 'file',
        now,
        keyRoot: LEGACY,
      }),
    ).toBe('no_prior_snapshot');
  });

  it('reports base_job_not_completed when the owning job never finished', () => {
    expect(
      classifyMissingBaseReason(probe({ jobStatus: 'failed' }), {
        storageIdentity: identity,
        mode: 'file',
        now,
        keyRoot: LEGACY,
      }),
    ).toBe('base_job_not_completed');
  });

  // #5396: a run with a few unreadable files is `completed_with_errors`. It is
  // a restore point and was a valid base while it was still called
  // `completed`; excluding it would silently turn every run after one locked
  // file into a full backup.
  it('accepts a completed_with_errors job as an incremental base', () => {
    expect(
      classifyMissingBaseReason(probe({ jobStatus: 'completed_with_errors' }), {
        storageIdentity: identity,
        mode: 'file',
        now,
        keyRoot: LEGACY,
      }),
    ).not.toBe('base_job_not_completed');
  });

  it('reports base_retired when a retirement tombstone exists', () => {
    expect(
      classifyMissingBaseReason(probe({ retired: true }), {
        storageIdentity: identity,
        mode: 'file',
        now,
        keyRoot: LEGACY,
      }),
    ).toBe('base_retired');
  });

  // #7081 (I4): a dedupe base must share the run's key root, so the first run
  // after a destination prefix changes is a full backup.
  it('reports key_root_changed when the newest snapshot is under another key root', () => {
    expect(
      classifyMissingBaseReason(probe({ keyLayout: 'prefixed_flat', keyPrefix: 'msp/acme' }), {
        storageIdentity: identity, mode: 'file', now, keyRoot: LEGACY,
      }),
    ).toBe('key_root_changed');
    expect(
      classifyMissingBaseReason(probe(), { storageIdentity: identity, mode: 'file', now, keyRoot: PREFIXED }),
    ).toBe('key_root_changed');
    expect(
      classifyMissingBaseReason(probe({ keyLayout: 'prefixed_flat', keyPrefix: 'msp/other' }), {
        storageIdentity: identity, mode: 'file', now, keyRoot: PREFIXED,
      }),
    ).toBe('key_root_changed');
  });

  it('reports base_key_root_unreadable when the newest snapshot records an unreadable root', () => {
    expect(
      classifyMissingBaseReason(probe({ keyLayout: 'prefixed_flat', keyPrefix: null }), {
        storageIdentity: identity, mode: 'file', now, keyRoot: LEGACY,
      }),
    ).toBe('base_key_root_unreadable');
  });

  it('does not blame the key root when the newest snapshot shares it', () => {
    expect(
      classifyMissingBaseReason(probe({ keyLayout: 'prefixed_flat', keyPrefix: 'msp/acme' }), {
        storageIdentity: identity, mode: 'file', now, keyRoot: PREFIXED,
      }),
    ).toBe('no_prior_snapshot');
  });

  it('checks the key root right after the storage identity', () => {
    expect(
      classifyMissingBaseReason(probe({ keyLayout: 'prefixed_flat', keyPrefix: 'msp/acme', backupType: 'system_image' }), {
        storageIdentity: identity, mode: 'file', now, keyRoot: LEGACY,
      }),
    ).toBe('key_root_changed');
  });

  it('prefers the first failing filter in WHERE-clause order', () => {
    // Identity mismatch AND expired: identity is checked first, matching the
    // order the candidate query applies its predicates.
    expect(
      classifyMissingBaseReason(
        probe({ storageIdentity: 'local::/srv/old', expiresAt: new Date('2026-01-01T00:00:00Z') }),
        { storageIdentity: identity, mode: 'file', now, keyRoot: LEGACY },
      ),
    ).toBe('storage_identity_changed');
  });
});

// #11027: this string is persisted on backup_jobs.full_backup_reason and read
// back through isBackupFullRunReason, so an output missing from the shared list
// would render as "Reason not recorded" with nothing going red. One row per
// reachable branch of the classifier, in its order.
describe('BACKUP_FULL_RUN_REASONS covers every classifyMissingBaseReason output', () => {
  const ctx = { storageIdentity: identity, mode: 'file', now, keyRoot: LEGACY } as const;
  const cases: Array<[expected: string, probe: BaseCandidateProbe | null, ctx?: Parameters<typeof classifyMissingBaseReason>[1]]> = [
    ['no_prior_snapshot', null],
    ['storage_identity_changed', probe({ storageIdentity: 'local::/srv/old' })],
    ['base_key_root_unreadable', probe({ keyLayout: 'prefixed_flat', keyPrefix: null })],
    ['key_root_changed', probe({ keyLayout: 'prefixed_flat', keyPrefix: 'msp/acme' })],
    ['backup_type_mismatch', probe({ backupType: 'system_image' })],
    ['base_expired', probe({ expiresAt: new Date('2026-09-20T11:59:00Z') })],
    ['base_job_not_completed', probe({ jobStatus: 'failed' })],
    ['base_retired', probe({ retired: true })],
    ['no_prior_snapshot', probe()],
  ];

  it.each(cases)('%s is a known reason', (expected, candidate) => {
    const reason = classifyMissingBaseReason(candidate, ctx);
    expect(reason).toBe(expected);
    expect(isBackupFullRunReason(reason)).toBe(true);
  });
});

it('excludes pending and dropped selection completions even with a completed job', () => {
  for (const state of [{ seedPromotedAt: null }, { seedDroppedAt: now, seedPromotedAt: now }]) {
    expect(classifyMissingBaseReason(probe({coverageKind: 'selection_complete', ...state}),
      { storageIdentity: identity, mode: 'file', now, keyRoot: LEGACY })).toBe('base_job_not_completed');
  }
});

// The closing backup of a series can be `partial`: it kept or missed files it
// could not read. It still holds everything the series covered.
describe('closing backup of a series', () => {
  const ctx = { storageIdentity: identity, mode: 'file', now, keyRoot: LEGACY } as const;
  const closing = { coverageKind: 'selection_complete', seedPromotedAt: now, jobStatus: 'partial' } as const;

  it.each(['pending', 'running', 'failed', 'cancelled', 'checkpointed', 'completed', 'completed_with_errors', 'partial'])(
    'accepts a promoted one with job status %s only when it left a restore point', (jobStatus) => {
      expect(classifyMissingBaseReason(probe({ ...closing, jobStatus }), ctx))
        .toBe(['completed', 'completed_with_errors', 'partial'].includes(jobStatus) ? 'no_prior_snapshot' : 'base_job_not_completed');
    },
  );

  it.each<[string, Partial<BaseCandidateProbe>, string]>([
    ['ordinary partial', { coverageKind: null }, 'base_job_not_completed'],
    ['ordinary partial with a promotion date', { coverageKind: null, seedPromotedAt: now }, 'base_job_not_completed'],
    ['part', { coverageKind: 'seed_checkpoint' }, 'base_job_not_completed'],
    ['not promoted', { seedPromotedAt: null }, 'base_job_not_completed'],
    ['dropped', { seedDroppedAt: now }, 'base_job_not_completed'],
    ['expired', { expiresAt: new Date('2026-09-20T11:59:00Z') }, 'base_expired'],
    ['retired', { retired: true }, 'base_retired'],
    ['other destination', { storageIdentity: 'local::/srv/old' }, 'storage_identity_changed'],
    ['other root', { keyLayout: 'prefixed_flat', keyPrefix: 'msp/acme' }, 'key_root_changed'],
    ['other type', { backupType: 'system_image' }, 'backup_type_mismatch'],
  ])('keeps every other condition for a partial one (%s)', (_name, change, expected) => {
    expect(classifyMissingBaseReason(probe({ ...closing, ...change }), ctx)).toBe(expected);
  });
});
