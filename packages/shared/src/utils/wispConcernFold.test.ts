import { describe, expect, it } from 'vitest';
import type { Concern } from '../types/wispConcerns';
import { CONCERN_ROLLUP_KIND, foldedUnderRollup, isConcernRollup, isReadinessNote } from './wispConcernFold';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ORG = uid(100);

type Foldable = Pick<Concern, 'id' | 'status' | 'orgId' | 'subject' | 'evidence' | 'childConcernIds'>;
const device = (n: number, over: Partial<Foldable> = {}): Foldable => ({
  id: uid(n), status: 'open', orgId: ORG, subject: { kind: 'device', id: uid(n + 1000) }, evidence: {}, childConcernIds: [], ...over,
});
const parent = (n: number, children: number[], over: Partial<Foldable> = {}): Foldable => ({
  id: uid(n), status: 'open', orgId: ORG, subject: { kind: 'incident', id: uid(n + 1000) },
  evidence: { rollup: CONCERN_ROLLUP_KIND }, childConcernIds: children.map(uid), ...over,
});

describe('isConcernRollup (#11426)', () => {
  it('names only a same-org incident made by the rollup pass', () => {
    expect(isConcernRollup(parent(1, []))).toBe(true);
    expect(isConcernRollup(parent(1, [], { evidence: { tokens: ['a'] } }))).toBe(false);
    expect(isConcernRollup(parent(1, [], { subject: { kind: 'device', id: uid(9) } }))).toBe(false);
    // A partner-level incident (cross-org correlator) is never a rollup parent.
    expect(isConcernRollup(parent(1, [], { orgId: null }))).toBe(false);
    expect(isConcernRollup({ orgId: ORG, subject: { kind: 'incident', id: uid(1) }, evidence: null })).toBe(false);
  });
});

describe('foldedUnderRollup (#11426, #12946)', () => {
  it('folds the children of an OPEN rollup parent', () => {
    const folded = foldedUnderRollup([parent(1, [2, 3, 4]), device(2), device(3), device(4), device(5)]);
    expect([...folded].sort()).toEqual([uid(2), uid(3), uid(4)]);
  });

  it('a snoozed parent folds nothing: its children count on their own', () => {
    expect(foldedUnderRollup([parent(1, [2, 3, 4], { status: 'snoozed' }), device(2), device(3), device(4)]).size).toBe(0);
  });

  it('folds only children of the parent\'s own org (a rollup never crosses orgs; the SQL count requires it)', () => {
    const otherOrg = device(3, { orgId: uid(200) });
    expect([...foldedUnderRollup([parent(1, [2, 3]), device(2), otherOrg])]).toEqual([uid(2)]);
  });

  it('a non-rollup parent with child ids (a partner-level incident) folds nothing', () => {
    expect(foldedUnderRollup([parent(1, [2], { orgId: null }), device(2)]).size).toBe(0);
  });
});

describe('isReadinessNote', () => {
  it('is Wisp\'s own info-level readiness note only', () => {
    expect(isReadinessNote({ subject: { kind: 'readiness', id: ORG }, severity: 'info' })).toBe(true);
    expect(isReadinessNote({ subject: { kind: 'readiness', id: ORG }, severity: 'low' })).toBe(false);
    expect(isReadinessNote({ subject: { kind: 'org', id: ORG }, severity: 'info' })).toBe(false);
  });
});
