import { describe, expect, it } from 'vitest';
import { BULK_GROUP_MEMBERSHIP_CAP } from '@breeze/shared';
import { membershipBatches } from './bulkGroupMembership';

const ids = (count: number) => Array.from({ length: count }, (_, i) => `d${i}`);

describe('membershipBatches', () => {
  it(`splits ids into batches of at most ${BULK_GROUP_MEMBERSHIP_CAP}, in order`, () => {
    const batches = membershipBatches(ids(1200));
    expect(batches.map((b) => b.length)).toEqual([500, 500, 200]);
    expect(batches.flat()).toEqual(ids(1200));
  });

  it('keeps a set within the cap as one batch, and an empty set as none', () => {
    expect(membershipBatches(ids(500))).toEqual([ids(500)]);
    expect(membershipBatches([])).toEqual([]);
  });
});
