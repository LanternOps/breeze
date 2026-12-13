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
