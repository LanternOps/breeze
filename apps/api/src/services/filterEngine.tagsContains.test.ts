import { describe, it, expect, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
vi.mock('../db', () => ({ db: {} }));
import { buildConditionSQL, FilterValueError, isExecutionRefusedFilterField, validateFilter } from './filterEngine';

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

  it('stringifies a non-string scalar as the scalar contains does', () => {
    expect(render(42).params).toEqual(['%42%']);
  });

  it.each([[[]], [['a', 'b']]])('refuses an array of other than one item (%j)', (value) => {
    expect(() => render(value)).toThrow(FilterValueError);
    // Reported up front too, so preview and group writes answer 400 rather than store it.
    expect(validateFilter({ field: 'tags', operator: 'contains', value } as never))
      .toEqual({ valid: false, errors: [expect.stringContaining('tags contains takes one text value')] });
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
