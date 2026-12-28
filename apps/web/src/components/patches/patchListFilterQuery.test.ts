import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { patchListFilterFields } from './patchListFilterCatalog';
import {
  PATCH_FILTER_OPERATORS,
  patchFilterForApi,
  patchListFilterSupports,
} from './patchListFilterQuery';

const is = (field: string, value: unknown, operator = 'equals') => ({ field, operator, value }) as FilterCondition;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });

const supports = patchListFilterSupports((key) => key);

describe('how the API is asked for each condition', () => {
  // What each of them leaves is tested on a real database: patchCatalogView.integration.test.ts.
  it.each<[string, FilterCondition, FilterCondition]>([
    ['severity is critical', is('severity', 'critical'), is('severity', 'critical')],
    ['severity is unrated', is('severity', 'unrated'), is('severity', 'unknown')],
    ['severity is not critical', is('severity', 'critical', 'notEquals'), is('severity', 'critical', 'notEquals')],
    ['status is pending', is('status', 'pending'), is('approvalStatus', 'pending')],
    ['status is approved', is('status', 'approved'), is('approvalStatus', 'approved')],
    ['status is any of declined, deferred', is('status', ['declined', 'deferred'], 'in'), is('approvalStatus', ['rejected', 'deferred'], 'in')],
    ['os is macOS', is('os', 'macos'), is('os', 'macos')],
    ['os is unknown', is('os', 'unknown'), is('os', 'unknown')],
    ['os is none of windows, linux', is('os', ['windows', 'linux'], 'notIn'), is('os', ['windows', 'linux'], 'notIn')],
    ['source is third-party', is('source', 'third_party'), is('source', 'third_party')],
    ['source is custom', is('source', 'custom'), is('source', 'custom')],
  ])('%s', (_name, condition, asked) => {
    expect(supports(and(condition))).toEqual({ ok: true });
    expect(patchFilterForApi(and(condition))).toEqual(and(asked));
  });

  it('groups stay as they are, also one inside another', () => {
    const nested = and(is('os', 'windows'), or(is('severity', 'critical'), is('status', 'deferred')));
    expect(patchFilterForApi(nested)).toEqual(and(is('os', 'windows'), or(is('severity', 'critical'), is('approvalStatus', 'deferred'))));
  });
});

describe('what the list takes', () => {
  const refused = (filter: FilterConditionGroup) => {
    const answer = supports(filter);
    return answer.ok ? [] : answer.unsupported.map(({ path, reason }) => [path.join('.'), reason.split('.').at(-1)]);
  };

  it('takes every field, operator and value the bar offers', () => {
    for (const field of patchListFilterFields(((key: string) => key) as never)) {
      expect(field.operators).toEqual(PATCH_FILTER_OPERATORS);
      for (const operator of field.operators) {
        for (const value of field.enumValues!) {
          const list = operator === 'in' || operator === 'notIn';
          expect(refused(and(is(field.key, list ? [value] : value, operator))), `${field.key} ${operator} ${value}`).toEqual([]);
        }
      }
    }
  });

  it.each<[string, FilterCondition, string]>([
    ['a field it does not have', is('hostname', 'pc1'), 'field'],
    ['a field named like a method', is('constructor', 'critical'), 'field'],
    ['an operator it does not have', is('severity', 'crit', 'contains'), 'operator'],
    ['a value it does not know', is('severity', 'urgent'), 'value'],
    ['one unknown value in a list', is('os', ['windows', 'beos'], 'in'), 'value'],
    ['a list where one value is expected', is('os', ['windows']), 'value'],
    ['no value', is('severity', ''), 'noValue'],
    ['an empty list', is('severity', [], 'in'), 'noValue'],
  ])('refuses %s, and says why', (_name, condition, reason) => {
    expect(refused(and(is('source', 'apple'), condition))).toEqual([['1', reason]]);
    expect(refused(or(is('source', 'apple'), and(condition)))).toEqual([['1.0', reason]]);
  });
});

describe('the filter in the words of the API', () => {
  it('names the approval status, and what is declined or unrated, as the API does', () => {
    expect(patchFilterForApi(and(is('status', 'declined'), is('severity', ['unrated', 'low'], 'in'), is('os', 'unknown', 'notEquals')))).toEqual(
      and(is('approvalStatus', 'rejected'), is('severity', ['unknown', 'low'], 'in'), is('os', 'unknown', 'notEquals')));
  });

  it('leaves out a group without conditions, which leaves every patch', () => {
    const critical = is('severity', 'critical');
    expect(patchFilterForApi(null)).toBeNull();
    expect(patchFilterForApi(and())).toBeNull();
    expect(patchFilterForApi(and(critical, and(or())))).toEqual(and(critical));
    // "Any of" with one that leaves everything leaves everything.
    expect(patchFilterForApi(or(critical, and()))).toBeNull();
    expect(patchFilterForApi(and(critical, or(critical, and())))).toEqual(and(critical));
  });

  it('names a value once', () => {
    expect(patchFilterForApi(and(is('os', ['linux', 'linux', 'macos'], 'in')))).toEqual(and(is('os', ['linux', 'macos'], 'in')));
  });

  it('sends nothing the API does not know', () => {
    const noted = { ...is('source', 'apple'), id: 'row-1' } as FilterCondition;
    expect(patchFilterForApi(and(noted))).toEqual(and(is('source', 'apple')));
  });
});
