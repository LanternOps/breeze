import { z } from 'zod';

// Optional at ingress for legacy jobs and bounded results. Persistence checks
// completeness against the server's dispatch stamp, including a null series id.
const seedCount = z.number().int().nonnegative().optional();
const seedTime = z.string().datetime({ offset: true }).optional();
export const seedResultShape = {
  seedFit: z.literal(true).optional(),
  seedCoverageKind: z.enum(['seed_checkpoint', 'selection_complete']).optional(),
  seedSeriesId: z.string().uuid().nullable().optional(),
  seedOrdinal: z.number().int().positive().optional(),
  seedBaseEpoch: seedCount,
  seedCaptureStartedAt: seedTime,
  seedCaptureEndedAt: seedTime,
  seedCutoffAt: seedTime,
  seedFilesCovered: seedCount,
  seedFilesCoveredOnly: seedCount,
  seedBytesCovered: seedCount,
  // True when coverage includes carried entries after exclusions and deletions.
  seedBytesCoveredCumulative: z.boolean().optional(),
  seedFilesInventoried: seedCount,
  seedBytesInventoried: seedCount,
  seedFilesCarried: seedCount,
  seedFilesReplaced: seedCount,
  seedFilesDroppedByFilter: seedCount,
  seedFilesDroppedDeleted: seedCount,
  seedBytesRemaining: seedCount,
  seedInventoryComplete: z.boolean().optional(),
  seedStopReason: z.enum([
    'slice_time', 'hard_stop', 'session_time', 'calls', 'objects', 'inventory_exhausted',
    'stop_requested', 'deferred_for_update', 'deferred_for_reboot', 'disk_full', 'base_unavailable',
  ]).optional(),
  seedUnknownSubtrees: seedCount,
  seedOutstandingFiles: seedCount,
  seedLiveRoots: seedCount,
  seedDeclinedReason: z.enum(['unsupported_destination', 'ordinary_run']).optional(),
};

// Preserve enough of the snapshot to check it against the flat result.
// Coverage can also include path lists that do not belong in the queue.
export const seedSnapshotShape = {
  coverageKind: seedResultShape.seedCoverageKind,
  coverage: z.object({
    seriesId: seedResultShape.seedSeriesId,
    ordinal: seedResultShape.seedOrdinal,
    tooLargeFiles: seedCount,
    listedFiles: seedCount,
    outstanding: z.array(z.object({ reason: z.string() })).optional().catch(undefined),
  }).transform(({ outstanding, ...coverage }) => outstanding ? {
    ...coverage, listedFiles: outstanding.length,
    tooLargeFiles: outstanding.filter(file => file.reason === 'too_large_for_session').length,
  } : coverage).optional(),
  seedExcludeFingerprint: z.string().max(64).optional(),
};

/**
 * How many files a closing part left out because they take longer than one run
 * allows. The next backup asks for it (`takesOrdinaryTurn`). The agent names only
 * the first ones, and a result that was too long arrives without any. If the
 * reason of a file is not known, every file that was left out counts.
 */
export function tooLargeFiles(result: SeedResult & { snapshot?: { coverage?: { tooLargeFiles?: number; listedFiles?: number } } }) {
  if (result.seedCoverageKind !== 'selection_complete') return {};
  const left = result.seedOutstandingFiles ?? 0;
  const { tooLargeFiles: known, listedFiles = 0 } = result.snapshot?.coverage ?? {};
  const count = known || (listedFiles < left ? left : 0);
  return count ? { seedTooLargeFiles: count } : {};
}

export const seedResultSchema = z.object(seedResultShape);
export type SeedResult = z.infer<typeof seedResultSchema>;

// Strip unrelated job fields before writing the flat seed_result JSON.
export function pickSeedResult(result: unknown): SeedResult {
  return seedResultSchema.parse(result);
}
