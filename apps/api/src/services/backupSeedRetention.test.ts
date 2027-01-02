import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import { checkpointRetentionReason } from './backupSeedRetention';

const { lockedSeries, select } = vi.hoisted(() => {
  const lockedSeries = vi.fn();
  return { lockedSeries, select: vi.fn((_columns: Record<string, unknown>) =>
    ({ from: () => ({ where: () => ({ for: lockedSeries }) }) })) };
});
vi.mock('../db', async importOriginal => ({
  ...await importOriginal<typeof import('../db')>(),
  db: { select },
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

// A promoted final part is a complete backup: a series that ended retires it
// by its age like any other, never at once, and never asks who owned it.
it('leaves a promoted final part of a closed series to its own release date', async () => {
  const now = new Date();
  lockedSeries.mockReturnValueOnce([{base: 'part', pending: null, closedAt: now, laterSeries: true}]);
  select.mockClear();
  const row = {
    id: 'part', orgId: 'org', deviceId: 'device', configId: 'config', jobId: 'job', featureLinkId: null,
    backupMode: null, seedSeriesId: 'series', seedOrdinal: 2, coverageKind: 'selection_complete', fileIndexStatus: 'complete' as const,
    seedPromotedAt: now, seedDroppedAt: null, captureEndedAt: null,
  };
  expect(await checkpointRetentionReason(row, now, vi.fn(), vi.fn())).toBe('notDue');
  expect(new PgDialect().sqlToQuery(select.mock.calls[0]![0].laterSeries as SQL).sql).toBe('false');
});
