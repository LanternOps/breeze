import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DEVICE_LIST_PROJECTION_SORT_KEYS } from '@breeze/shared';

vi.mock('../../../db', () => ({ db: {} }));

import { DEVICE_LIST_PROJECTIONS } from './index';
import { SOFTWARE_PROJECTION_ALIAS, softwareProjection } from './software';
import { deviceFactCompiler } from '../../deviceFacts';
import { readyDeviceFactField } from '../../deviceFacts/ready';
import { FilterValueError, getFieldDefinition } from '../../filterEngine';

const dialect = new PgDialect();
const render = (part: Parameters<PgDialect['sqlToQuery']>[0]) => dialect.sqlToQuery(part);

const versionField = softwareProjection.filterFields!['software.app.version']!;
const installedField = softwareProjection.filterFields!['software.app.installed']!;

describe('the projection registry', () => {
  it('registers software under its own name', () => {
    expect(DEVICE_LIST_PROJECTIONS.software).toBe(softwareProjection);
    for (const [name, projection] of Object.entries(DEVICE_LIST_PROJECTIONS)) {
      expect(projection.name).toBe(name);
      expect(name).toMatch(/^[a-z][a-zA-Z0-9]*$/);
    }
  });

  it('the registered sort keys are exactly the shared projection sort keys', () => {
    const keys = Object.values(DEVICE_LIST_PROJECTIONS).flatMap((projection) => [...Object.keys(projection.sortKeys ?? {}), ...Object.keys(projection.candidateSortKeys ?? {})]);
    expect(keys.sort()).toEqual([...DEVICE_LIST_PROJECTION_SORT_KEYS].sort());
  });

  it('no projection filter field shadows a catalog field; a device fact is in both, with one compiler', () => {
    for (const projection of Object.values(DEVICE_LIST_PROJECTIONS)) {
      for (const [field, { compile }] of Object.entries(projection.filterFields ?? {})) {
        if (readyDeviceFactField(field)) expect(compile, field).toBe(deviceFactCompiler(field)!.compile);
        else expect(getFieldDefinition(field), field).toBeUndefined();
        expect(field.startsWith(`${projection.name}.`), field).toBe(true);
      }
    }
  });
});

describe('software projection args', () => {
  const parse = (args: unknown) => softwareProjection.argsSchema.safeParse(args);

  it('takes a name and an optional vendor; an empty vendor is a value, not absent', () => {
    expect(parse({ name: 'Browser' }).success).toBe(true);
    expect(parse({ name: 'Browser', vendor: 'Example Corp' }).success).toBe(true);
    expect(parse({ name: 'Browser', vendor: '' })).toMatchObject({ success: true, data: { name: 'Browser', vendor: '' } });
  });

  it('refuses a missing or blank name, a non-string vendor and unknown keys', () => {
    for (const args of [undefined, {}, { name: '' }, { name: '   ' }, { name: 'A', vendor: null }, { name: 'A', vendor: 3 }, { name: 'A', version: '1' }, { name: 'x'.repeat(501) }]) {
      expect(parse(args).success, JSON.stringify(args)).toBe(false);
    }
  });
});

describe('software projection filter fields', () => {
  it('declares both fields device-reported', () => {
    expect(versionField.deviceReported).toBe(true);
    expect(installedField.deviceReported).toBe(true);
  });

  it('matches name, vendor and version on the same installation row', () => {
    const out = render(versionField.compile('atLeast', '2.0', { name: 'Browser', vendor: 'Example Corp' }));
    expect(out.sql).toMatch(/^EXISTS \(SELECT 1 FROM "software_inventory" si WHERE si\.device_id = "devices"\."id"/);
    expect(out.sql).toContain('lower(si.name) = lower($');
    expect(out.sql).toContain(`lower(coalesce(si.vendor, '')) = lower($`);
    expect(out.sql).toContain('>=');
    expect(out.params).toEqual(expect.arrayContaining(['Browser', 'Example Corp', '2.0']));
    // One subquery: the version test sits in the same WHERE as the name and vendor.
    expect(out.sql.match(/EXISTS/g)).toHaveLength(1);
  });

  it('an absent vendor adds no vendor test; an empty vendor matches only installations with none', () => {
    expect(render(versionField.compile('equals', '1.0', { name: 'Browser' })).sql).not.toContain('vendor');
    const empty = render(versionField.compile('equals', '1.0', { name: 'Browser', vendor: '' }));
    expect(empty.sql).toContain(`lower(coalesce(si.vendor, '')) = lower($`);
    expect(empty.params).toContain('');
  });

  it('compiles equals, in, below and atLeast', () => {
    const args = { name: 'Browser' };
    const equals = render(versionField.compile('equals', '10.0', args));
    expect(equals.sql).toMatch(/::numeric\[\] = string_to_array\(/);
    expect(equals.params).toContain('10.0');
    expect(render(versionField.compile('below', '10.0', args)).sql).toContain(' < ');
    expect(render(versionField.compile('atLeast', '10.0', args)).sql).toContain(' >= ');
    const inList = render(versionField.compile('in', ['1.0', '2.0'], args));
    expect(inList.sql).toContain(' OR ');
    expect(inList.params).toEqual(expect.arrayContaining(['1.0', '2.0']));
  });

  it('equals compares a version without a numeric prefix as text', () => {
    const out = render(versionField.compile('equals', 'beta', { name: 'Browser' }));
    expect(out.sql).toContain('lower(btrim(si.version)) = lower(btrim(');
    expect(out.sql).not.toContain('::numeric[]');
  });

  it('refuses values and operators it cannot compare', () => {
    const args = { name: 'Browser' };
    const refusals: Array<[string, unknown]> = [
      ['below', 'beta'], ['atLeast', ''], ['equals', ''], ['equals', 3], ['in', '1.0'], ['in', []], ['in', ['1.0', 2]],
      ['contains', '1'], ['notEquals', '1.0'], ['atLeast', { name: 'x', version: '1' }],
    ];
    for (const [operator, value] of refusals) {
      expect(() => versionField.compile(operator, value, args), `${operator} ${JSON.stringify(value)}`).toThrow(FilterValueError);
    }
  });

  it('software.app.installed is one EXISTS, negated for false or notEquals', () => {
    const args = { name: 'Browser', vendor: '' };
    const yes = render(installedField.compile('equals', true, args)).sql;
    expect(yes).toMatch(/^EXISTS \(SELECT 1 FROM "software_inventory" si WHERE/);
    expect(render(installedField.compile('equals', false, args)).sql).toMatch(/^NOT EXISTS/);
    expect(render(installedField.compile('notEquals', true, args)).sql).toMatch(/^NOT EXISTS/);
    expect(render(installedField.compile('notEquals', false, args)).sql).toMatch(/^EXISTS/);
    for (const [operator, value] of [['equals', 'yes'], ['equals', 1], ['in', [true]]] as const) {
      expect(() => installedField.compile(operator, value, args)).toThrow(FilterValueError);
    }
  });
});

describe('software projection join and fields', () => {
  it('joins one aggregated row per device under its alias', () => {
    const out = render(softwareProjection.lateral({ name: 'Browser', vendor: 'Example Corp' }));
    expect(out.sql).toMatch(/^LEFT JOIN LATERAL \(/);
    expect(out.sql).toContain(`) ${SOFTWARE_PROJECTION_ALIAS} ON true`);
    expect(out.sql).toContain('si.device_id = "devices"."id"');
    expect(out.params).toEqual(expect.arrayContaining(['Browser', 'Example Corp']));
  });

  it('selects installed, versions and lastSeen, and sorts by the highest version', () => {
    expect(Object.keys(softwareProjection.select).sort()).toEqual(['installed', 'lastSeen', 'versions']);
    expect(render(softwareProjection.sortKeys!['software.app.version']!).sql).toBe(`${SOFTWARE_PROJECTION_ALIAS}.version_key`);
  });
});
