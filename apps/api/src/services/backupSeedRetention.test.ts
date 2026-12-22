import { expect, it, vi } from 'vitest';
import { checkpointRetentionReason } from './backupSeedRetention';

const { lockedSeries } = vi.hoisted(() => ({ lockedSeries: vi.fn() }));
vi.mock('../db', async importOriginal => ({
  ...await importOriginal<typeof import('../db')>(),
  db: { select: () => ({ from: () => ({ where: () => ({ for: lockedSeries }) }) }) },
}));

it.each([
  ['closed', 'seed_checkpoint', null],
  ['open', 'seed_checkpoint', 'notDue'],
  ['pending', 'seed_checkpoint', 'notDue'],
  ['base', 'seed_checkpoint', 'notDue'],
  ['first backup', 'seed_checkpoint', 'notDue'],
  ['closed', 'selection_complete', null],
  ['open', 'selection_complete', 'notDue'],
  ['pending', 'selection_complete', 'notDue'],
  ['base', 'selection_complete', 'notDue'],
  ['first backup', 'selection_complete', 'notDue'],
  ['closed', null, 'notDue'],
] as const)('checks an unpromoted part before ordinary retirement (%s, %s)', async (state, coverageKind, reason) => {
  const now = new Date();
  lockedSeries.mockReturnValueOnce([{
    base: state === 'base' ? 'part' : 'complete', pending: state === 'pending' ? 'part' : null,
    closedAt: state === 'open' ? null : now, laterSeries: state !== 'first backup',
  }]);
  const row = {
    id: 'part', orgId: 'org', deviceId: 'device', configId: 'config', jobId: 'job', featureLinkId: null,
    backupMode: null, seedSeriesId: 'series', seedOrdinal: 1, coverageKind, fileIndexStatus: 'none' as const,
    seedPromotedAt: null, seedDroppedAt: null, captureEndedAt: now,
  };
  expect(await checkpointRetentionReason(row, now, vi.fn(), vi.fn())).toBe(reason);
});
