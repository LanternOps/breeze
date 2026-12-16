import { describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { FilterConditionGroup } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { compileDeviceListFilter, validateDeviceListFilter } from './filter';
import { DeviceListQueryError } from './errors';
import { FilterValueError } from '../filterEngine';

const group = (conditions: FilterConditionGroup['conditions'], operator: 'AND' | 'OR' = 'AND'): FilterConditionGroup =>
  ({ operator, conditions }) as FilterConditionGroup;

describe('validateDeviceListFilter', () => {
  it('unknown field → INVALID_LIST_QUERY with the condition path', () => {
    const filter = group([
      { field: 'osType', operator: 'equals', value: 'windows' },
      group([{ field: 'noSuchField', operator: 'equals', value: 'x' }], 'OR'),
    ] as FilterConditionGroup['conditions']);
    expect(() => validateDeviceListFilter(filter)).toThrow(expect.objectContaining({
      status: 400,
      errorCode: 'INVALID_LIST_QUERY',
      details: { path: ['filter', 'conditions', 1, 'conditions', 0, 'field'] },
    }));
  });

  it('custom.<key> passes validation', () => {
    expect(() => validateDeviceListFilter(group([{ field: 'custom.asset_owner', operator: 'equals', value: 'it' }] as FilterConditionGroup['conditions']))).not.toThrow();
  });

  it('a malformed custom key is unknown', () => {
    expect(() => validateDeviceListFilter(group([{ field: 'custom.Bad Key', operator: 'equals', value: 'x' }] as FilterConditionGroup['conditions'])))
      .toThrow(expect.objectContaining({ status: 400 }));
  });

  it('a projection field is unknown when the projection is not requested', () => {
    const filter = group([{ field: 'software.app.version', operator: 'equals', value: '1.0' }] as FilterConditionGroup['conditions']);
    expect(() => validateDeviceListFilter(filter)).toThrow(expect.objectContaining({ status: 400, details: { path: ['filter', 'conditions', 0, 'field'] } }));
    expect(() => validateDeviceListFilter(filter, new Set(['software.app.version']))).not.toThrow();
  });

  it('a groupId condition must name group ids', () => {
    const filter = group([{ field: 'groupId', operator: 'in', value: ['Finance laptops'] }] as FilterConditionGroup['conditions']);
    expect(() => validateDeviceListFilter(filter)).toThrow(expect.objectContaining({ status: 400, details: { path: ['filter', 'conditions', 0, 'value'] } }));
  });

  it('an operator the field does not take is a 400, not a compile error', () => {
    const filter = group([{ field: 'osType', operator: 'greaterThan', value: 3 }] as FilterConditionGroup['conditions']);
    expect(() => validateDeviceListFilter(filter)).toThrow(expect.objectContaining({ status: 400, errorCode: 'INVALID_LIST_QUERY' }));
  });

  it('an enum value outside the column set is a 400', () => {
    const filter = group([{ field: 'osType', operator: 'equals', value: 'beos' }] as FilterConditionGroup['conditions']);
    expect(() => validateDeviceListFilter(filter)).toThrow(expect.objectContaining({ status: 400 }));
  });
});

describe('compileDeviceListFilter', () => {
  it('a value the compiler refuses is INVALID_LIST_QUERY', () => {
    const filter = group([{ field: 'osType', operator: 'equals', value: 'beos' }] as FilterConditionGroup['conditions']);
    expect(() => compileDeviceListFilter(filter)).toThrow(expect.objectContaining({ status: 400, errorCode: 'INVALID_LIST_QUERY' }));
  });

  it('any other compiler error is not a client error', () => {
    const filter = group([{ field: 'noSuchColumn', operator: 'equals', value: 'x' }] as FilterConditionGroup['conditions']);
    let thrown: unknown;
    try { compileDeviceListFilter(filter); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(DeviceListQueryError);
  });

  it('compiles a software and a custom condition into one condition', () => {
    const filter = group([
      { field: 'software.installed', operator: 'equals', value: 'Browser' },
      { field: 'custom.asset_owner', operator: 'equals', value: 'it' },
    ] as FilterConditionGroup['conditions']);
    expect(() => compileDeviceListFilter(filter)).not.toThrow();
  });
});

describe('compileDeviceListFilter with projection fields', () => {
  const dialect = new PgDialect();

  it('compiles a projection leaf through its own compiler, beside catalog leaves and nested groups', () => {
    const compile = vi.fn((operator: string, value: unknown) => sql`projection_leaf(${operator}, ${String(value)})`);
    const filter = group([
      { field: 'osType', operator: 'equals', value: 'windows' },
      group([
        { field: 'software.app.version', operator: 'atLeast', value: '2.0' },
        { field: 'hostname', operator: 'contains', value: 'web' },
      ] as FilterConditionGroup['conditions'], 'OR'),
    ] as FilterConditionGroup['conditions']);
    const out = dialect.sqlToQuery(compileDeviceListFilter(filter, new Map([['software.app.version', compile]])));
    expect(compile).toHaveBeenCalledWith('atLeast', '2.0');
    expect(out.sql).toContain('projection_leaf(');
    expect(out.sql).toMatch(/AND \(projection_leaf\(.*\) OR /);
  });

  it('a value the projection refuses is INVALID_LIST_QUERY naming that condition', () => {
    const refuse = () => { throw new FilterValueError('software.app.version needs a version'); };
    const filter = group([
      { field: 'osType', operator: 'equals', value: 'windows' },
      { field: 'software.app.version', operator: 'below', value: 'beta' },
    ] as FilterConditionGroup['conditions']);
    expect(() => compileDeviceListFilter(filter, new Map([['software.app.version', refuse]]))).toThrow(expect.objectContaining({
      status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['filter', 'conditions', 1] },
    }));
  });

  it('a catalog leaf the compiler refuses, beside a projection leaf, names its own condition', () => {
    const filter = group([
      { field: 'software.app.version', operator: 'atLeast', value: '2.0' },
      { field: 'osType', operator: 'equals', value: 'beos' },
    ] as FilterConditionGroup['conditions']);
    expect(() => compileDeviceListFilter(filter, new Map([['software.app.version', () => sql`true`]]))).toThrow(expect.objectContaining({
      status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['filter', 'conditions', 1] },
    }));
  });

  it('compiles the same SQL as before for a filter with no projection field', () => {
    const filter = group([
      { field: 'osType', operator: 'equals', value: 'windows' },
      group([{ field: 'hostname', operator: 'contains', value: 'web' }, { field: 'status', operator: 'equals', value: 'online' }] as FilterConditionGroup['conditions'], 'OR'),
    ] as FilterConditionGroup['conditions']);
    const unused = new Map([['software.app.version', () => sql`never`]]);
    expect(dialect.sqlToQuery(compileDeviceListFilter(filter, unused))).toEqual(dialect.sqlToQuery(compileDeviceListFilter(filter)));
  });
});

describe('compileDeviceListFilter with conditions that share a read', () => {
  const dialect = new PgDialect();
  const leaf = (name: string) => (operator: string, value: unknown) => sql`${sql.raw(name)}(${operator}, ${String(value)})`;
  const read = sql`LEFT JOIN LATERAL (SELECT 1) shared_a ON true`;
  const otherRead = sql`LEFT JOIN LATERAL (SELECT 2) shared_b ON true`;
  const fields = new Map([['a.one', leaf('a_one')], ['a.two', leaf('a_two')], ['b.one', leaf('b_one')], ['own', leaf('own')]]);
  const reads = new Map([['a.one', read], ['a.two', read], ['b.one', otherRead]]);
  const condition = (field: string, value = 'x') => ({ field, operator: 'equals', value });
  const render = (filter: FilterConditionGroup) =>
    dialect.sqlToQuery(compileDeviceListFilter(filter, fields, reads)).sql.replace(/\s+/g, ' ');
  const of = (conditions: unknown[], operator: 'AND' | 'OR' = 'AND') => group(conditions as FilterConditionGroup['conditions'], operator);
  const count = (text: string, part: string) => text.split(part).length - 1;

  it('reads once for every condition of an AND, and leaves the other conditions outside the read', () => {
    const out = render(of([condition('a.one'), condition('own'), condition('a.two'), ...Array.from({ length: 10 }, () => condition('a.one'))]));
    expect(out).toMatch(/^own\(\$1, \$2\) AND \(SELECT a_one\(.*\) AND a_two\(.* FROM \(SELECT 1\) filter_row LEFT JOIN LATERAL \(SELECT 1\) shared_a ON true\)$/);
    expect(count(out, 'shared_a ON true')).toBe(1);
  });

  it('treats an AND inside an AND as its own conditions', () => {
    const out = render(of([of([condition('own'), condition('a.one')]), condition('a.two')]));
    expect(out).toMatch(/^own\(.*\) AND \(SELECT a_one\(.*\) AND a_two\(/);
    expect(count(out, 'LATERAL')).toBe(1);
  });

  it('evaluates an OR that has such a condition whole inside the read', () => {
    const out = render(of([condition('own'), of([condition('a.one'), condition('own'), of([condition('a.two'), condition('own')])], 'OR')]));
    expect(out).toMatch(/^own\([^)]*\) AND \(SELECT \(a_one\([^)]*\) OR own\([^)]*\) OR a_two\([^)]*\) AND own\([^)]*\)\) FROM \(SELECT 1\) filter_row LEFT JOIN/);
    expect(count(out, 'LATERAL')).toBe(1);
    expect(render(of([condition('a.one'), condition('own')], 'OR'))).toMatch(/^\(SELECT \(a_one\([^)]*\) OR own\([^)]*\)\) FROM/);
  });

  it('joins each projection\'s read once, and only those the filter uses', () => {
    const out = render(of([condition('a.one'), condition('b.one'), condition('b.one')]));
    expect([count(out, 'shared_a ON true'), count(out, 'shared_b ON true')]).toEqual([1, 1]);
    expect(render(of([condition('b.one')]))).not.toContain('shared_a');
    expect(render(of([condition('own'), condition('own')]))).not.toContain('filter_row');
  });

  it('names the condition a projection refuses, inside a nested AND too', () => {
    const refuse = () => { throw new FilterValueError('no'); };
    expect(() => compileDeviceListFilter(of([condition('own'), of([condition('own'), condition('a.one')])]), new Map([...fields, ['a.one', refuse]]), reads))
      .toThrow(expect.objectContaining({ status: 400, details: { path: ['filter', 'conditions', 1, 'conditions', 1] } }));
  });
});

describe('validateDeviceListFilter: operand shape', () => {
  const leaf = (field: string, operator: string, value?: unknown) =>
    group([(value === undefined ? { field, operator } : { field, operator, value })] as FilterConditionGroup['conditions']);

  it.each([
    ['a scalar for in', leaf('hostname', 'in', 'x')],
    ['a scalar for notIn', leaf('osType', 'notIn', 'windows')],
    ['a scalar for hasAny', leaf('tags', 'hasAny', 'x')],
    ['a scalar for hasAll', leaf('tags', 'hasAll', 'x')],
    ['a scalar for a software list', leaf('software.installed', 'in', 'chrome')],
    ['an array for equals', leaf('hostname', 'equals', ['a', 'b'])],
    ['an array for contains', leaf('hostname', 'contains', ['a'])],
    ['an array for greaterThan', leaf('metrics.cpuPercent', 'greaterThan', [1, 2])],
    ['an array for before', leaf('lastSeenAt', 'before', ['2026-01-01'])],
    ['a range for equals', leaf('metrics.cpuPercent', 'equals', { from: 1, to: 2 })],
    ['a number for matches', leaf('hostname', 'matches', 5)],
    ['a scalar for between', leaf('metrics.cpuPercent', 'between', 5)],
    ['a scalar for withinLast', leaf('lastSeenAt', 'withinLast', 5)],
    ['a scalar for notWithinLast', leaf('lastSeenAt', 'notWithinLast', '7 days')],
    ['a missing value for equals', leaf('hostname', 'equals')],
    ['a missing value for in', leaf('hostname', 'in')],
    ['a missing value for between', leaf('metrics.cpuPercent', 'between')],
    ['a missing value for withinLast', leaf('lastSeenAt', 'withinLast')],
    ['a list for a yes/no field', leaf('patches.pending', 'equals', ['yes'])],
  ])('%s is 400 at the value', (_name, filter) => {
    expect(() => validateDeviceListFilter(filter)).toThrow(expect.objectContaining({
      status: 400,
      errorCode: 'INVALID_LIST_QUERY',
      details: { path: ['filter', 'conditions', 0, 'value'] },
    }));
  });

  it.each([
    ['in with a list', leaf('hostname', 'in', ['a', 'b'])],
    ['in with an empty list', leaf('hostname', 'in', [])],
    ['hasAny with a list', leaf('tags', 'hasAny', ['x'])],
    ['equals with a string', leaf('hostname', 'equals', 'a')],
    ['equals with a number', leaf('metrics.cpuPercent', 'equals', 5)],
    ['before with a date string', leaf('lastSeenAt', 'before', '2026-01-01')],
    ['before with a date', leaf('lastSeenAt', 'before', new Date('2026-01-01'))],
    ['between with numbers', leaf('metrics.cpuPercent', 'between', { from: 1, to: 90 })],
    ['between with dates', leaf('lastSeenAt', 'between', { from: new Date('2026-01-01'), to: new Date('2026-02-01') })],
    ['withinLast with an amount and unit', leaf('lastSeenAt', 'withinLast', { amount: 7, unit: 'days' })],
    ['isNull with no value', leaf('hostname', 'isNull')],
    ['isEmpty with no value', leaf('tags', 'isEmpty')],
    ['a yes/no field with no value', leaf('patches.pending', 'equals')],
    ['a yes/no field with yes', leaf('patches.pending', 'equals', 'yes')],
    ['software.version with its name and version', leaf('software.version', 'below', { name: 'Chrome', version: '120' })],
  ])('%s passes', (_name, filter) => {
    expect(() => validateDeviceListFilter(filter)).not.toThrow();
  });

  it('a condition nested in an OR names its own path', () => {
    const filter = group([
      { field: 'hostname', operator: 'equals', value: 'a' },
      group([{ field: 'hostname', operator: 'in', value: 'x' }] as FilterConditionGroup['conditions'], 'OR'),
    ] as FilterConditionGroup['conditions']);
    expect(() => validateDeviceListFilter(filter)).toThrow(expect.objectContaining({
      details: { path: ['filter', 'conditions', 1, 'conditions', 0, 'value'] },
    }));
  });
});
