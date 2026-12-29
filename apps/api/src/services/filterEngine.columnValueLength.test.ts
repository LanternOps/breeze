/**
 * A value for a typed column is measured before anything reads it (#14387,
 * security review on PR #14395). A value longer than
 * MAX_COLUMN_VALUE_LENGTH is refused before any regular expression, BigInt,
 * Date.parse, trim or replace touches it. The patterns themselves scan in
 * linear time, so the cap is not the only protection.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { FilterCondition } from '@breeze/shared/types/filters';
vi.mock('../db', () => ({ db: {} }));
import {
  buildConditionSQL, COLUMN_VALUE_PATTERNS, FilterValueError, MAX_COLUMN_VALUE_LENGTH, validateFilter, wholeNumberFitsColumn,
} from './filterEngine';

const compiles = (c: FilterCondition) => new PgDialect().sqlToQuery(buildConditionSQL(c));
const errorsOf = (c: FilterCondition) => validateFilter(c).errors;

afterEach(() => { vi.restoreAllMocks(); });

describe('the length cap on a typed column value', () => {
  it('is 128 characters', () => {
    expect(MAX_COLUMN_VALUE_LENGTH).toBe(128);
  });

  // One value per kind that the column reads at exactly the cap, padded the way
  // its input function allows (leading zeros, surrounding blanks).
  const atCap = (text: string, pad: 'zeros' | 'blanks') =>
    pad === 'zeros'
      ? text.padStart(MAX_COLUMN_VALUE_LENGTH, '0')
      : text.padEnd(MAX_COLUMN_VALUE_LENGTH, ' ');
  const readableAtCap: Array<[string, (value: string) => FilterCondition, string]> = [
    ['a whole number', (value) => ({ field: 'uptimeSeconds', operator: 'greaterThan', value }), atCap('1', 'zeros')],
    ['a number', (value) => ({ field: 'metrics.cpuPercent', operator: 'greaterThan', value }), atCap('1', 'zeros')],
    ['a date', (value) => ({ field: 'lastSeenAt', operator: 'before', value }), atCap('2026-01-01', 'blanks')],
    ['a yes/no', (value) => ({ field: 'isHeadless', operator: 'equals', value }), atCap('true', 'blanks')],
    ['a duration amount', (value) => ({ field: 'lastSeenAt', operator: 'withinLast', value: { amount: value, unit: 'days' } as never }), atCap('7', 'zeros')],
    ['a list item', (value) => ({ field: 'siteId', operator: 'in', value: ['0b5f3c1e-7a2d-4c3b-9e8f-1a2b3c4d5e6f', value] }), ''],
    ['a range end', (value) => ({ field: 'lastSeenAt', operator: 'between', value: { from: '2026-01-01', to: value } as never }), atCap('2026-02-01', 'blanks')],
  ];

  it.each(readableAtCap.filter(([, , v]) => v !== ''))('reads %s at the cap', (_label, condition, value) => {
    expect(value).toHaveLength(MAX_COLUMN_VALUE_LENGTH);
    expect(errorsOf(condition(value))).toEqual([]);
    expect(() => compiles(condition(value))).not.toThrow();
  });

  it.each(readableAtCap)('refuses %s one character over the cap, naming the cap', (_label, condition, value) => {
    const over = (value || 'x'.repeat(MAX_COLUMN_VALUE_LENGTH)) + '0';
    expect(over).toHaveLength(MAX_COLUMN_VALUE_LENGTH + 1);
    const [error] = errorsOf(condition(over));
    expect(error).toContain(`at most ${MAX_COLUMN_VALUE_LENGTH} characters`);
    expect(() => compiles(condition(over))).toThrow(FilterValueError);
  });

  it('an id at the cap is measured as allowed and refused as an id; one over is refused for its length', () => {
    const at = errorsOf({ field: 'siteId', operator: 'equals', value: 'a'.repeat(MAX_COLUMN_VALUE_LENGTH) })[0];
    const over = errorsOf({ field: 'siteId', operator: 'equals', value: 'a'.repeat(MAX_COLUMN_VALUE_LENGTH + 1) })[0];
    expect(at).toContain('takes an id;');
    expect(at).not.toContain('at most');
    expect(over).toContain(`at most ${MAX_COLUMN_VALUE_LENGTH} characters`);
  });

  it('wholeNumberFitsColumn measures first: one over the cap does not fit, at the cap it is read', () => {
    expect(wholeNumberFitsColumn('integer', '1'.padStart(MAX_COLUMN_VALUE_LENGTH, '0'))).toBe(true);
    expect(wholeNumberFitsColumn('integer', '1'.padStart(MAX_COLUMN_VALUE_LENGTH + 1, '0'))).toBe(false);
  });

  it('leaves text columns as they were: a long hostname is not measured', () => {
    expect(errorsOf({ field: 'hostname', operator: 'contains', value: 'h'.repeat(10_000) })).toEqual([]);
  });
});

describe('a 200,000-character value never reaches the patterns', () => {
  const HUGE = 200_000;
  const huge: Array<[string, (v: string) => FilterCondition]> = [
    ['id', (value) => ({ field: 'siteId', operator: 'equals', value })],
    ['whole number', (value) => ({ field: 'uptimeSeconds', operator: 'greaterThan', value })],
    ['number', (value) => ({ field: 'metrics.cpuPercent', operator: 'greaterThan', value })],
    ['date', (value) => ({ field: 'lastSeenAt', operator: 'before', value })],
    ['yes/no', (value) => ({ field: 'isHeadless', operator: 'equals', value })],
    ['duration', (value) => ({ field: 'lastSeenAt', operator: 'withinLast', value: { amount: value, unit: 'days' } as never })],
    ['list item', (value) => ({ field: 'siteId', operator: 'in', value: [value] })],
    ['range end', (value) => ({ field: 'lastSeenAt', operator: 'between', value: { from: '2026-01-01', to: value } as never })],
  ];

  // Spies on everything that could read the value: a call whose subject or
  // argument is the huge value means it got past the measure.
  function watchReaders() {
    const touched: string[] = [];
    const record = (name: string, subject: unknown, args: unknown[]) => {
      if ([subject, ...args].some((v) => typeof v === 'string' && v.length >= HUGE)) touched.push(name);
    };
    const wrap = <T extends object>(target: T, key: keyof T & string, name: string) => {
      const original = target[key] as unknown as (...a: unknown[]) => unknown;
      vi.spyOn(target, key as never).mockImplementation(function (this: unknown, ...args: unknown[]) {
        record(name, this, args);
        return original.apply(this, args);
      } as never);
    };
    wrap(RegExp.prototype, 'test', 'RegExp.test');
    wrap(RegExp.prototype, 'exec', 'RegExp.exec');
    wrap(String.prototype, 'trim', 'String.trim');
    wrap(String.prototype, 'replace', 'String.replace');
    wrap(String.prototype, 'match', 'String.match');
    wrap(Date, 'parse', 'Date.parse');
    wrap(globalThis, 'BigInt', 'BigInt');
    wrap(globalThis, 'Number', 'Number');
    return touched;
  }

  it.each(huge)('%s: refused by validation and compilation, with nothing reading it', (_label, condition) => {
    for (const value of ['9'.repeat(HUGE - 1) + 'x', ' '.repeat(HUGE), '2026-01-01'.padEnd(HUGE, '0')]) {
      const touched = watchReaders();
      const [error] = errorsOf(condition(value));
      let thrown: unknown;
      try { compiles(condition(value)); } catch (e) { thrown = e; }
      vi.restoreAllMocks();
      expect(touched).toEqual([]);
      expect(error).toContain(`at most ${MAX_COLUMN_VALUE_LENGTH} characters`);
      expect(thrown).toBeInstanceOf(FilterValueError);
      // The message carries a short prefix, never the value.
      expect(error!.length).toBeLessThan(300);
    }
  });

  it('wholeNumberFitsColumn: refused with nothing reading it', () => {
    const touched = watchReaders();
    const fits = wholeNumberFitsColumn('bigint', '9'.repeat(HUGE));
    vi.restoreAllMocks();
    expect(touched).toEqual([]);
    expect(fits).toBe(false);
  });
});

describe('refusal messages cut a long value to a short prefix', () => {
  it('a typed column value', () => {
    const value = 'x'.repeat(100);
    const [error] = errorsOf({ field: 'siteId', operator: 'equals', value });
    expect(error).toBe(`siteId equals takes an id; "${'x'.repeat(32)}…" (100 characters) is not one`);
  });

  it('a short value is shown whole', () => {
    expect(errorsOf({ field: 'siteId', operator: 'equals', value: 'nope' })).toEqual(['siteId equals takes an id; "nope" is not one']);
  });

  it('an enum value', () => {
    const [error] = errorsOf({ field: 'status', operator: 'equals', value: 'z'.repeat(5_000) });
    expect(error).toContain(`"${'z'.repeat(32)}…" (5000 characters)`);
    expect(error!.length).toBeLessThan(300);
  });
});

describe('the patterns scan in linear time', () => {
  // A quadratic pattern takes seconds on these inputs (the review measured
  // 2 s at 20 KB); linear ones take milliseconds. The bound is loose on purpose.
  const LONG = 100_000;
  const inputs = [
    '9'.repeat(LONG) + 'x',
    ' '.repeat(LONG) + 'x',
    '1_'.repeat(LONG / 2) + 'x',
    '0x' + 'f'.repeat(LONG) + 'g',
    '9'.repeat(LONG) + '.' + '9'.repeat(LONG) + 'x',
    'a'.repeat(LONG) + ' 1 2',
    'a '.repeat(LONG / 2) + '/',
    ' a/b'.repeat(LONG / 4) + '/',
    '20260101' + '9'.repeat(LONG),
    '00:00:00.' + '1'.repeat(LONG) + ' ' .repeat(LONG) + 'x',
    '+12'.repeat(LONG / 3) + 'x',
    'Mon, '.repeat(LONG / 5) + 'x',
  ];

  it.each(Object.entries(COLUMN_VALUE_PATTERNS))('%s', (_name, pattern) => {
    const started = performance.now();
    for (const input of inputs) {
      pattern.lastIndex = 0;
      pattern.test(input);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('every pattern is listed', () => {
    expect(Object.keys(COLUMN_VALUE_PATTERNS).sort()).toEqual([
      'ISO_BASIC_DATE_TIME', 'MONTH_NAME_DATE', 'NUMBER_TEXT', 'NUMERIC_DATE', 'PG_BOOLEAN_TEXT', 'PG_UUID_INPUT',
      'SHORT_ZONE_FOUR_DIGITS', 'SHORT_ZONE_TWO_DIGITS', 'WHOLE_NUMBER_TEXT', 'ZONE_NAME',
    ]);
  });
});
