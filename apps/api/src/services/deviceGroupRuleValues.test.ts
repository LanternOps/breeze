import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { filterOperatorSchema, softwareVersionValueSchema } from '@breeze/shared/validators';
import { describeGroupRule, OBJECT_VALUE_KEYS } from './deviceGroupRuleText';

const one = (field: string, operator: string, value?: unknown) => ({
  operator: 'AND' as const,
  conditions: [value === undefined ? { field, operator } : { field, operator, value }],
});

/** The source of the filter engine's `applyOperator`, split by `case '<operator>':`. */
function engineCases(): Map<string, string> {
  const source = readFileSync(join(__dirname, 'filterEngine.ts'), 'utf8');
  const start = source.indexOf('function applyOperator(');
  const body = source.slice(start, source.indexOf('\nfunction ', start + 1));
  const cases = new Map<string, string>();
  const parts = body.split(/\n\s*case '/);
  for (const part of parts.slice(1)) cases.set(part.slice(0, part.indexOf("'")), part);
  return cases;
}

describe('the keys of an object value the approval text shows', () => {
  it('are the keys the filter engine reads, for every operator that reads an object value', () => {
    const cases = engineCases();
    for (const [operator, block] of cases) {
      // `length` is an array's, not a key of an object value.
      const read = [...new Set([...block.matchAll(/\bvalue\.(\w+)/g)].map((match) => match[1]!))].filter((key) => key !== 'length').sort();
      if (read.length === 0) {
        expect(OBJECT_VALUE_KEYS[operator], operator).toBeUndefined();
      } else {
        expect([...(OBJECT_VALUE_KEYS[operator] ?? [])].sort(), operator).toEqual(read);
      }
    }
    // The software version operators read the shared software version value.
    const software = Object.keys(softwareVersionValueSchema.shape).sort();
    expect([...OBJECT_VALUE_KEYS.below!].sort()).toEqual(software);
    expect([...OBJECT_VALUE_KEYS.atLeast!].sort()).toEqual(software);
  });

  it('show the values the engine uses for a relative time and a range', () => {
    const recent = describeGroupRule(one('lastSeenAt', 'withinLast', { amount: 3650, unit: 'days' }));
    expect(recent.renderable).toBe(true);
    expect(recent.text).toContain('3650');
    expect(recent.text).toContain('"days"');

    const range = describeGroupRule(one('metrics.cpuPercent', 'between', { from: 0, to: 100 }));
    expect(range.renderable).toBe(true);
    expect(range.text).toMatch(/\b0 and 100\b/);
  });

  it('do not show keys the engine does not read in place of the ones it does', () => {
    const mixed = describeGroupRule(one('lastSeenAt', 'withinLast', { from: 7, to: 7, amount: 3650, unit: 'days' }));
    expect(mixed.text).toContain('3650');
    expect(mixed.text).not.toMatch(/\b7 and 7\b/);
    const between = describeGroupRule(one('metrics.cpuPercent', 'between', { name: 'x', version: '1', from: 0, to: 100 }));
    expect(between.text).toMatch(/\b0 and 100\b/);
    expect(between.text).not.toContain('"x"');
  });

  it('are not renderable when the operator reads no object value, or a key it reads is missing', () => {
    expect(describeGroupRule(one('hostname', 'equals', { from: 1, to: 2 })).renderable).toBe(false);
    expect(describeGroupRule(one('lastSeenAt', 'withinLast', { from: 1, to: 2 })).renderable).toBe(false);
    expect(describeGroupRule(one('hostname', 'in', [{ a: 1 }])).renderable).toBe(false);
    expect(describeGroupRule(one('metrics.cpuPercent', 'between', { from: { a: 1 }, to: 2 })).renderable).toBe(false);
  });
});

describe('every operator in the catalog', () => {
  const ARRAY_OPERATORS = new Set(['in', 'notIn', 'hasAny', 'hasAll']);
  const VALUELESS = new Set(['isEmpty', 'isNotEmpty', 'isNull', 'isNotNull']);
  const SAMPLE_KEY_VALUES: Record<string, unknown> = {
    from: 11, to: 22, amount: 33, unit: 'weeks', name: 'Zed Tool', version: '4.5.6',
  };
  const token = (value: unknown) => (typeof value === 'string' ? JSON.stringify(value) : String(value));

  for (const operator of filterOperatorSchema.options) {
    it(`${operator}: the text contains every value the engine reads`, () => {
      let value: unknown;
      let read: unknown[];
      if (VALUELESS.has(operator)) {
        value = undefined; read = [];
      } else if (ARRAY_OPERATORS.has(operator)) {
        value = ['alpha-1', 'beta-2']; read = value as unknown[];
      } else if (OBJECT_VALUE_KEYS[operator]) {
        const keys = OBJECT_VALUE_KEYS[operator]!;
        value = Object.fromEntries(keys.map((key) => [key, SAMPLE_KEY_VALUES[key]]));
        read = keys.map((key) => SAMPLE_KEY_VALUES[key]);
      } else {
        value = 'gamma-3'; read = [value];
      }
      const field = OBJECT_VALUE_KEYS[operator]?.includes('name') ? 'software.version' : 'hostname';
      const rule = describeGroupRule(one(field, operator, value));
      expect(rule.renderable).toBe(true);
      for (const item of read) expect(rule.text).toContain(token(item));
    });
  }
});
