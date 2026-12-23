import {expect, it, vi} from 'vitest';
import {sql} from 'drizzle-orm';
import {publishSeedSnapshot, type SeedJob, type SeedPublish} from './backupSeedPromotion';

const {finish, insert, execute} = vi.hoisted(() => ({
  finish: vi.fn(), insert: vi.fn(), execute: vi.fn((): unknown[] => [{id: 'published'}]),
}));
const base = {id: 'base', count: 2, size: 90, floor: null as number | null};
vi.mock('../db', () => {
  return {
    withDbTransaction: (callback: () => unknown) => callback(),
    runAfterDbContextCommit: vi.fn(),
    db: {
      select: () => ({from: () => ({where: () => Object.assign([{id: 'published'}], {
        limit: () => [{version: '0.130.0'}], for: () => [base],
      })})}),
      execute,
      update: () => ({set: finish}),
      insert: () => ({values: insert}),
    },
  };
});

it.each([true, false])('derives checkpoint privacy from the complete starting base (%s)', async privateSeries => {
  const returning = () => ({getSQL: () => sql`SELECT 1`});
  finish.mockReturnValue({where: () => ({returning})});
  insert.mockReturnValue({returning});
  const job = {storageIdentity: 'storage', baseSnapshotId: privateSeries ? 'complete' : null,
    seedSeriesId: 'series', seedOrdinal: 1, seedBaseEpoch: 0} as SeedJob;
  const result = {seedCoverageKind: 'seed_checkpoint', seedFilesCarried: privateSeries ? 2 : 0,
    seedFilesReplaced: 0, seedFilesDroppedDeleted: 0, seedFilesDroppedByFilter: 0, seedBytesCovered: 5} as SeedPublish;
  await publishSeedSnapshot(job, result, {metadata: {privateSeedCheckpoint: !privateSeries, other: 1}} as never,
    {}, undefined, 'constraint');
  const {metadata} = insert.mock.calls.at(-1)![0];
  expect(metadata.other).toBe(1);
  expect(metadata.privateSeedCheckpoint).toBe(privateSeries || undefined);
});

it.each([true, false])('inherits privacy after the working base rotates (%s)', async privateSeries => {
  const returning = () => ({getSQL: () => sql`SELECT 1`});
  finish.mockReturnValue({where: () => ({returning})});
  insert.mockReturnValue({returning});
  execute.mockReturnValueOnce([]).mockReturnValueOnce([{privateSeries}]);
  const job = {storageIdentity: 'storage', baseSnapshotId: 'checkpoint', seedSeriesId: 'series',
    seedOrdinal: 3, seedBaseEpoch: 2} as SeedJob;
  const result = {seedCoverageKind: 'seed_checkpoint', seedFilesCarried: 2, seedFilesReplaced: 0,
    seedFilesDroppedDeleted: 0, seedFilesDroppedByFilter: 0, seedBytesCovered: 5} as SeedPublish;
  await publishSeedSnapshot(job, result, {metadata: {privateSeedCheckpoint: !privateSeries}} as never,
    {}, undefined, 'constraint');
  expect(insert.mock.calls.at(-1)![0].metadata.privateSeedCheckpoint).toBe(privateSeries || undefined);
});

it.each([
  [10, 90, 90, undefined], [105, 105, 90, false],
  [0, 0, 90, true], [10, 10, null, undefined],
] as const)('publishes %i covered bytes with the base floor and releases the lease in the same statement', async (bytes, total, floor, seedBytesCoveredCumulative) => {
  base.floor = floor;
  const returning = () => ({getSQL: () => sql`SELECT 1`});
  finish.mockReturnValue({where: () => ({returning})});
  insert.mockReturnValue({returning});
  const job = {storageIdentity: 'storage', baseSnapshotId: 'prior', seedSeriesId: 'series',
    seedOrdinal: 2, seedBaseEpoch: 1} as SeedJob;
  const result = {seedCoverageKind: 'seed_checkpoint', seedFilesCarried: 2, seedFilesReplaced: 0,
    seedFilesDroppedDeleted: 0, seedFilesDroppedByFilter: 0, seedBytesCovered: bytes, seedBytesCoveredCumulative} as SeedPublish;
  await publishSeedSnapshot(job, result, {size: 5} as never, {totalSize: 5}, undefined, 'constraint');
  expect(finish).toHaveBeenLastCalledWith(expect.objectContaining({
    status: 'checkpointed', publishLeaseExpiresAt: null, totalSize: total,
  }));
  expect(insert).toHaveBeenLastCalledWith(expect.objectContaining({size: total}));
});

it('opens in reconciliation from the dispatched parent and explains the first part', async () => {
  const returning = () => ({getSQL: () => sql`SELECT 1`});
  finish.mockReturnValue({where: () => ({returning})});
  insert.mockReturnValueOnce({onConflictDoNothing: () => ({returning: () => [{id: 'new'}]})}).mockReturnValue({returning});
  const dispatch = {autoSlice: true, orgId: 'org', baseSnapshotDbId: base.id,
    layoutFingerprint: 'a'.repeat(64), filterFingerprint: 'b'.repeat(64)};
  const job = {orgId: 'org', storageIdentity: 'storage', baseSnapshotId: 'prior', seedSeriesId: null,
    seedOrdinal: 1, seedBaseEpoch: 0, seedSliceKind: 'reconcile', seedResult: {dispatch}} as SeedJob;
  const result = {seedCoverageKind: 'seed_checkpoint', seedFilesCarried: 2, seedFilesReplaced: 0,
    seedFilesDroppedDeleted: 0, seedFilesDroppedByFilter: 0, seedBytesCovered: 100} as SeedPublish;
  await publishSeedSnapshot(job, result, {size: 5} as never, {}, undefined, 'constraint');
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({phase: 'reconciling', baseSnapshotDbId: base.id,
    layoutFingerprint: dispatch.layoutFingerprint, filterFingerprint: dispatch.filterFingerprint}));
  expect(finish).toHaveBeenLastCalledWith(expect.objectContaining({status: 'checkpointed',
    seedResult: expect.objectContaining({warning: expect.stringMatching(/large.*parts.*previous.*restore/i)})}));
});

it('reports a distinct cause when the checkpoint counts disagree with its base', async () => {
  const job = {id: 'job', storageIdentity: 'storage', baseSnapshotId: 'prior', seedSeriesId: null,
    seedOrdinal: 1, seedBaseEpoch: 0, seedSliceKind: 'reconcile', seedResult: {dispatch: {autoSlice: true}}} as SeedJob;
  const result = {seedCoverageKind: 'seed_checkpoint', seedFilesCarried: 1, seedFilesReplaced: 0,
    seedFilesDroppedDeleted: 0, seedFilesDroppedByFilter: 0} as SeedPublish;
  finish.mockReturnValue({where: () => []});
  insert.mockClear();
  expect(await publishSeedSnapshot(job, result, {} as never, {}, undefined, 'constraint')).toBeNull();
  expect(insert).not.toHaveBeenCalled();
  expect(finish).toHaveBeenLastCalledWith(expect.objectContaining({
    status: 'failed', errorLog: expect.stringMatching(/file counts.*retry/i),
    seedResult: expect.objectContaining({autoRefusal: 'entry_mismatch'}),
  }));
});
