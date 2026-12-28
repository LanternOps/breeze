import { describe, expect, it } from 'vitest';
import { groupEvaluationState, type GroupEvaluationRow } from './deviceGroupEvaluationState';

const RULE = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };
const AT = new Date('2026-12-01T10:00:00.000Z');

function row(overrides: Partial<GroupEvaluationRow>): GroupEvaluationRow {
  return {
    orgId: 'org-1', type: 'dynamic', filterConditions: RULE,
    filterRevision: 2, evaluatedRevision: 2, evaluatedAt: AT, evaluationFailedOrgs: 0, evaluationFailedAt: null,
    ...overrides,
  };
}

describe('groupEvaluationState (C2)', () => {
  it('an org group evaluated at its rule revision is current, with the time', () => {
    expect(groupEvaluationState(row({}))).toEqual({ state: 'current', evaluatedAt: AT.toISOString(), failedOrgs: 0, failedAt: null });
  });

  it('an org group behind its rule revision is pending', () => {
    expect(groupEvaluationState(row({ evaluatedRevision: 1 }))).toEqual({ state: 'pending', evaluatedAt: AT.toISOString(), failedOrgs: 0, failedAt: null });
    expect(groupEvaluationState(row({ evaluatedRevision: 0, evaluatedAt: null }))).toEqual({ state: 'pending', evaluatedAt: null, failedOrgs: 0, failedAt: null });
  });

  it('an org group never reports failed organizations', () => {
    expect(groupEvaluationState(row({ evaluationFailedOrgs: 3 }))).toEqual({ state: 'current', evaluatedAt: AT.toISOString(), failedOrgs: 0, failedAt: null });
  });

  it('an org group with no rule in effect is current with no evaluated time', () => {
    const none = { state: 'current', evaluatedAt: null, failedOrgs: 0, failedAt: null };
    expect(groupEvaluationState(row({ type: 'static' }))).toEqual(none);
    expect(groupEvaluationState(row({ filterConditions: null, evaluatedRevision: 0 }))).toEqual(none);
  });

  it.each([
    ['undefined', undefined],
    ['false', false],
    ['0', 0],
    ['an empty string', ''],
    ['an empty object', {}],
  ])('an org group whose stored rule is %s cannot be evaluated: current with no evaluated time', (_label, value) => {
    expect(groupEvaluationState(row({ filterConditions: value as GroupEvaluationRow['filterConditions'], evaluatedRevision: 0 })))
      .toEqual({ state: 'current', evaluatedAt: null, failedOrgs: 0, failedAt: null });
  });

  it('an org group whose rule is a group of no conditions is evaluated like any rule', () => {
    expect(groupEvaluationState(row({ filterConditions: { operator: 'AND', conditions: [] }, evaluatedRevision: 0, evaluatedAt: null })))
      .toEqual({ state: 'pending', evaluatedAt: null, failedOrgs: 0, failedAt: null });
  });

  it('a partner group reports pending, partial and current from its per-organization run', () => {
    expect(groupEvaluationState(row({ orgId: null, evaluatedRevision: 1 })).state).toBe('pending');
    expect(groupEvaluationState(row({ orgId: null, evaluationFailedOrgs: 2 }))).toEqual({ state: 'partial', evaluatedAt: AT.toISOString(), failedOrgs: 2, failedAt: null });
    expect(groupEvaluationState(row({ orgId: null })).state).toBe('current');
  });

  it('an org group whose last evaluation failed reports when, beside its older evaluated time', () => {
    const failedAt = new Date('2026-12-01T11:00:00.000Z');
    expect(groupEvaluationState(row({ evaluationFailedAt: failedAt })))
      .toEqual({ state: 'current', evaluatedAt: AT.toISOString(), failedOrgs: 0, failedAt: failedAt.toISOString() });
    expect(groupEvaluationState(row({ evaluatedRevision: 1, evaluationFailedAt: failedAt })))
      .toMatchObject({ state: 'pending', failedAt: failedAt.toISOString() });
  });

  it('an org group with no rule in effect reports no failure', () => {
    expect(groupEvaluationState(row({ type: 'static', evaluationFailedAt: new Date() })).failedAt).toBeNull();
  });
});
