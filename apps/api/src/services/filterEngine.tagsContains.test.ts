import { describe, it, expect, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
vi.mock('../db', () => ({ db: {} }));
import { buildConditionSQL, buildGroupSQL, FilterValueError, isExecutionRefusedFilterField, validateFilter, type FilterConditionGroup } from './filterEngine';
import { buildGroupSQLForClass } from './deviceListQuery/classes';
import { operandShapeError, validateDeviceListFilter, withScalarOperands } from './deviceListQuery/filter';
import { DeviceListQueryError } from './deviceListQuery/errors';
import { parseGroupFilterShape } from './deviceGroupFilterShape';
import { TAGS_CONTAINS_ACCEPTED, TAGS_CONTAINS_REFUSED } from '../__tests__/fixtures/tagsContainsValues.fixture';

// #14329: `contains` on the tags text array matches a device when at least one
// of its tags contains the text, ignoring case, with LIKE wildcards escaped.
const dialect = new PgDialect();
const render = (value: unknown) => dialect.sqlToQuery(buildConditionSQL({ field: 'tags', operator: 'contains', value } as never));
const predicate = 'EXISTS (SELECT 1 FROM unnest("devices"."tags") AS tag(value) WHERE tag.value ILIKE $1)';

describe('tags contains (#14329)', () => {
  it('compiles to an EXISTS over the unnested tags, never ILIKE on the array itself', () => {
    const q = render('Pos');
    expect(q.sql).toBe(predicate);
    expect(q.params).toEqual(['%Pos%']);
    expect(q.sql).not.toMatch(/"tags" ILIKE/);
  });

  it('escapes LIKE wildcards as the scalar contains does', () => {
    expect(render('50%_off\\').params).toEqual(['%50\\%\\_off\\\\%']);
    const scalar = dialect.sqlToQuery(buildConditionSQL({ field: 'hostname', operator: 'contains', value: '50%_off\\' }));
    expect(render('50%_off\\').params).toEqual(scalar.params);
  });

  it('reads a one-item array as its value', () => {
    expect(render(['Pos'])).toEqual(render('Pos'));
  });

  it('treats empty text as the scalar contains does (pattern %%)', () => {
    const q = render('');
    expect(q.sql).toBe(predicate);
    expect(q.params).toEqual(['%%']);
  });

  it('validates text and a one-item array', () => {
    for (const value of ['pos', '', ['pos']]) {
      expect(validateFilter({ field: 'tags', operator: 'contains', value } as never).valid, JSON.stringify(value)).toBe(true);
    }
  });

  it('leaves the other tags operators and the execution-refused tier unchanged', () => {
    expect(dialect.sqlToQuery(buildConditionSQL({ field: 'tags', operator: 'isEmpty', value: [] })).sql)
      .toBe(`"devices"."tags" = '{}'::text[]`);
    expect(dialect.sqlToQuery(buildConditionSQL({ field: 'tags', operator: 'hasAny', value: ['a'] })).sql)
      .toBe('"devices"."tags" && ARRAY[$1::text]::text[]');
    expect(isExecutionRefusedFilterField('tags')).toBe(true);
  });
});

/**
 * The value of `tags contains` is one text: a string, or a list of exactly one
 * string. Validation (the group save path, the filter preview, the device list
 * and its counts) and compilation (the shared engine and the device list's
 * asset classes) read it through one helper, so they agree on every value of
 * one table.
 */
describe('tags contains: validation and compilation agree on the value (#14329)', () => {
  const group = (value: unknown) =>
    ({ operator: 'AND', conditions: [{ field: 'tags', operator: 'contains', value }] }) as unknown as FilterConditionGroup;
  const leaf = (value: unknown) => group(value).conditions[0] as never;

  /** Every validation path that reports the value. */
  function validationErrors(value: unknown): Record<string, unknown> {
    const shape = parseGroupFilterShape(group(value));
    const listFilter = withScalarOperands(group(value));
    let list: unknown = null;
    try {
      validateDeviceListFilter(listFilter);
    } catch (err) {
      list = err instanceof DeviceListQueryError ? 'refused' : err;
    }
    return {
      // Group save path and filter preview: the rule's shape, then validateFilter.
      groupShape: shape.ok ? null : 'refused',
      validateFilter: validateFilter(group(value)).valid ? null : 'refused',
      // Device list and counts: the filter as the list reads it.
      operandShape: operandShapeError(listFilter.conditions[0] as never) ? 'refused' : null,
      deviceList: list,
    };
  }

  /** Every compiler of the condition. */
  const compilers: Record<string, (value: unknown) => unknown> = {
    buildConditionSQL: (value) => buildConditionSQL(leaf(value)),
    buildGroupSQL: (value) => buildGroupSQL(group(value)),
    networkClass: (value) => buildGroupSQLForClass(group(value), 'network'),
    manualClass: (value) => buildGroupSQLForClass(group(value), 'manual'),
  };

  it.each(TAGS_CONTAINS_ACCEPTED)('accepts $label everywhere and compiles it as that text', ({ value, text }) => {
    const errors = validationErrors(value);
    expect(errors.validateFilter).toBeNull();
    expect(errors.operandShape).toBeNull();
    expect(errors.deviceList).toBeNull();
    const pattern = `%${text}%`;
    for (const [name, compile] of Object.entries(compilers)) {
      expect(dialect.sqlToQuery(compile(value) as never).params, name).toEqual([pattern]);
    }
  });

  it.each(TAGS_CONTAINS_REFUSED)('refuses $label in every validation path and never compiles it', ({ value }) => {
    const errors = validationErrors(value);
    // The rule schema may already refuse the shape; validateFilter must refuse it either way.
    expect(errors.validateFilter, 'validateFilter').toBe('refused');
    expect(errors.operandShape, 'operandShapeError').toBe('refused');
    expect(errors.deviceList, 'validateDeviceListFilter').toBe('refused');
    if (!errors.groupShape) {
      expect(validateFilter(group(value)).errors).toEqual([expect.stringContaining('tags contains takes one text value')]);
    }
    for (const [name, compile] of Object.entries(compilers)) {
      expect(() => compile(value), name).toThrow(FilterValueError);
    }
  });

  it('a one-item list holding a list is not unwrapped into a list by the device list', () => {
    expect(withScalarOperands(group([['pos']])).conditions[0]).toMatchObject({ value: [['pos']] });
    expect(withScalarOperands(group([[]])).conditions[0]).toMatchObject({ value: [[]] });
    expect(withScalarOperands(group(['pos'])).conditions[0]).toMatchObject({ value: 'pos' });
  });
});
