import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../db', () => ({ db: {} }));

import { compileDeviceListProjections, readProjections } from './compile';

const dialect = new PgDialect();

describe('compileDeviceListProjections', () => {
  it('is empty when nothing is included', () => {
    for (const include of [undefined, []]) {
      const compiled = compileDeviceListProjections(include);
      expect(compiled.names).toEqual([]);
      expect(compiled.joins).toEqual([]);
      expect(compiled.columns).toEqual([]);
      expect(compiled.filterFields.size).toBe(0);
      expect(compiled.sortKeys).toEqual({});
      expect(compiled.argChecks).toEqual([]);
    }
  });

  it('binds the included projection\'s filter fields and sort keys to its args', () => {
    const compiled = compileDeviceListProjections([{ name: 'software', args: { name: 'Browser', vendor: '' } }]);
    expect(compiled.names).toEqual(['software']);
    expect([...compiled.filterFields.keys()].sort()).toEqual(['software.app.installed', 'software.app.version']);
    const leaf = dialect.sqlToQuery(compiled.filterFields.get('software.app.version')!('atLeast', '2.0'));
    expect(leaf.params).toEqual(expect.arrayContaining(['Browser', '', '2.0']));
    const sort = compiled.sortKeys['software.app.version']!;
    if (sort.candidateKeys) throw new Error('software.app.version should be read through its lateral');
    expect(dialect.sqlToQuery(sort.lateralJoin).params).toEqual(expect.arrayContaining(['Browser', '']));
    expect(compiled.joins).toHaveLength(1);
    expect(dialect.sqlToQuery(compiled.columns[0]!).sql).toMatch(/^jsonb_build_object\('installed', .*\) AS "proj_software"$/);
  });

  it('binds a sort key read over the matching devices to the args, with its type and no lateral', () => {
    const ringId = '44444444-4444-4444-8444-444444444444';
    const sort = compileDeviceListProjections([{ name: 'patch', args: { ringId } }]).sortKeys['patch.attention']!;
    expect(sort.type).toBe('bigint');
    expect(sort).not.toHaveProperty('lateralJoin');
    expect(dialect.sqlToQuery(sort.candidateKeys!).params).toContain(ringId);
  });

  it('collects an argument check only for a projection whose args name something to verify', () => {
    expect(compileDeviceListProjections([{ name: 'software', args: { name: 'App' } }]).argChecks).toHaveLength(0);
    expect(compileDeviceListProjections([{ name: 'patch', args: {} }]).argChecks).toHaveLength(0);
    expect(compileDeviceListProjections([{ name: 'patch', args: { ringId: '44444444-4444-4444-8444-444444444444' } }]).argChecks).toHaveLength(1);
  });

  it('refuses an unknown name, args that do not parse, and a repeated name, at the entry\'s path', () => {
    const cases: Array<[unknown[], Array<string | number>]> = [
      [[{ name: 'nope' }], ['include', 0, 'name']],
      [[{ name: 'toString' }], ['include', 0, 'name']],
      [[{ name: 'software', args: { name: '' } }], ['include', 0, 'args']],
      [[{ name: 'software', args: { name: 'A' } }, { name: 'software', args: { name: 'A' } }], ['include', 1, 'name']],
    ];
    for (const [include, path] of cases) {
      expect(() => compileDeviceListProjections(include as never), JSON.stringify(include)).toThrow(expect.objectContaining({
        status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path },
      }));
    }
  });
});

describe('readProjections', () => {
  it('returns each included projection\'s value under its name, and nothing when none is included', () => {
    const value = { installed: true, versions: ['2.0', '1.0'], lastSeen: '2026-12-01T10:00:00.000Z' };
    expect(readProjections({ proj_software: value }, ['software'])).toEqual({ software: value });
    expect(readProjections({ proj_software: JSON.stringify(value) }, ['software'])).toEqual({ software: value });
    expect(readProjections({}, [])).toBeUndefined();
  });

  it('a missing projection column is a fault, never a silent null', () => {
    expect(() => readProjections({}, ['software'])).toThrow(/proj_software/);
  });
});
