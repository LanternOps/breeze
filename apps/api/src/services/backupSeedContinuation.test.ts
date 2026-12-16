import { expect, it } from 'vitest';
import { retryFields, seedHold } from './backupSeedContinuation';

const completed = new Date('2026-12-13T00:00:00Z');
it.each([15, 30, 60, 120, 240, 360, 360])('backs off to %i minutes', minutes => {
  const failures = minutes === 360 ? 8 : Math.log2(minutes / 15);
  expect(retryFields(failures, completed)).toEqual({
    consecutiveFailures: failures + 1,
    nextEligibleAt: new Date(+completed + minutes * 60000),
  });
});
it.each(['deferred_for_update', 'deferred_for_reboot'])('does not count %s', seedStopReason => {
  expect(retryFields(3, completed, {seedStopReason})).toEqual({
    consecutiveFailures: 3, nextEligibleAt: new Date(+completed + 900000),
  });
});
it('clears automatic holds only when both gates and the window recover', () => {
  const open = {hold: null, holdReason: null};
  const disabled = seedHold(open, false, true, true);
  expect(disabled).toEqual({hold: 'paused', holdReason: 'seeding_disabled'});
  const downgraded = seedHold(disabled, true, false, true);
  expect(downgraded.hold).toBe('helper_downgraded');
  const waiting = seedHold(downgraded, true, true, false);
  expect(waiting.hold).toBe('waiting_for_window');
  expect(seedHold(waiting, true, true, true)).toEqual(open);
  for (const hold of ['stalled', 'paused', 'unsupported_destination']) {
    const current = {hold, holdReason: 'manual'};
    expect(seedHold(current, false, false, false)).toEqual(current);
  }
});

it('defers two validated empties and backs off from the third until progress', () => {
  const empty = {emptySlice: true, seedStopReason: 'calls'};
  for (const previous of [0, 1, 2]) {
    expect(retryFields(2, completed, empty, previous)).toEqual({
      consecutiveFailures: previous < 2 ? 2 : 3,
      nextEligibleAt: new Date(+completed + (previous < 2 ? 15 : 60) * 60000),
    });
  }
  expect(retryFields(2, completed, {seedStopReason: 'calls'}).consecutiveFailures).toBe(3);
});

it('never charges a validated stop request even after repeated empty slices', () => {
  expect(retryFields(2, completed, {emptySlice: true, seedStopReason: 'stop_requested'}, 2))
    .toEqual({consecutiveFailures: 2, nextEligibleAt: new Date(+completed + 900000)});
});
