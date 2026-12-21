import {expect, it, vi} from 'vitest';
import {sql} from 'drizzle-orm';
import {publishSeedSnapshot, type SeedJob, type SeedPublish} from './backupSeedPromotion';

const {finish, insert} = vi.hoisted(() => ({finish: vi.fn(), insert: vi.fn()}));
const base = {id: 'base', count: 2, size: 90, floor: null as number | null};
vi.mock('../db', () => {
  return {
    withDbTransaction: (callback: () => unknown) => callback(),
    runAfterDbContextCommit: vi.fn(),
    db: {
      select: () => ({from: () => ({where: () => Object.assign([{id: 'published'}], {
        limit: () => [{version: '0.130.0'}], for: () => [base],
      })})}),
      execute: () => [{id: 'published'}],
      update: () => ({set: finish}),
      insert: () => ({values: insert}),
    },
  };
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
