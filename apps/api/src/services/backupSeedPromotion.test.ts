import { expect, it } from 'vitest';
import { retryFields } from './backupSeedContinuation';
import { checkSeedResult, countBaseEntries, matchesSeedParent, pendingDecision, promotionFields, seedPublishSchema } from './backupSeedPromotion';

const stamp = { seedSeriesId: '00000000-0000-4000-8000-000000000001', seedOrdinal: 2, seedBaseEpoch: 1, seedSliceKind: 'seed' };
const published = seedPublishSchema.parse({
  ...stamp, seedCoverageKind: 'seed_checkpoint', seedCaptureStartedAt: '2026-12-14T00:00:00Z',
  seedCaptureEndedAt: '2026-12-14T00:01:00Z', seedFilesCovered: 5, seedBytesCovered: 10,
  seedFilesInventoried: 9, seedBytesInventoried: 20, seedInventoryComplete: false,
  seedFilesCarried: 2, seedFilesReplaced: 1, seedFilesDroppedByFilter: 1, seedFilesDroppedDeleted: 0,
  seedStopReason: 'slice_time', seedUnknownSubtrees: 0, seedOutstandingFiles: 0, seedLiveRoots: 0,
});

it('keeps optional file coverage through publish without changing entry counts', () => {
  const result = seedPublishSchema.parse({ ...published, seedFilesCoveredOnly: 0 });
  expect(result).toMatchObject({ seedFilesCoveredOnly: 0, seedFilesCovered: 5 });
  expect(countBaseEntries(result)).toBe(4);
});

it('checks all four base outcomes in manifest entries, never bytes or unique paths', () => {
  expect(countBaseEntries(published)).toBe(4);
  expect(countBaseEntries({...published, seedFilesDroppedDeleted: 2})).toBe(6);
});

it('accepts only the dispatch echoes, with an explicit decline as the ordinary fallback', () => {
  expect(checkSeedResult(stamp, published)).toBeNull();
  expect(checkSeedResult(stamp, {seedDeclinedReason: 'unsupported_destination'})).toBeNull();
  expect(checkSeedResult(stamp, {...published, seedSeriesId: null})).toBe('seed_result_mismatch');
  expect(checkSeedResult(stamp, {...published, seedBaseEpoch: 0})).toBe('seed_result_mismatch');
  expect(checkSeedResult(stamp, {...published, seedFilesCarried: undefined})).toBe('seed_result_missing');
  expect(checkSeedResult({...stamp, seedSliceKind: 'reconcile'}, published)).toBe('seed_result_missing');
});

it('waits for verification until six hours and drops parked attempts or mismatches', () => {
  const since = new Date(0);
  const deadline = 6 * 3600_000;
  expect(pendingDecision(undefined, since, deadline - 1, 20)).toBe('wait');
  expect(pendingDecision(undefined, since, deadline, 20)).toBe('drop');
  expect(pendingDecision({status: 'pending', attemptCount: 20}, since, 1, 20)).toBe('drop');
  expect(pendingDecision({status: 'mismatch', attemptCount: 1}, since, 1, 20)).toBe('drop');
  expect(pendingDecision({status: 'verified', attemptCount: 1}, since, deadline, 20)).toBe('promote');
});

it('advances from the stamped ordinal, resets shrinking remainders and closes only on completion', () => {
  const seed = {...published, seedBytesRemaining: 10};
  const series = {reconcileAttempts: 1, reconcileRemainingBytes: 10};
  const now = new Date();
  expect(promotionFields(series, 'reconcile', 2, seed, now)).toMatchObject({
    phase: 'reconciling', nextOrdinal: 3, reconcileRemainingBytes: 10, reconcileAttempts: 2,
    filesCovered: 5, lastAdvanceAt: now, nextEligibleAt: now, consecutiveFailures: 0,
  });
  expect(promotionFields(series, 'reconcile', 2, {...seed, seedBytesRemaining: 1}, now).reconcileAttempts).toBe(0);
  expect(promotionFields(series, 'reconcile', 2, {...seed, seedCoverageKind: 'selection_complete'}, now))
    .toMatchObject({phase: 'protected', closedAt: now, protectedAt: now, closeReason: 'selection_complete'});
});

it('rejects a full fallback attestation after a checkpoint but allows it for a later first slice', () => {
  expect(matchesSeedParent(2, 'checkpoint', null)).toBe(false);
  expect(matchesSeedParent(2, 'checkpoint', 'other')).toBe(false);
  expect(matchesSeedParent(2, 'checkpoint', 'checkpoint')).toBe(true);
  expect(matchesSeedParent(1, 'completed', null)).toBe(true);
});

it('defers the next slice only if reboot did not publish a checkpoint', () => {
  const now = new Date(0);
  const deferred = {seedStopReason: 'deferred_for_reboot'} as const;
  expect(retryFields(0, now, deferred).nextEligibleAt).toEqual(new Date(900000));
  expect(promotionFields({reconcileAttempts: 0, reconcileRemainingBytes: null}, 'seed', 2,
    {...published, ...deferred}, now)).toMatchObject({nextEligibleAt: now, consecutiveFailures: 0});
});

it('preserves the previous failure count only if update did not publish a checkpoint', () => {
  const now = new Date(0);
  const deferred = {seedStopReason: 'deferred_for_update'} as const;
  const before = {reconcileAttempts: 0, reconcileRemainingBytes: null, consecutiveFailures: 2};
  expect(retryFields(before.consecutiveFailures, now, deferred))
    .toEqual({consecutiveFailures: 2, nextEligibleAt: new Date(900000)});
  expect(promotionFields(before, 'seed', 2, {...published, ...deferred}, now))
    .toMatchObject({consecutiveFailures: 0, nextEligibleAt: now});
});

const later = {seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0, seedSliceKind: 'seed', baseSnapshotId: 'base'};
const fallback = {...later, seedStopReason: 'base_unavailable' as const};

it('requires a later first slice and all echoes for an ordinary full fallback', () => {
  expect(checkSeedResult(later, fallback, true)).toBeNull();
  expect(checkSeedResult(later, fallback, false)).toBe('seed_result_missing');
  expect(checkSeedResult(later, {...fallback, seedSeriesId: undefined}, true)).toBe('seed_result_missing');
  expect(checkSeedResult({...later, seedSliceKind: 'reconcile'}, fallback, true)).toBe('seed_result_missing');
  expect(checkSeedResult({...later, baseSnapshotId: null}, fallback, true)).toBe('seed_result_missing');
  expect(checkSeedResult(stamp, {...stamp, seedStopReason: 'base_unavailable'}, true)).toBe('seed_result_missing');
});

it('accepts an unpublished slice only with matching echoes and a non-error stop', () => {
  const empty = {...stamp, seedStopReason: 'slice_time' as const};
  expect(checkSeedResult(stamp, empty, false)).toBeNull();
  expect(checkSeedResult(stamp, empty, true)).toBe('seed_result_missing');
  expect(checkSeedResult(stamp, stamp, false)).toBe('seed_result_missing');
  expect(checkSeedResult(stamp, {...empty, seedOrdinal: undefined}, false)).toBe('seed_result_missing');
  expect(checkSeedResult(stamp, {...empty, seedBaseEpoch: 0}, false)).toBe('seed_result_mismatch');
  expect(checkSeedResult(stamp, {...empty, seedStopReason: 'disk_full'}, false)).toBe('seed_result_missing');
});

it('accepts an empty later run before a series exists only with a pinned base', () => {
  const empty = {seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0, seedStopReason: 'calls' as const};
  expect(checkSeedResult(later, empty, false)).toBeNull();
  expect(checkSeedResult({...later, baseSnapshotId: null}, empty, false)).toBe('seed_result_missing');
});

it.each(['deferred_for_update', 'deferred_for_reboot'] as const)('refuses a published slice that claims %s', seedStopReason => {
  expect(checkSeedResult(stamp, {...published, seedStopReason}, true)).toBe('seed_result_mismatch');
});

it('keeps the verified byte total when an older helper reports only this slice', () => {
  const series = {reconcileAttempts: 0, reconcileRemainingBytes: null, bytesCovered: 90};
  expect(promotionFields(series, 'seed', 2, published, new Date()).bytesCovered).toBe(90);
  expect(promotionFields(series, 'seed', 2, {...published, seedBytesCovered: 105}, new Date()).bytesCovered).toBe(105);
});

it('promotes a smaller cumulative selection after files are removed', () => {
  const series = {reconcileAttempts: 0, reconcileRemainingBytes: null, bytesCovered: 90};
  const result = seedPublishSchema.parse({...published, seedBytesCoveredCumulative: true});
  expect(promotionFields(series, 'seed', 2, result, new Date()).bytesCovered).toBe(10);
});

it('requires the exact parent when verifying the first automatic checkpoint', () => {
  expect(matchesSeedParent(1, 'complete', null, 'reconcile')).toBe(false);
  expect(matchesSeedParent(1, 'complete', 'complete', 'reconcile')).toBe(true);
});
