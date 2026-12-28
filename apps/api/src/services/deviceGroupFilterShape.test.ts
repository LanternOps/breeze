import { describe, expect, it } from 'vitest';
import { MAX_FILTER_CONDITIONS, MAX_FILTER_DEPTH, checkFilterBounds } from '@breeze/shared';

import {
  MAX_STORED_RULE_DEPTH,
  hasEvaluableRule,
  isFilterConditionGroup,
  isUnchangedStoredRule,
  parseGroupFilterShape,
  storedRuleForResponse,
  storedRuleTooDeep,
} from './deviceGroupFilterShape';

describe('parseGroupFilterShape', () => {
  it('accepts conditions with no value for the valueless operators', () => {
    const filter = {
      operator: 'AND',
      conditions: [
        { field: 'hostname', operator: 'isNull' },
        { field: 'hostname', operator: 'isNotNull' },
        { operator: 'OR', conditions: [{ field: 'tags', operator: 'isEmpty' }, { field: 'tags', operator: 'isNotEmpty' }] },
      ],
    };
    const parsed = parseGroupFilterShape(filter);
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.filter).toEqual(filter);
  });

  it('refuses a value that is not a group of conditions', () => {
    expect(parseGroupFilterShape({ field: 'hostname', operator: 'equals', value: 'a' }).ok).toBe(false);
    expect(parseGroupFilterShape({ operator: 'XOR', conditions: [] }).ok).toBe(false);
    expect(parseGroupFilterShape({ operator: 'AND', conditions: [{ operator: 'equals' }] }).ok).toBe(false);
  });
});

describe('hasEvaluableRule', () => {
  const RULE = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['false', false],
    ['0', 0],
    ['an empty string', ''],
    ['an empty object', {}],
  ])('a dynamic group whose stored rule is %s has no evaluable rule', (_label, value) => {
    expect(hasEvaluableRule('dynamic', value)).toBe(false);
    expect(isFilterConditionGroup(value)).toBe(false);
  });

  it('a group of no conditions is evaluable (the evaluation reads it as it reads any group)', () => {
    expect(isFilterConditionGroup({ operator: 'AND', conditions: [] })).toBe(true);
    expect(hasEvaluableRule('dynamic', { operator: 'AND', conditions: [] })).toBe(true);
  });

  it('a real rule is evaluable only on a dynamic group', () => {
    expect(hasEvaluableRule('dynamic', RULE)).toBe(true);
    expect(hasEvaluableRule('static', RULE)).toBe(false);
  });
});

describe('storedRuleTooDeep (#13435)', () => {
  /** `levels` arrays inside one another, built without recursion. */
  const nestedArrays = (levels: number): unknown => {
    let value: unknown = 'x';
    for (let i = 0; i < levels; i++) value = [value];
    return value;
  };

  it('counts objects and arrays as levels; a scalar is level 0', () => {
    expect(storedRuleTooDeep('text', 0)).toBe(false);
    expect(storedRuleTooDeep(null, 0)).toBe(false);
    expect(storedRuleTooDeep({}, 0)).toBe(true);
    expect(storedRuleTooDeep({ operator: 'AND', conditions: [{ field: 'a', operator: 'equals', value: 'b' }] }, 3)).toBe(false);
    expect(storedRuleTooDeep({ operator: 'AND', conditions: [{ field: 'a', operator: 'equals', value: 'b' }] }, 2)).toBe(true);
    expect(storedRuleTooDeep({ operator: 'AND', conditions: [{ field: 'a', operator: 'in', value: ['b'] }] }, 3)).toBe(true);
  });

  it('allows exactly the bound and refuses one level more', () => {
    expect(storedRuleTooDeep(nestedArrays(MAX_STORED_RULE_DEPTH))).toBe(false);
    expect(storedRuleTooDeep(nestedArrays(MAX_STORED_RULE_DEPTH + 1))).toBe(true);
  });

  it('answers for a value far too deep to serialize, without overflowing the stack', () => {
    const deep = nestedArrays(200_000);
    expect(() => JSON.stringify(deep)).toThrow(RangeError);
    expect(storedRuleTooDeep(deep)).toBe(true);
  });

  it('finds a deep branch behind shallow ones', () => {
    expect(storedRuleTooDeep({ a: 1, b: [1, 2, { c: nestedArrays(MAX_STORED_RULE_DEPTH) }] })).toBe(true);
  });
});

describe('storedRuleForResponse (#13435)', () => {
  it('returns a rule within the bound as it is, and a deeper one as null', () => {
    const rule = { operator: 'AND', conditions: [{ field: 'a', operator: 'equals', value: 'b' }] };
    expect(storedRuleForResponse(rule)).toBe(rule);
    expect(storedRuleForResponse('{"operator":"AND"}')).toBe('{"operator":"AND"}');
    let deep: unknown = rule;
    for (let i = 0; i < MAX_STORED_RULE_DEPTH; i++) deep = { operator: 'AND', conditions: [deep] };
    expect(storedRuleForResponse(deep)).toBeNull();
  });
});

describe('stored rules and the filter request limits', () => {
  it('reads back the deepest rule a request may send', () => {
    // Each nested group takes two levels and the leaf one more; this is the deepest checkFilterBounds accepts.
    const groups = Math.floor((MAX_FILTER_DEPTH - 1) / 2);
    let rule: Record<string, unknown> = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value: 'a' }] };
    for (let i = 1; i < groups; i++) rule = { operator: 'OR', conditions: [rule] };
    expect(checkFilterBounds(rule)).toBeNull();
    expect(storedRuleTooDeep(rule)).toBe(false);
    expect(storedRuleForResponse(rule)).toBe(rule);
    expect(parseGroupFilterShape(rule).ok).toBe(true);
  });

  it('parses a stored rule with more conditions than a request may send', () => {
    const rule = {
      operator: 'OR',
      conditions: Array.from({ length: MAX_FILTER_CONDITIONS + 100 }, (_, i) => ({ field: 'hostname', operator: 'equals', value: `h-${i}` })),
    };
    expect(parseGroupFilterShape(rule).ok).toBe(true);
    expect(storedRuleTooDeep(rule)).toBe(false);
  });
});

describe('isUnchangedStoredRule compares the rule as it is stored (#14387)', () => {
  const range = (from: unknown, to: unknown = '2026-04-01T00:00:00.000Z', extra: Record<string, unknown> = {}) =>
    ({ operator: 'AND', conditions: [{ field: 'lastSeenAt', operator: 'between', value: { from, to }, ...extra }] });

  it('reads two different texts as a change, even ones a date parser reads as the same day', () => {
    expect(isUnchangedStoredRule(range('2026-02-30'), range('2026-03-02'))).toBe(false);
    expect(isUnchangedStoredRule(range('2026-02-30'), range('2026-03-02T00:00:00.000Z'))).toBe(false);
    expect(isUnchangedStoredRule(range('2026-03-02'), range('2026-03-02T00:00:00.000Z'))).toBe(false);
    expect(isUnchangedStoredRule(range(5), range('5'))).toBe(false);
  });

  it('reads a Date as unchanged only against its own ISO text', () => {
    expect(isUnchangedStoredRule(range(new Date('2026-03-02')), range('2026-03-02T00:00:00.000Z'))).toBe(true);
    expect(isUnchangedStoredRule(range(new Date('2026-03-02')), range('2026-03-02'))).toBe(false);
    expect(isUnchangedStoredRule(range(new Date('not a date')), range('not a date'))).toBe(false);
  });

  it('ignores key order and the keys the group shape drops', () => {
    const stored = range('2026-03-02', '2026-04-01', { id: 'row-1' });
    const reordered = { conditions: [{ value: { to: '2026-04-01', from: '2026-03-02' }, operator: 'between', field: 'lastSeenAt' }], operator: 'AND' };
    expect(isUnchangedStoredRule(reordered, stored)).toBe(true);
    expect(isUnchangedStoredRule(range('2026-03-02', '2026-04-01'), stored)).toBe(true);
  });

  it('reads a rule against a stored rule too deep to compare as changed, without recursing into it', () => {
    let deep: unknown = { field: 'hostname', operator: 'equals', value: 'x' };
    for (let i = 0; i < 20_000; i++) deep = { operator: 'AND', conditions: [deep] };
    expect(isUnchangedStoredRule(range('2026-03-02'), deep)).toBe(false);
    expect(isUnchangedStoredRule(deep, deep)).toBe(false);
  });

  it('reads anything that is not a group of conditions as changed', () => {
    expect(isUnchangedStoredRule(null, null)).toBe(false);
    expect(isUnchangedStoredRule({}, {})).toBe(false);
  });
});
