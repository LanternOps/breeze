import { describe, expect, it } from 'vitest';
import { decideReviewChanges, reviewChangesBetween } from './deviceGroupReviewChange';

// The pure half of a group save's review-change confirmation (#13824 C7):
// which groups change, and what a save with the caller's confirmations may do.
// The saves themselves run against Postgres in
// __tests__/integration/deviceGroupReviewChange.integration.test.ts.

const G = 'a0000000-0000-4000-8000-000000000001';
const R = 'a0000000-0000-4000-8000-000000000002';

describe('reviewChangesBetween', () => {
  it('lists every group whose reviewability changes, in either direction', () => {
    const before = new Map([[G, 'members' as const], [R, 'admissions' as const]]);
    const after = new Map([[G, 'admissions' as const], [R, 'refused' as const]]);
    expect(reviewChangesBetween([G, R], before, after)).toEqual([
      { groupId: G, direction: 'enter' }, { groupId: R, direction: 'exit' },
    ]);
  });

  it('a group that stays reviewed, or stays out of review, is no change', () => {
    const before = new Map([[G, 'admissions' as const], [R, 'members' as const]]);
    const after = new Map([[G, 'admissions' as const], [R, 'refused' as const]]);
    expect(reviewChangesBetween([G, R], before, after)).toEqual([]);
  });
});

describe('decideReviewChanges', () => {
  const revisions = new Map([[G, 4], [R, 7]]);

  it('no change needs no confirmation', () => {
    expect(decideReviewChanges([], [], revisions, false)).toEqual({ kind: 'confirmed' });
  });

  it('a change with no matching confirmation needs one', () => {
    expect(decideReviewChanges([{ groupId: G, direction: 'enter' }], [], revisions, true)).toEqual({ kind: 'confirmation_required' });
    // A confirmation of the other direction does not match.
    expect(decideReviewChanges([{ groupId: G, direction: 'enter' }], [{ groupId: G, direction: 'exit', revision: 4 }], revisions, true))
      .toEqual({ kind: 'confirmation_required' });
  });

  it('every change must be confirmed', () => {
    const changes = [{ groupId: G, direction: 'enter' as const }, { groupId: R, direction: 'enter' as const }];
    expect(decideReviewChanges(changes, [{ groupId: G, direction: 'enter', revision: 4 }], revisions, true)).toEqual({ kind: 'confirmation_required' });
    expect(decideReviewChanges(changes, [
      { groupId: G, direction: 'enter', revision: 4 }, { groupId: R.toUpperCase(), direction: 'enter', revision: 7 },
    ], revisions, false)).toEqual({ kind: 'confirmed' });
  });

  it('a confirmation bound to another revision answers that the group changed', () => {
    expect(decideReviewChanges([{ groupId: G, direction: 'exit' }], [{ groupId: G, direction: 'exit', revision: 3 }], revisions, true))
      .toEqual({ kind: 'revision_changed', groupId: G, currentRevision: 4 });
  });

  it('a confirmation for a group whose revision was not read is not enough', () => {
    expect(decideReviewChanges([{ groupId: G, direction: 'enter' }], [{ groupId: G, direction: 'enter', revision: 4 }], new Map(), true))
      .toEqual({ kind: 'confirmation_required' });
  });

  it('an exit is confirmed only by a person in an interactive session; an enter by anyone', () => {
    expect(decideReviewChanges([{ groupId: G, direction: 'exit' }], [{ groupId: G, direction: 'exit', revision: 4 }], revisions, false))
      .toEqual({ kind: 'exit_requires_person' });
    expect(decideReviewChanges([{ groupId: G, direction: 'exit' }], [{ groupId: G, direction: 'exit', revision: 4 }], revisions, true))
      .toEqual({ kind: 'confirmed' });
    expect(decideReviewChanges([{ groupId: G, direction: 'enter' }], [{ groupId: G, direction: 'enter', revision: 4 }], revisions, false))
      .toEqual({ kind: 'confirmed' });
  });
});
