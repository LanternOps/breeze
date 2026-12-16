import { expect, it, vi } from 'vitest';
import { db } from '../db';
import { backupSeedSeries, backupSnapshotAttestations, backupSnapshots } from '../db/schema';
import { defaultVerifyDeps, MAX_VERIFY_ATTEMPTS } from './backupAttestationVerify';

vi.mock('../db', () => ({
  db: { select: vi.fn(), update: vi.fn() },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContextIsolated: (fn: () => unknown) => fn(),
}));

it.each([1, 7])('finish clears the pending seed on exhaustion (charge %i)', async charge => {
  const snapshot = { coverageKind: 'seed_checkpoint', seedSeriesId: 'series', integrityStatus: 'pending', seedDroppedAt: null as Date | null };
  const attestation = { status: 'pending', attemptCount: MAX_VERIFY_ATTEMPTS - charge };
  const series = { pendingSnapshotDbId: 'snap', pendingSince: new Date(), epoch: 1, consecutiveFailures: 0 };
  const tables = new Map<unknown, object>([
    [backupSnapshots, snapshot], [backupSnapshotAttestations, attestation], [backupSeedSeries, series],
  ]);
  // Both the verifier and settlement read the same locked rows. The fresh
  // pending pointer can only be dropped if settlement sees the final count.
  vi.mocked(db.select).mockImplementation(() => ({
    from: (table: unknown) => ({
      where: () => ({ for: () => [tables.get(table)], limit: () => [tables.get(table)] }),
      innerJoin: () => ({ leftJoin: () => ({ where: () => ({
        for: () => [{ snapshot, job: {}, attestation }],
      }) }) }),
    }),
  }) as never);
  vi.mocked(db.update).mockImplementation((table: unknown) => ({
    set: (values: object) => ({ where: () => {
      Object.assign(tables.get(table)!, values);
      return { returning: () => [{ id: 'series' }] };
    } }),
  }) as never);

  expect(await defaultVerifyDeps.finish({
    attestationId: 'att', snapshotDbId: 'snap', status: 'pending', verifyError: 'unavailable', charge,
  })).toBe('pending');
  expect(attestation).toEqual({
    status: 'pending', attemptCount: MAX_VERIFY_ATTEMPTS, nextAttemptAt: null, verifyError: 'unavailable',
  });
  expect(snapshot).toMatchObject({ integrityStatus: 'pending', seedDroppedAt: expect.any(Date) });
  expect(series).toEqual({
    pendingSnapshotDbId: null, pendingSince: null, epoch: 1, updatedAt: expect.any(Date),
    consecutiveFailures: 1, nextEligibleAt: new Date(snapshot.seedDroppedAt!.getTime() + 15 * 60_000),
  });
});
