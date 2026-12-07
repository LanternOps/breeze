import { describe, expect, it } from 'vitest';

import { hasEvaluableRule, isFilterConditionGroup, parseGroupFilterShape } from './deviceGroupFilterShape';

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
