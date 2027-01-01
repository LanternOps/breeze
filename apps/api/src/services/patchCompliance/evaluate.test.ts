import { describe, expect, it, vi } from 'vitest';
import { PATCH_INELIGIBLE_REASONS } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { PATCH_REASON_COUNTS_AS, patchDueAt } from './evaluate';

const day = (n: number) => new Date(Date.UTC(2026, 0, n));
const due = (over: Partial<Parameters<typeof patchDueAt>[0]> = {}) => patchDueAt({
  releaseDate: '2026-01-01', pendingSince: day(5), cameBack: false,
  deferralDays: 7, deadlineDays: 14, personDeferralEnd: undefined, now: day(10), ...over,
});

describe('patchDueAt', () => {
  it('counts the hold and the deadline from the release date', () => {
    expect(due()).toEqual(day(22));
  });

  it('counts from when the device first had the update when it has no usable date', () => {
    expect(due({ releaseDate: null })).toEqual(day(26));
    expect(due({ releaseDate: 'soon' })).toEqual(day(26));
    expect(due({ releaseDate: '9999-12-31' })).toEqual(day(26));
    expect(due({ releaseDate: '2026-01-12' })).toEqual(day(26));
    expect(due({ releaseDate: '2026-01-11' })).toEqual(day(32));
  });

  it('starts again for an update that was installed and came back', () => {
    expect(due({ cameBack: true })).toEqual(day(26));
  });

  it('is due when the hold ends if the ring sets no deadline', () => {
    expect(due({ deadlineDays: null })).toEqual(day(8));
    expect(due({ deadlineDays: null, deferralDays: 0 })).toEqual(day(1));
  });

  it('counts the deadline from the end of a person\'s deferral when that is later', () => {
    expect(due({ personDeferralEnd: day(20) })).toEqual(day(34));
    expect(due({ personDeferralEnd: day(3) })).toEqual(day(22));
  });
});

it('every reason of the evaluator counts as something', () => {
  expect(Object.keys(PATCH_REASON_COUNTS_AS).sort()).toEqual([...PATCH_INELIGIBLE_REASONS].sort());
});
