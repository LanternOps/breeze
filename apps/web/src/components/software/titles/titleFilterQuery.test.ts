import { describe, expect, it } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import '@/lib/i18n';
import { createSoftwareTitleSource } from './source';
import { asOneChoice, filterForPolicyStatuses, policyStatusesFromFilter, supportsSoftwareTitleFilter } from './titleFilterQuery';

const status = (value: unknown, operator = 'in') => ({ field: 'policyStatus', operator, value });
const name = { field: 'name', operator: 'contains', value: 'x' };
const group = (operator: 'AND' | 'OR', ...conditions: unknown[]) => ({ operator, conditions }) as FilterConditionGroup;
const refused = (g: FilterConditionGroup) => {
  const answer = supportsSoftwareTitleFilter(g);
  return answer.ok ? [] : answer.unsupported.map((u) => [u.path, u.reason]);
};

const NOT_HERE = 'The software list cannot be filtered by this';
const VALUE = 'Policy status takes one or more statuses from the list';
const TWICE = 'The list takes one condition on policy status';

describe('what the software list can be asked for', () => {
  it('is one rule for the bar and the list', () => {
    expect(createSoftwareTitleSource({ orgId: 'o1', siteId: null }).supports).toBe(supportsSoftwareTitleFilter);
  });

  it.each([
    ['one status', group('AND', status(['blocked']))],
    ['several statuses', group('AND', status(['blocked', 'audit']))],
    ['choices joined with OR', group('OR', status(['blocked']), status(['audit']))],
  ])('takes %s', (_name, g) => expect(refused(g)).toEqual([]));

  it.each([
    ['another field', group('AND', status(['blocked']), name), [[[1], NOT_HERE]]],
    ['a group', group('AND', group('AND', status(['blocked']))), [[[0], NOT_HERE]]],
    ['another operator', group('AND', status(['blocked'], 'notIn')), [[[0], VALUE]]],
    ['equals', group('AND', status('blocked', 'equals')), [[[0], VALUE]]],
    ['no value', group('AND', status([])), [[[0], VALUE]]],
    ['an unknown status', group('AND', status(['blocked', 'bogus'])), [[[0], VALUE]]],
    ['two choices joined with AND', group('AND', status(['blocked']), status(['audit'])), [[[1], TWICE]]],
    ['a bad part of an OR', group('OR', status(['blocked']), name), [[[1], NOT_HERE]]],
  ])('refuses %s, and says which part and why', (_name, g, wanted) => expect(refused(g)).toEqual(wanted));
});

describe('the statuses of a filter', () => {
  it('are read in a stable order, each once', () => {
    expect(policyStatusesFromFilter(null)).toEqual([]);
    expect(policyStatusesFromFilter(group('OR', status(['audit', 'no_policy']), status(['audit'])))).toEqual(['no_policy', 'audit']);
  });

  it('choices joined with OR read as one choice, with the same request', () => {
    const joined = group('OR', status(['blocked']), status(['audit']));
    expect(asOneChoice(joined)).toEqual(filterForPolicyStatuses(['blocked', 'audit']));
    expect(policyStatusesFromFilter(asOneChoice(joined))).toEqual(policyStatusesFromFilter(joined));
  });

  it('a filter the list refuses, and one choice, stay as they are', () => {
    for (const g of [group('AND', status(['blocked']), status(['audit'])), group('OR', status(['blocked']), name), group('AND', status(['audit', 'blocked']))]) {
      expect(asOneChoice(g)).toBe(g);
    }
    expect(asOneChoice(null)).toBeNull();
  });
});
