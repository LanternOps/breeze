import { expect, it, vi } from 'vitest';
import { backupJobs, backupSnapshots, backupSeedSeries } from '../db/schema';
import { settlePendingSeedSnapshot } from './backupSeedPromotion';

const {read, write} = vi.hoisted(() => ({read: vi.fn(), write: vi.fn()}));
vi.mock('./backupAttestationVerify', () => ({MAX_VERIFY_ATTEMPTS: 20}));
vi.mock('../db', () => ({
  withSystemDbAccessContextIsolated: (fn: () => unknown) => fn(),
  db: {
    select: () => ({from: () => ({
      where: () => ({limit: read}),
      innerJoin: () => ({leftJoin: () => ({where: () => ({for: read})})}),
    })}),
    update: (table: unknown) => ({set: (fields: unknown) => ({where: () => {
      write(table, fields);
      return {returning: () => [{id: 'series'}]};
    }})}),
  },
}));
it.each(['attempts', 'timeout'])('drops a selection_complete at %s and fails its job', async reason => {
  read.mockResolvedValueOnce([{pendingSnapshotDbId: 'snap', pendingSince: reason === 'timeout' ? new Date(0) : new Date(),
    consecutiveFailures: 1, nextOrdinal: 1, epoch: 0}])
    .mockResolvedValueOnce([{snapshot: {coverageKind: 'selection_complete'}, job: {id: 'job'},
      attestation: reason === 'timeout' ? null : {status: 'pending', attemptCount: 20}}]);
  write.mockClear();
  await settlePendingSeedSnapshot('series');
  expect(write).toHaveBeenCalledWith(backupSnapshots, {seedDroppedAt: expect.any(Date)});
  expect(write).toHaveBeenCalledWith(backupJobs, expect.objectContaining({status: 'failed', errorLog: 'seed_snapshot_dropped'}));
  expect(write).toHaveBeenCalledWith(backupSeedSeries, expect.objectContaining({pendingSnapshotDbId: null, consecutiveFailures: 2}));
});
