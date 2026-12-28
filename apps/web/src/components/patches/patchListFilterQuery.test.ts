import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import type { Patch } from './PatchList';
import { normalizePatch } from './patchHelpers';
import { patchListFilterFields } from './patchListFilterCatalog';
import {
  PATCH_FILTER_OPERATORS,
  matchesPatchFilter,
  patchFilterForApi,
  patchListFilterSupports,
} from './patchListFilterQuery';

const patch = (id: string, over: Record<string, unknown> = {}): Patch =>
  normalizePatch({ id, title: id, severity: 'critical', source: 'microsoft', os: 'windows', approvalStatus: 'pending', ...over }, 0);
const is = (field: string, value: unknown, operator = 'equals') => ({ field, operator, value }) as FilterCondition;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });

const ROWS = [
  patch('win', { packageId: 'KB5034441', cveIds: ['CVE-2026-1111', 'CVE-2026-2222'] }),
  patch('mac', { severity: 'low', source: 'apple', os: 'macos', approvalStatus: 'approved', description: 'Safari fixes' }),
  patch('deb', { severity: undefined, source: 'linux', os: 'linux', approvedByRing: true, externalId: 'apt:openssl:3.0.2' }),
  patch('app', { severity: 'moderate', source: 'third_party', os: 'unknown', approvalStatus: 'declined', packageId: 'Mozilla.Firefox' }),
  patch('own', { severity: 'important', source: 'custom', approvalStatus: 'deferred', externalId: 'KB5099999' }),
];
const left = (filter: FilterConditionGroup) => ROWS.filter((row) => matchesPatchFilter(row, filter)).map((row) => row.id);
const supports = patchListFilterSupports((key) => key);

describe('what each condition leaves', () => {
  it.each<[string, FilterCondition, string[]]>([
    ['severity is critical', is('severity', 'critical'), ['win']],
    ['severity is unrated', is('severity', 'unrated'), ['deb']],
    ['severity is not critical', is('severity', 'critical', 'notEquals'), ['mac', 'deb', 'app', 'own']],
    ['status is pending: not what the ring approves by itself', is('status', 'pending'), ['win']],
    ['status is approved, by a person or by the ring', is('status', 'approved'), ['mac', 'deb']],
    ['status is any of declined, deferred', is('status', ['declined', 'deferred'], 'in'), ['app', 'own']],
    ['os is macOS, which a row holds by its name', is('os', 'macos'), ['mac']],
    ['os is unknown', is('os', 'unknown'), ['app']],
    ['os is none of windows, linux', is('os', ['windows', 'linux'], 'notIn'), ['mac', 'app']],
    ['source is third-party', is('source', 'third_party'), ['app']],
    ['source is custom', is('source', 'custom'), ['own']],
  ])('%s', (_name, condition, ids) => {
    expect(supports(and(condition))).toEqual({ ok: true });
    expect(left(and(condition))).toEqual(ids);
  });

  it('joins conditions as the group says, also one inside another', () => {
    expect(left(and(is('severity', 'critical'), is('source', 'apple')))).toEqual([]);
    expect(left(or(is('severity', 'critical'), is('source', 'apple')))).toEqual(['win', 'mac']);
    expect(left(and(is('os', 'windows'), or(is('severity', 'critical'), is('status', 'deferred'))))).toEqual(['win', 'own']);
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
