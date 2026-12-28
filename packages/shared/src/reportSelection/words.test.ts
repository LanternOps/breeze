import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup, FilterOperator, FilterValue } from '../types/filters';
import { REPORT_ROW_FIELDS } from './fields';
import { REPORT_SELECTION_TYPES } from './types';
import { MAX_REPORT_FILTER_WORDS, reportFilterNotes, reportFilterText } from './words';

const c = (field: string, operator: FilterOperator, value: FilterValue = ''): FilterCondition => ({ field, operator, value });
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });

describe('reportFilterText', () => {
  it('joins with and, and with or', () => {
    const severity = c('severity', 'in', ['critical', 'high']);
    const triggered = c('triggeredAt', 'withinLast', { amount: 7, unit: 'days' });
    expect(reportFilterText('alert_summary', and(severity, triggered)))
      .toBe('Severity is critical or high, and Triggered is within the last 7 days');
    expect(reportFilterText('alert_summary', or(severity, triggered)))
      .toBe('Severity is critical or high, or Triggered is within the last 7 days');
  });

  it('puts a nested group in brackets', () => {
    expect(reportFilterText('compliance', and(
      c('status', 'equals', 'offline'),
      or(c('osType', 'equals', 'macos'), and(c('hostname', 'startsWith', 'srv'), c('isCompliant', 'equals', false))),
    ))).toBe('Status is offline, and (OS is macOS, or (Hostname starts with "srv", and Compliant is no))');
  });

  it('writes a date, a range and "within the last 7 days"', () => {
    const one = (condition: FilterCondition, type: 'software_inventory' | 'compliance') => reportFilterText(type, and(condition));
    expect(one(c('installDate', 'before', '2026-03-01'), 'software_inventory')).toBe('Installed is before 2026-03-01');
    expect(one(c('installDate', 'between', { from: '2026-03-01', to: '2026-03-31' }), 'software_inventory'))
      .toBe('Installed is between 2026-03-01 and 2026-03-31');
    expect(one(c('lastSeenAt', 'after', '2026-03-01T10:00:00.000Z'), 'compliance')).toBe('Last seen is after 2026-03-01 10:00 UTC');
    expect(one(c('lastSeenAt', 'after', '2026-03-01T10:00:05.000Z'), 'compliance')).toBe('Last seen is after 2026-03-01 10:00:05 UTC');
    expect(one(c('lastSeenAt', 'withinLast', { amount: 7, unit: 'days' }), 'compliance')).toBe('Last seen is within the last 7 days');
    expect(one(c('lastSeenAt', 'notWithinLast', { amount: 1, unit: 'months' }), 'compliance')).toBe('Last seen is not within the last 1 month');
  });

  it('writes yes and no', () => {
    expect(reportFilterText('compliance', and(c('isCompliant', 'equals', true)))).toBe('Compliant is yes');
    expect(reportFilterText('compliance', and(c('isCompliant', 'notEquals', true)))).toBe('Compliant is not yes');
  });

  it('writes a list of one, two and three', () => {
    const list = (...values: string[]) => reportFilterText('alert_summary', and(c('severity', 'in', values)));
    expect([list('critical'), list('critical', 'high'), list('critical', 'high', 'low')])
      .toEqual(['Severity is critical', 'Severity is critical or high', 'Severity is critical, high or low']);
    expect(reportFilterText('alert_summary', and(c('severity', 'notIn', ['low', 'info'])))).toBe('Severity is not low or info');
  });

  it('quotes a text, so that its words are not read as the filter\'s own', () => {
    expect(reportFilterText('alert_summary', and(c('title', 'contains', 'disk, or Status is low'))))
      .toBe('Title contains "disk, or Status is low"');
    expect(reportFilterText('alert_summary', and(c('title', 'contains', 'disk", or Status is "low'))))
      .toBe('Title contains "disk\', or Status is \'low"');
  });

  it('stays on one line', () => {
    expect(reportFilterText('alert_summary', and(c('title', 'equals', 'a\r\nb\tc')))).toBe('Title is "a b c"');
  });

  it('has a length that every document can carry, and says that it was shortened', () => {
    const long = (title: string) => reportFilterText('alert_summary', and(c('title', 'in', Array.from({ length: 100 }, () => title))));
    const text = long('x'.repeat(500));
    expect(text).toHaveLength(MAX_REPORT_FILTER_WORDS);
    expect(text.startsWith('Title is "xxx')).toBe(true);
    expect(text.endsWith('… (shortened)')).toBe(true);
    // Never cut inside a character.
    for (const start of ['', 'x']) expect(long(start + '\u{1F5A5}'.repeat(249))).not.toMatch(/\p{Cs}/u);
    expect(long('x')).not.toContain('shortened');
  });

  it('every operator of every field has words', () => {
    const value = (operator: FilterOperator, type: string, enumValues?: string[]): FilterValue => {
      if (operator === 'withinLast' || operator === 'notWithinLast') return { amount: 2, unit: 'weeks' };
      if (operator === 'between') return { from: '2026-03-01', to: '2026-03-02' };
      const single = type === 'number' ? 5 : type === 'boolean' ? true
        : type === 'date' || type === 'datetime' ? '2026-03-01' : enumValues?.[0] ?? 'some text';
      return operator === 'in' || operator === 'notIn' ? [String(single)] : single;
    };
    for (const type of REPORT_SELECTION_TYPES) {
      for (const field of REPORT_ROW_FIELDS[type]) {
        const texts = field.operators.map((op) => reportFilterText(type, and(c(field.key, op, value(op, field.type, field.enumValues)))));
        for (const [i, text] of texts.entries()) {
          expect(text.startsWith(`${field.label} `), text).toBe(true);
          expect(text).not.toMatch(/undefined|null|NaN|\[object/);
          // No operator falls back to its code name.
          if (/[A-Z]/.test(field.operators[i]!)) expect(text).not.toContain(field.operators[i]!);
        }
        // A list of one reads like one value; every other pair of operators reads differently.
        const distinct = field.operators.filter((op) => op !== 'in' && op !== 'notIn').length;
        expect(new Set(texts).size, `${type}.${field.key}`).toBe(distinct);
      }
    }
  });
});

describe('reportFilterNotes', () => {
  it('is one line, or none', () => {
    expect(reportFilterNotes('Severity is critical')).toEqual(['Filter: Severity is critical']);
    expect(reportFilterNotes(undefined)).toEqual([]);
    expect(reportFilterNotes('')).toEqual([]);
  });
});
