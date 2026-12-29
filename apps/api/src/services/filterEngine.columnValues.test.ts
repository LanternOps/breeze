/**
 * A value its column cannot read (#14387): an empty or malformed id, a number
 * field given text, a date field given a blank, a yes/no column given another
 * word. `validateFilter` names the field so the preview, the device list and
 * the group routes answer 400; `buildConditionSQL` refuses the same value for
 * callers that compile without validating.
 */
import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { FilterCondition } from '@breeze/shared/types/filters';
vi.mock('../db', () => ({ db: {} }));
import { buildConditionSQL, wholeNumberFitsColumn, FilterValueError, validateFilter } from './filterEngine';

const ID = '0b5f3c1e-7a2d-4c3b-9e8f-1a2b3c4d5e6f';
const and = (...conditions: FilterCondition[]) => ({ operator: 'AND' as const, conditions });
const compiles = (c: FilterCondition) => new PgDialect().sqlToQuery(buildConditionSQL(c));

describe('values a column cannot read', () => {
  const unreadable: Array<[string, FilterCondition]> = [
    ['a whole number above the integer column', { field: 'uptimeSeconds', operator: 'greaterThan', value: 2147483648 }],
    ['a whole number below the integer column, as text', { field: 'hardware.cpuCores', operator: 'equals', value: '-2_147_483_649' }],
    ['a hex whole number above the integer column', { field: 'hardware.ramTotalMb', operator: 'equals', value: '0x80000000' }],
    ['a date that does not exist', { field: 'lastSeenAt', operator: 'before', value: '2026-02-30' }],
    ['a 29 February outside a leap year, with a time', { field: 'enrolledAt', operator: 'after', value: '2026-02-29T10:00:00Z' }],
    ['a 31 April with a zone name', { field: 'lastSeenAt', operator: 'before', value: '2026-04-31 10:00 Europe/Paris' }],
    ['a date that does not exist, ISO basic', { field: 'lastSeenAt', operator: 'before', value: '20260230' }],
    ['a date that does not exist, month name', { field: 'lastSeenAt', operator: 'before', value: 'Feb 30 2026' }],
    ['a date that does not exist, in a range', { field: 'lastSeenAt', operator: 'between', value: { from: '2026-01-01', to: '2026-06-31' } as never }],
    ['an empty site id', { field: 'siteId', operator: 'equals', value: '' }],
    ['a blank site id', { field: 'siteId', operator: 'equals', value: '   ' }],
    ['a malformed site id', { field: 'siteId', operator: 'equals', value: 'not-an-id' }],
    ['an empty id in a site list', { field: 'siteId', operator: 'in', value: [ID, ''] }],
    ['an empty organization id', { field: 'orgId', operator: 'equals', value: '' }],
    ['a site id that is a number', { field: 'siteId', operator: 'equals', value: 12 }],
    ['an empty number', { field: 'uptimeSeconds', operator: 'greaterThan', value: '' }],
    ['a word for a number', { field: 'hardware.cpuCores', operator: 'equals', value: 'four' }],
    ['a fraction for a whole number', { field: 'hardware.cpuCores', operator: 'equals', value: 4.5 }],
    ['a word for a metric', { field: 'metrics.cpuPercent', operator: 'greaterThan', value: 'high' }],
    ['a word for a computed number', { field: 'daysSinceLastSeen', operator: 'greaterThan', value: 'week' }],
    ['an empty date', { field: 'lastSeenAt', operator: 'before', value: '' }],
    ['a malformed date', { field: 'enrolledAt', operator: 'after', value: '2026-13-45' }],
    ['a range with a blank end', { field: 'lastSeenAt', operator: 'between', value: { from: '2026-01-01', to: '' } as never }],
    ['a duration with no amount', { field: 'lastSeenAt', operator: 'withinLast', value: { amount: Number.NaN, unit: 'days' } }],
    ['a duration with an unknown unit', { field: 'lastSeenAt', operator: 'withinLast', value: { amount: 3, unit: 'fortnights' } as never }],
    ['an empty yes/no', { field: 'isHeadless', operator: 'equals', value: '' }],
    ['another word for yes/no', { field: 'hostsWorkloads', operator: 'equals', value: 'maybe' }],
      ['NaN for a whole number', { field: 'uptimeSeconds', operator: 'greaterThan', value: 'NaN' }],
    ['an underscore at the end of a number', { field: 'uptimeSeconds', operator: 'greaterThan', value: '1_' }],
    ['a yes/no number other than 0 or 1', { field: 'isHeadless', operator: 'equals', value: 2 as never }],
    ['a date with a word for a zone', { field: 'lastSeenAt', operator: 'before', value: '2026-01-01 nowhere' }],
];

  it.each(unreadable)('validateFilter refuses %s and names the field', (_, condition) => {
    const result = validateFilter(and({ field: 'hostname', operator: 'contains', value: 'srv' }, condition));
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain(condition.field);
  });

  it.each(unreadable)('buildConditionSQL refuses %s with a FilterValueError', (_, condition) => {
    expect(() => buildConditionSQL(condition)).toThrow(FilterValueError);
  });

  const readable: Array<[string, FilterCondition]> = [
    ['a site id', { field: 'siteId', operator: 'equals', value: ID }],
    ['an upper-case site id', { field: 'siteId', operator: 'equals', value: ID.toUpperCase() }],
    ['a site id Postgres reads without hyphens', { field: 'siteId', operator: 'equals', value: ID.replace(/-/g, '') }],
    ['a site id in braces', { field: 'siteId', operator: 'equals', value: `{${ID}}` }],
    ['a site list', { field: 'siteId', operator: 'in', value: [ID] }],
    ['an empty site list', { field: 'siteId', operator: 'in', value: [] }],
    ['a number', { field: 'uptimeSeconds', operator: 'greaterThan', value: 3600 }],
    ['a number as text', { field: 'hardware.cpuCores', operator: 'equals', value: ' 4 ' }],
    ['a decimal metric', { field: 'metrics.cpuPercent', operator: 'greaterThan', value: '90.5' }],
    ['a computed number', { field: 'daysSinceLastSeen', operator: 'greaterThan', value: 1.5 }],
    ['a date', { field: 'lastSeenAt', operator: 'before', value: '2026-12-01' }],
    ['a date and time with a zone', { field: 'lastSeenAt', operator: 'after', value: '2026-12-01T10:00:00.000Z' }],
    ['a Postgres date word', { field: 'enrolledAt', operator: 'before', value: 'today' }],
    ['a date range', { field: 'lastSeenAt', operator: 'between', value: { from: new Date('2026-01-01'), to: new Date('2026-02-01') } }],
    ['a duration', { field: 'lastSeenAt', operator: 'withinLast', value: { amount: 7, unit: 'days' } }],
    ['a yes/no boolean', { field: 'isHeadless', operator: 'equals', value: false }],
    ['a yes/no text', { field: 'isHeadless', operator: 'equals', value: 'yes' }],
    ['a true/false text', { field: 'hostsWorkloads', operator: 'notEquals', value: 'false' }],
    ['a whole number with underscores (Postgres 16)', { field: 'uptimeSeconds', operator: 'greaterThan', value: '1_000' }],
    ...['0x1F', '0o17', '0b101'].map((value): [string, FilterCondition] =>
      [`a whole number written ${value} (Postgres 16)`, { field: 'hardware.cpuCores', operator: 'equals', value }]),
    ...['NaN', 'Infinity', '-infinity'].map((value): [string, FilterCondition] =>
      [`${value} where the column takes it`, { field: 'metrics.cpuPercent', operator: 'greaterThan', value }]),
    ['a date and time with a short zone', { field: 'lastSeenAt', operator: 'after', value: '2026-01-01T10:00:00+05' }],
    ['a date and time with a zone in four digits', { field: 'lastSeenAt', operator: 'after', value: '2026-01-01 10:00:00+0530' }],
    ['a date in ISO basic form', { field: 'enrolledAt', operator: 'before', value: '20260101' }],
    ['a date and time in ISO basic form', { field: 'enrolledAt', operator: 'before', value: '20260101T100000Z' }],
    ['a date and time with a zone name', { field: 'lastSeenAt', operator: 'before', value: '2026-01-01 10:00 America/New_York' }],
    ['a yes/no number 0', { field: 'isHeadless', operator: 'equals', value: 0 as never }],
    ['a yes/no number 1', { field: 'isHeadless', operator: 'equals', value: 1 as never }],
    ['no value at all, left to the shape checks', { field: 'lastSeenAt', operator: 'before', value: null as never }],
    ['the top of the integer column', { field: 'uptimeSeconds', operator: 'lessThan', value: 2147483647 }],
    ['the bottom of the integer column, in hex', { field: 'hardware.cpuCores', operator: 'greaterThan', value: '-0x80000000' }],
    ['29 February in a leap year', { field: 'lastSeenAt', operator: 'after', value: '2024-02-29' }],
    ['31 January, month name', { field: 'lastSeenAt', operator: 'after', value: 'Jan 31 2026' }],
    ['a value-less operator', { field: 'siteId', operator: 'isNull' as never, value: '' }],
    ['a virtual yes/no with any polarity word', { field: 'patches.pending', operator: 'equals', value: 'yes' }],
    ['a group name where an id belongs (dropped, #8760)', { field: 'groupId', operator: 'equals', value: 'Cash Registers' }],
  ];

  it.each(readable)('validateFilter and buildConditionSQL take %s', (_, condition) => {
    // isNull on siteId is not in its operator set; only the compile is asked of it.
    if (condition.operator !== ('isNull' as never)) expect(validateFilter(condition).errors).toEqual([]);
    expect(() => compiles(condition)).not.toThrow();
  });

  it('words a number past its column with the column\'s range', () => {
    const { errors } = validateFilter(and({ field: 'uptimeSeconds', operator: 'greaterThan', value: 2147483648 }));
    expect(errors).toEqual(['uptimeSeconds greaterThan takes a whole number from -2147483648 to 2147483647; 2147483648 is not one']);
  });

  it('words the refusal for a person: the field, the operator and what it takes', () => {
    const { errors } = validateFilter(and({ field: 'siteId', operator: 'equals', value: '' }));
    expect(errors).toEqual(['siteId equals takes an id; "" is not one']);
  });
});

describe('the whole-number range comes from the column type', () => {
  it.each([
    ['smallint', 32767, true], ['smallint', 32768, false], ['smallint', '-32768', true], ['smallint', '-0x8001', false],
    ['integer', 2147483647, true], ['integer', '2_147_483_648', false],
    ['bigint', '9223372036854775807', true], ['bigint', '9223372036854775808', false], ['bigint', '-0b1' + '0'.repeat(63), true],
  ] as const)('%s takes %s: %s', (sqlType, value, fits) => {
    expect(wholeNumberFitsColumn(sqlType, value)).toBe(fits);
  });

  it('a type it does not know sets no range', () => {
    expect(wholeNumberFitsColumn('numeric', '1' + '0'.repeat(40))).toBe(true);
  });
});
