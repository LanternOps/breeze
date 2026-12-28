import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import { backupJobs, backupSnapshots, backupSeedSeries } from '../db/schema';
import { closeSeriesForOrdinaryBackup, settlePendingSeedSnapshot } from './backupSeedPromotion';

const leaseGuard = vi.hoisted(() => vi.fn());
const {read, write} = vi.hoisted(() => ({read: vi.fn(), write: vi.fn()}));
vi.mock('./backupAttestationVerify', () => ({MAX_VERIFY_ATTEMPTS: 20}));
const afterCommit = vi.hoisted(() => vi.fn());
const hydrate = vi.hoisted(() => vi.fn());
vi.mock('../jobs/backupSnapshotFileIndexWorker', () => ({enqueueSnapshotFileIndexHydration: hydrate}));
const run = vi.hoisted(() => vi.fn());
vi.mock('../jobs/backupSeedMonitor', () => ({processSeedMonitor: run}));
vi.mock('../db', () => ({
  runAfterDbContextCommit: afterCommit,
  withSystemDbAccessContextIsolated: (fn: () => unknown) => fn(),
  db: {
    select: () => ({from: () => ({
      where: () => ({limit: read, for: read}),
      innerJoin: () => ({
        leftJoin: () => ({where: () => ({for: read})}),
        where: () => ({limit: () => ({for: read})}),
      }),
    })}),
    update: (table: unknown) => ({set: (fields: unknown) => ({where: (predicate: unknown) => {
      if (table === backupJobs) leaseGuard(predicate);
      write(table, fields);
      return {returning: () => [{id: 'series'}]};
    }})}),
  },
}));
it.each(['timeout', 'attempts', 'missing'])('releases only the pending slot for undecided ordinary verification (%s)', async reason => {
  read.mockResolvedValueOnce([{pendingSnapshotDbId: 'snap', pendingSince: reason === 'attempts' ? new Date() : new Date(0),
    consecutiveFailures: 0, nextOrdinal: 1, epoch: 0}])
    .mockResolvedValueOnce([{snapshot: {coverageKind: null},
      job: {id: 'job', seedSliceKind: 'reconcile', seedResult: {ordinaryComplete: true}},
      attestation: reason === 'missing' ? null : {status: 'pending', attemptCount: reason === 'attempts' ? 20 : 0}}]);
  write.mockClear();
  await settlePendingSeedSnapshot('series');
  expect(write).toHaveBeenCalledWith(backupSeedSeries, expect.objectContaining({
    pendingSnapshotDbId: null, pendingSince: null, nextEligibleAt: expect.any(Date),
  }));
  expect(+write.mock.calls[0]![1].nextEligibleAt).toBeGreaterThan(Date.now() + 23 * 3600_000);
  expect(write).not.toHaveBeenCalledWith(backupSnapshots, expect.anything());
  expect(write).not.toHaveBeenCalledWith(backupJobs, expect.anything());
});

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

it.each(['missing job', 'missing snapshot'])('expires an unjoinable pointer after six hours (%s)', async reason => {
  read.mockResolvedValueOnce([{pendingSnapshotDbId: 'snap', pendingSince: new Date(0),
    baseSnapshotDbId: 'base', consecutiveFailures: 1, nextOrdinal: 2, epoch: 1}])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce(reason === 'missing job' ? [{id: 'snap'}] : []);
  write.mockClear();
  await settlePendingSeedSnapshot('series', 'snap');
  read.mockReset();
  expect(write).toHaveBeenCalledWith(backupSeedSeries, expect.objectContaining({
    pendingSnapshotDbId: null, pendingSince: null, consecutiveFailures: 2,
  }));
  expect(write.mock.calls[0]![1]).not.toHaveProperty('baseSnapshotDbId');
  expect(write.mock.calls[0]![1]).not.toHaveProperty('epoch');
  if (reason === 'missing job') expect(write).toHaveBeenCalledWith(backupSnapshots, {seedDroppedAt: expect.any(Date)});
  else expect(write).not.toHaveBeenCalledWith(backupSnapshots, expect.anything());
  expect(write).not.toHaveBeenCalledWith(backupJobs, expect.anything());
});

it('keeps an unjoinable pending pointer before expiry', async () => {
  read.mockResolvedValueOnce([{pendingSnapshotDbId: 'snap', pendingSince: new Date()}]).mockResolvedValueOnce([]);
  write.mockClear();
  await settlePendingSeedSnapshot('series', 'snap');
  expect(write).not.toHaveBeenCalled();
});

it('counts a dropped checkpoint as a failure even if the publisher deferred', async () => {
  read.mockResolvedValueOnce([{pendingSnapshotDbId: 'snap', pendingSince: new Date(0),
    consecutiveFailures: 1, nextOrdinal: 1, epoch: 0}])
    .mockResolvedValueOnce([{snapshot: {coverageKind: 'seed_checkpoint'},
      job: {id: 'job', seedResult: {seedStopReason: 'deferred_for_update'}}, attestation: null}]);
  write.mockClear();
  await settlePendingSeedSnapshot('series', 'snap');
  expect(write).toHaveBeenCalledWith(backupSeedSeries, expect.objectContaining({
    consecutiveFailures: 2, pendingSnapshotDbId: null,
  }));
});

it.each(['seed_checkpoint', 'selection_complete'])('schedules the next step for %s only after commit', async kind => {
  afterCommit.mockClear();
  run.mockClear();
  hydrate.mockClear();
  const id = '00000000-0000-4000-8000-000000000001';
  const seedResult = {
    seedSeriesId: id, seedOrdinal: 1, seedBaseEpoch: 0, seedCoverageKind: kind,
    seedCaptureStartedAt: '2026-12-14T00:00:00Z', seedCaptureEndedAt: '2026-12-14T00:01:00Z',
    seedFilesCovered: 1, seedBytesCovered: 10, seedFilesInventoried: 2, seedBytesInventoried: 20,
    seedFilesCarried: 0, seedFilesReplaced: 0, seedFilesDroppedByFilter: 0, seedFilesDroppedDeleted: 0,
    seedInventoryComplete: false, seedStopReason: 'slice_time', seedUnknownSubtrees: 0,
    seedOutstandingFiles: 0, seedLiveRoots: 0,
  };
  read.mockResolvedValueOnce([{pendingSnapshotDbId: 'snap', pendingSince: new Date(),
    storageIdentity: 'storage', nextOrdinal: 1, epoch: 0}]).mockResolvedValueOnce([{
    snapshot: {coverageKind: kind, fileCount: 2_000_000, fileIndexStatus: 'none', integrityStatus: 'attested', snapshotId: 'provider'},
    job: {id: 'job', deviceId: 'device', seedOrdinal: 1, seedSliceKind: 'seed', seedResult},
    attestation: {status: 'verified', verificationMode: 'server_fetched', jobId: 'job', deviceId: 'device',
      storageIdentity: 'storage', parentProviderSnapshotId: null, providerSnapshotId: 'provider'},
  }]);
  leaseGuard.mockClear();
  await settlePendingSeedSnapshot(id, 'snap');
  expect(write).toHaveBeenCalledWith(backupJobs, {publishLeaseExpiresAt: null});
  const predicate = new PgDialect().sqlToQuery(leaseGuard.mock.calls[0]![0]);
  expect(predicate.sql).toMatch(/"id" in \(\s*select .*"id" from "backup_jobs"[\s\S]*for update skip locked\s*\)/i);
  expect(predicate.sql).toMatch(/"seed_base_epoch" < \$\d+/);
  expect(predicate.sql).toContain('"status" not in');
  expect(predicate.params).toEqual(expect.arrayContaining([id, 1, 'pending', 'running']));
  expect(write).toHaveBeenCalledWith(backupSnapshots, {seedPromotedAt: expect.any(Date)});
  expect(run).not.toHaveBeenCalled();
  expect(hydrate).not.toHaveBeenCalled();
  expect(afterCommit).toHaveBeenCalledOnce();
  await afterCommit.mock.calls[0]![1]();
  if (kind === 'selection_complete') {
    expect(hydrate).toHaveBeenCalledExactlyOnceWith('snap', 'result_brokered_read');
    expect(run).not.toHaveBeenCalled();
  } else {
    expect(run).toHaveBeenCalledExactlyOnceWith(id);
    expect(hydrate).not.toHaveBeenCalled();
  }
});

it.each([
  ['verified', 'base', true], ['verified', null, true], ['mismatch', 'base', false],
  ['verified', 'other', false],
] as const)('settles a complete automatic retry after %s with parent %s', async (status, parent, promote) => {
  read.mockResolvedValueOnce([{pendingSnapshotDbId: 'snap', pendingSince: new Date(), baseSnapshotDbId: 'prior',
    storageIdentity: 'storage', nextOrdinal: 1, epoch: 0, consecutiveFailures: 0}]).mockResolvedValueOnce([{
    snapshot: {coverageKind: null, integrityStatus: 'attested', snapshotId: 'provider', parentSnapshotId: parent ? 'prior' : null},
    job: {id: 'job', status: 'completed', deviceId: 'device', baseSnapshotId: 'base', seedOrdinal: 1, seedBaseEpoch: 0, seedSliceKind: 'reconcile',
      seedResult: {ordinaryComplete: true}},
    attestation: {status, verificationMode: 'server_fetched', jobId: 'job', deviceId: 'device',
      storageIdentity: 'storage', parentProviderSnapshotId: parent, providerSnapshotId: 'provider'},
  }]);
  write.mockClear();
  await settlePendingSeedSnapshot('series', 'snap');
  expect(write).toHaveBeenCalledWith(backupSeedSeries, expect.objectContaining({pendingSnapshotDbId: null,
    ...(promote ? {phase: 'protected', closeReason: 'selection_complete', baseSnapshotDbId: 'snap', epoch: 1}
      : {consecutiveFailures: 1})}));
  if (!promote) {
    expect(write.mock.calls[0]![1]).not.toHaveProperty('closedAt');
    expect(write).toHaveBeenCalledWith(backupJobs, expect.objectContaining({status: 'failed', errorLog: expect.stringMatching(/complete backup/i)}));
  }
});

it('keeps a refused deferral visible to backup alerts', async () => {
  const {intentionalSeedStop} = await import('./backupSeedOutcome');
  const {sql} = new PgDialect().sqlToQuery(intentionalSeedStop());
  expect(sql).toContain("seed_result->>'autoRefusal' IS NULL");
});

it.each([0, 1])('closes on a late verified ordinary retry after its pending slot expired (epoch %i)', async epoch => {
  read.mockResolvedValueOnce([{pendingSnapshotDbId: null, pendingSince: null, baseSnapshotDbId: epoch ? 'checkpoint' : 'prior',
    storageIdentity: 'storage', nextOrdinal: epoch + 1, epoch}]).mockResolvedValueOnce([{
    originalParent: 'prior',
    snapshot: {coverageKind: null, integrityStatus: 'attested', snapshotId: 'provider', parentSnapshotId: 'prior', seedOrdinal: 1},
    job: {id: 'job', status: 'completed', deviceId: 'device', baseSnapshotId: 'base', seedOrdinal: 1, seedBaseEpoch: 0, seedSliceKind: 'reconcile',
      seedResult: {ordinaryComplete: true}},
    attestation: {status: 'verified', verificationMode: 'server_fetched', jobId: 'job', deviceId: 'device',
      storageIdentity: 'storage', parentProviderSnapshotId: 'base', providerSnapshotId: 'provider'},
  }]);
  write.mockClear();
  await settlePendingSeedSnapshot('series', 'snap');
  expect(write).toHaveBeenCalledWith(backupSeedSeries, expect.objectContaining({closeReason: 'selection_complete'}));
});

it('keeps an ordinary snapshot when its pending job no longer joins at expiry', async () => {
  read.mockResolvedValueOnce([{pendingSnapshotDbId: 'snap', pendingSince: new Date(0), epoch: 0, nextOrdinal: 1}])
    .mockResolvedValueOnce([]).mockResolvedValueOnce([{id: 'snap', coverageKind: null}]);
  write.mockClear();
  await settlePendingSeedSnapshot('series', 'snap');
  expect(write).toHaveBeenCalledWith(backupSeedSeries, expect.objectContaining({pendingSnapshotDbId: null}));
  expect(write).not.toHaveBeenCalledWith(backupSnapshots, expect.anything());
});

it('leaves a series open if the bucket changed while the manifest was being verified', async () => {
  read.mockResolvedValueOnce([{provider: 's3', config: {bucket: 'next'}}]);
  write.mockClear();
  await closeSeriesForOrdinaryBackup('snap', 'device', 's3::::previous');
  expect(write).not.toHaveBeenCalled();
  read.mockResolvedValueOnce([{provider: 's3', config: {bucket: 'next'}}]);
  await closeSeriesForOrdinaryBackup('new', 'device', 's3::::next');
  expect(write).toHaveBeenCalledWith(backupSeedSeries, expect.objectContaining({
    baseSnapshotDbId: 'new', storageIdentity: 's3::::next', closeReason: 'selection_complete',
  }));
});

it.each([['partial', 'verified'], ['partial', 'undecided'], ['completed', 'undecided']])(
  'counts an ordinary %s retry against the series only when it is incomplete (%s)', async (status, verdict) => {
    read.mockReset();
    write.mockClear();
    read.mockResolvedValueOnce([{pendingSnapshotDbId: 'snap', pendingSince: verdict === 'verified' ? new Date() : new Date(0),
      consecutiveFailures: 0, reconcileAttempts: 1, nextOrdinal: 1, epoch: 0, storageIdentity: 'storage', baseSnapshotDbId: 'base'}])
      .mockResolvedValueOnce([{
        snapshot: {coverageKind: null, parentSnapshotId: 'base', integrityStatus: 'attested', snapshotId: 'provider'},
        job: {id: 'job', status, deviceId: 'device', baseSnapshotId: 'provider-base', seedSliceKind: 'reconcile', seedResult: {ordinaryComplete: true}},
        attestation: {status: verdict === 'verified' ? 'verified' : 'pending', attemptCount: 0, verificationMode: 'server_fetched',
          jobId: 'job', deviceId: 'device', storageIdentity: 'storage', parentProviderSnapshotId: 'provider-base', providerSnapshotId: 'provider'},
      }]);
    await settlePendingSeedSnapshot('series');
    expect(write).toHaveBeenCalledExactlyOnceWith(backupSeedSeries, expect.objectContaining({pendingSnapshotDbId: null, nextEligibleAt: expect.any(Date)}));
    const fields = write.mock.calls[0]![1];
    expect(fields.reconcileAttempts).toBe(status === 'partial' ? 2 : undefined);
    expect(fields).not.toHaveProperty('closedAt');
  });
