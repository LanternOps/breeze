import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { softwareVersionValueSchema } from '@breeze/shared/validators';
import { describeGroupRule, FIELD_OBJECT_VALUE_KEYS, objectValueKeys, OPERATOR_OBJECT_VALUE_KEYS } from './deviceGroupRuleText';
import { FILTER_FIELDS, getFieldDefinition } from './filterFieldCatalog';

const one = (field: string, operator: string, value?: unknown) => ({
  operator: 'AND' as const,
  conditions: [value === undefined ? { field, operator } : { field, operator, value }],
});

function engineSource(): string {
  return readFileSync(join(__dirname, 'filterEngine.ts'), 'utf8');
}

/** The source of the filter engine's `applyOperator`, split by `case '<operator>':`. */
function engineCases(): Map<string, string> {
  const source = engineSource();
  const start = source.indexOf('function applyOperator(');
  const body = source.slice(start, source.indexOf('\nfunction ', start + 1));
  const cases = new Map<string, string>();
  const parts = body.split(/\n\s*case '/);
  for (const part of parts.slice(1)) cases.set(part.slice(0, part.indexOf("'")), part);
  return cases;
}

/** The operators of the engine's own software version comparison. */
function engineSoftwareVersionOperators(): string[] {
  const source = engineSource();
  const start = source.indexOf("if (field === 'software.version') {");
  const block = source.slice(start, source.indexOf("if (field === 'software.vendor')", start));
  return [...block.matchAll(/case '(\w+)':/g)].map((match) => match[1]!).sort();
}

describe('the keys of an object value the approval text shows', () => {
  it('are the keys applyOperator reads, for every operator that reads an object value', () => {
    for (const [operator, block] of engineCases()) {
      // `length` is an array's, not a key of an object value.
      const read = [...new Set([...block.matchAll(/\bvalue\.(\w+)/g)].map((match) => match[1]!))].filter((key) => key !== 'length').sort();
      if (read.length === 0) {
        expect(OPERATOR_OBJECT_VALUE_KEYS[operator], operator).toBeUndefined();
      } else {
        expect([...(OPERATOR_OBJECT_VALUE_KEYS[operator] ?? [])].sort(), operator).toEqual(read);
      }
    }
  });

  it('are the software version value for every operator the engine compares software versions with', () => {
    const software = Object.keys(softwareVersionValueSchema.shape).sort();
    expect([...FIELD_OBJECT_VALUE_KEYS['software.version']!].sort()).toEqual(software);
    const operators = engineSoftwareVersionOperators();
    expect([...getFieldDefinition('software.version')!.operators].sort()).toEqual(operators);
    for (const operator of operators) expect(objectValueKeys('software.version', operator), operator).toEqual(FIELD_OBJECT_VALUE_KEYS['software.version']);
  });

  it('show a software version equals with its name and version', () => {
    const rule = describeGroupRule(one('software.version', 'equals', { name: '7-Zip', version: '23.1' }));
    expect(rule.renderable).toBe(true);
    expect(rule.text).toContain('"7-Zip" version "23.1"');
  });

  it('show the software name and version as the engine reads them, trimmed', () => {
    const rule = describeGroupRule(one('software.version', 'atLeast', { name: '  7-Zip ', version: ' 23.1 ' }));
    expect(rule.renderable).toBe(true);
    expect(rule.text).toContain('"7-Zip" version "23.1"');
  });

  it('show a software version as the engine compares it', () => {
    const shown = (version: string) => describeGroupRule(one('software.version', 'atLeast', { name: '7-Zip', version }));
    expect(shown('23.1').text).toContain('"7-Zip" version "23.1"');
    expect(shown('10').text).toContain('"7-Zip" version "10"');
    expect(shown('1.2.3.4').text).toContain('"7-Zip" version "1.2.3.4"');
    expect(shown('v23.1').text).toContain('"7-Zip" version "23.1"');
    expect(shown('v23.1').text).not.toContain('v23.1');
    for (const version of ['23.1', '10', '1.2.3.4', 'v23.1']) expect(shown(version).renderable, version).toBe(true);
  });

  it('are not renderable when the engine compares only part of the software version', () => {
    for (const version of ['23.1-rc9', 'latest', '1..2']) {
      expect(describeGroupRule(one('software.version', 'equals', { name: '7-Zip', version })).renderable, version).toBe(false);
    }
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

  it('are not renderable where the engine reads no object value, or a key it reads is missing', () => {
    expect(describeGroupRule(one('hostname', 'equals', { from: 1, to: 2 })).renderable).toBe(false);
    expect(describeGroupRule(one('hostname', 'equals', { name: '7-Zip', version: '23.1' })).renderable).toBe(false);
    expect(describeGroupRule(one('software.version', 'between', { from: 1, to: 2 })).renderable).toBe(false);
    expect(describeGroupRule(one('software.version', 'equals', { name: '7-Zip' })).renderable).toBe(false);
    expect(describeGroupRule(one('lastSeenAt', 'withinLast', { from: 1, to: 2 })).renderable).toBe(false);
    expect(describeGroupRule(one('hostname', 'in', [{ a: 1 }])).renderable).toBe(false);
    expect(describeGroupRule(one('metrics.cpuPercent', 'between', { from: { a: 1 }, to: 2 })).renderable).toBe(false);
  });
});

describe('every field and operator in the catalog', () => {
  const ARRAY_OPERATORS = new Set(['in', 'notIn', 'hasAny', 'hasAll']);
  const VALUELESS = new Set(['isEmpty', 'isNotEmpty', 'isNull', 'isNotNull']);
  const SAMPLE_KEY_VALUES: Record<string, unknown> = {
    from: 11, to: 22, amount: 33, unit: 'weeks', name: 'Zed Tool', version: '4.5.6',
  };
  const token = (value: unknown) => (typeof value === 'string' ? JSON.stringify(value) : String(value));

  for (const definition of FILTER_FIELDS) {
    for (const operator of definition.operators) {
      it(`${definition.key} ${operator}: the text contains every value the engine reads`, () => {
        let value: unknown;
        let read: unknown[];
        const keys = objectValueKeys(definition.key, operator);
        if (VALUELESS.has(operator)) {
          value = undefined; read = [];
        } else if (keys) {
          value = Object.fromEntries(keys.map((key) => [key, SAMPLE_KEY_VALUES[key]]));
          read = keys.map((key) => SAMPLE_KEY_VALUES[key]);
        } else if (ARRAY_OPERATORS.has(operator)) {
          value = ['alpha-1', 'beta-2']; read = value as unknown[];
        } else {
          value = 'gamma-3'; read = [value];
        }
        const rule = describeGroupRule(one(definition.key, operator, value));
        expect(rule.renderable).toBe(true);
        for (const item of read) expect(rule.text).toContain(token(item));
      });
    }
  }
});
