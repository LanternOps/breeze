import { describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DEVICE_LIST_PROJECTION_SORT_KEYS } from '@breeze/shared';

vi.mock('../../../db', () => ({ db: {} }));

import { FilterValueError } from '../../filterEngine';
import { PATCH_PROJECTION_ALIAS, PATCH_PROJECTION_EMPTY, PATCH_SORT_KEY_TYPES, patchProjection } from './patch';

const dialect = new PgDialect();
const render = (query: SQL) => dialect.sqlToQuery(query);
const RING = '44444444-4444-4444-8444-444444444444';
const fields = patchProjection.filterFields!;

const COUNT_FIELDS = [
  'patch.pending', 'patch.approved', 'patch.awaitingApproval', 'patch.failed',
  'patch.critical', 'patch.important', 'patch.os', 'patch.thirdParty', 'patch.staleImages',
];
const TIME_FIELDS = ['patch.lastInstalledAt', 'patch.lastScannedAt', 'patch.lastActivity'];
const PATCH = '55555555-5555-4555-8555-555555555555';

/** Every leaf the projection can compile, with a value it takes. */
function everyLeaf(args: unknown): Array<[string, SQL]> {
  const leaves: Array<[string, SQL]> = [];
  for (const field of COUNT_FIELDS) {
    for (const operator of ['equals', 'notEquals', 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals']) {
      for (const value of [0, 3]) leaves.push([`${field} ${operator} ${value}`, fields[field]!.compile(operator, value, args)]);
    }
  }
  for (const operator of ['equals', 'notEquals']) {
    for (const value of [true, false]) leaves.push([`patch.compliant ${operator} ${value}`, fields['patch.compliant']!.compile(operator, value, args)]);
  }
  for (const operator of ['isNull', 'isNotNull']) {
    leaves.push([`patch.compliant ${operator}`, fields['patch.compliant']!.compile(operator, null, args)]);
  }
  for (const field of TIME_FIELDS) {
    leaves.push([`${field} before`, fields[field]!.compile('before', '2026-12-01T00:00:00Z', args)]);
    leaves.push([`${field} after`, fields[field]!.compile('after', '2026-12-01', args)]);
    leaves.push([`${field} withinLast`, fields[field]!.compile('withinLast', { amount: 7, unit: 'days' }, args)]);
    leaves.push([`${field} notWithinLast`, fields[field]!.compile('notWithinLast', { amount: 2, unit: 'weeks' }, args)]);
    leaves.push([`${field} isNull`, fields[field]!.compile('isNull', null, args)]);
    leaves.push([`${field} isNotNull`, fields[field]!.compile('isNotNull', null, args)]);
  }
  return leaves;
}

describe('patch projection: the lateral', () => {
  it('is one aggregate with no GROUP BY, and every device_patches read is pinned to the device and its organization', () => {
    for (const args of [{}, { ringId: RING }]) {
      const { sql } = render(patchProjection.lateral(args));
      expect(sql).toMatch(/^LEFT JOIN LATERAL \(/);
      expect(sql).toMatch(new RegExp(`\\) ${PATCH_PROJECTION_ALIAS} ON true$`));
      expect(sql).not.toMatch(/GROUP BY/i);
      const reads = sql.match(/"device_patches" dp\b/g) ?? [];
      const pinned = sql.match(/dp\.device_id = "devices"\."id" AND dp\.org_id IS NOT DISTINCT FROM "devices"\."org_id"/g) ?? [];
      expect(reads.length).toBeGreaterThan(0);
      expect(pinned.length).toBe(reads.length);
      const workloads = sql.match(/"device_workloads" dw\b/g) ?? [];
      expect((sql.match(/dw\.device_id = "devices"\."id" AND dw\.org_id IS NOT DISTINCT FROM "devices"\."org_id"/g) ?? []).length).toBe(workloads.length);
    }
  });

  it('with a ring, counts only that ring\'s exact approvals and reads no container images', () => {
    const { sql, params } = render(patchProjection.lateral({ ringId: RING }));
    expect(params).toContain(RING);
    expect(sql).toMatch(/pa\.ring_id = \$\d+::uuid/);
    expect(sql).not.toMatch(/"device_workloads"/);
    const unscoped = render(patchProjection.lateral({}));
    expect(unscoped.params).not.toContain(RING);
    expect(unscoped.sql).toMatch(/"device_workloads" dw/);
  });

  it('selects exactly the documented fields, and its empty value has every one of them', () => {
    const keys = ['pending', 'approved', 'awaitingApproval', 'failed', 'critical', 'important', 'os', 'thirdParty',
      'staleImages', 'compliant', 'installable', 'lastInstalledAt', 'lastScannedAt', 'lastActivity'];
    expect(Object.keys(patchProjection.select).sort()).toEqual([...keys].sort());
    expect(Object.keys(PATCH_PROJECTION_EMPTY).sort()).toEqual([...keys].sort());
    expect(PATCH_PROJECTION_EMPTY).toMatchObject({ pending: 0, failed: 0, staleImages: 0, compliant: null, installable: false, lastActivity: null });
  });

  it('declares every patch sort key the shared whitelist lists, each with a SQL type', () => {
    const shared = DEVICE_LIST_PROJECTION_SORT_KEYS.filter((key) => key.startsWith('patch.'));
    expect(Object.keys(patchProjection.candidateSortKeys!).sort()).toEqual([...shared].sort());
    expect(patchProjection.sortKeys).toBeUndefined();
    expect(Object.keys(PATCH_SORT_KEY_TYPES).sort()).toEqual([...shared].sort());
    expect(PATCH_SORT_KEY_TYPES).toMatchObject({
      'patch.attention': 'bigint', 'patch.pending': 'integer', 'patch.staleImages': 'integer',
      'patch.lastActivity': 'timestamp', 'patch.lastInstalledAt': 'timestamp', 'patch.lastScannedAt': 'timestamp',
    });
  });
});

describe('patch projection: sort values', () => {
  const values = Object.entries(patchProjection.candidateSortKeys!);

  it('each reads the matching devices only, never the listed device or the projection\'s lateral', () => {
    for (const args of [{}, { ringId: RING }]) {
      for (const [key, value] of values) {
        const { sql } = render(value(args));
        expect(sql, key).toMatch(/^SELECT [ck]\.id, .* AS sort_value/s);
        expect(sql, key).toContain('FROM list_candidates c');
        expect(sql, key).not.toContain('"devices"');
        expect(sql, key).not.toContain(PATCH_PROJECTION_ALIAS);
      }
    }
  });

  it('pins every device_patches and device_workloads read to one device and its organization', () => {
    for (const args of [{}, { ringId: RING }]) {
      for (const [key, value] of values) {
        const { sql } = render(value(args));
        if (key !== 'patch.staleImages') expect(sql, key).toContain('"device_patches" dp');
        expect((sql.match(/dp\.device_id = [ck]\.id AND dp\.org_id IS NOT DISTINCT FROM [ck]\.org_id/g) ?? []).length, key)
          .toBe((sql.match(/"device_patches" dp\b/g) ?? []).length);
        expect((sql.match(/dw\.device_id = [ck]\.id AND dw\.org_id IS NOT DISTINCT FROM [ck]\.org_id/g) ?? []).length, key)
          .toBe((sql.match(/"device_workloads" dw\b/g) ?? []).length);
      }
    }
  });

  it('reads install attempts, approvals, the catalog and images only for a key that orders by them', () => {
    const reads = (table: string) => values.filter(([, value]) => render(value({})).sql.includes(`"${table}"`)).map(([key]) => key).sort();
    expect(reads('patch_job_results')).toEqual(['patch.approved', 'patch.awaitingApproval', 'patch.failed']);
    expect(reads('device_commands')).toEqual(['patch.approved', 'patch.awaitingApproval', 'patch.failed']);
    expect(reads('patch_approvals')).toEqual(['patch.approved', 'patch.awaitingApproval']);
    expect(reads('patches')).toEqual(['patch.attention', 'patch.critical', 'patch.os', 'patch.thirdParty']);
    expect(reads('device_workloads')).toEqual(['patch.attention', 'patch.staleImages']);
  });

  it('with a ring, scopes every key to it, and images are 0 on every device', () => {
    for (const [key, value] of values) {
      const { sql, params } = render(value({ ringId: RING }));
      if (key === 'patch.staleImages') expect(sql).toBe('SELECT c.id, 0 AS sort_value FROM list_candidates c');
      else expect(params, key).toContain(RING);
      expect(sql, key).not.toContain('"device_workloads"');
      expect(render(value({})).params, key).not.toContain(RING);
    }
  });
});

describe('patch projection: filter fields', () => {
  it('marks every field device-reported except the last scan, which the server stamps', () => {
    const reported = Object.entries(fields).filter(([, f]) => f.deviceReported).map(([name]) => name).sort();
    const all = [...COUNT_FIELDS, 'patch.compliant', 'patch.missing', ...TIME_FIELDS];
    expect(Object.keys(fields).sort()).toEqual([...all].sort());
    expect(reported).toEqual(all.filter((f) => f !== 'patch.lastScannedAt').sort());
  });

  it('each leaf is self-contained: it never reads the lateral\'s alias', () => {
    for (const [name, leaf] of everyLeaf({})) expect(render(leaf).sql, name).not.toContain(PATCH_PROJECTION_ALIAS);
  });

  it('binds the ring into every leaf when set, and into none without it', () => {
    for (const [name, leaf] of everyLeaf({ ringId: RING })) {
      if (name.startsWith('patch.staleImages')) continue; // images are 0 under a ring: no rows to scope
      const { sql, params } = render(leaf);
      if (sql === 'TRUE' || sql === 'FALSE') continue; // ">= 0" and "< 0" hold or fail for every device
      expect(params, name).toContain(RING);
    }
    for (const [name, leaf] of everyLeaf({})) expect(render(leaf).params, name).not.toContain(RING);
  });

  it('compiles "more than 0" to EXISTS, "equals 0" to NOT EXISTS, and ">= 0" to TRUE', () => {
    expect(render(fields['patch.pending']!.compile('greaterThanOrEquals', 0, {})).sql).toBe('TRUE');
    expect(render(fields['patch.pending']!.compile('lessThan', 0, {})).sql).toBe('FALSE');
    const gt0 = render(fields['patch.failed']!.compile('greaterThan', 0, {})).sql;
    const eq0 = render(fields['patch.failed']!.compile('equals', 0, {})).sql;
    expect(gt0).toMatch(/^EXISTS \(/);
    expect(eq0).toMatch(/^NOT EXISTS \(/);
    expect(render(fields['patch.critical']!.compile('greaterThan', 2, {})).sql).toMatch(/^\(SELECT count\(\*\)/);
  });

  it('every patch.* leaf reads device_patches pinned to the device and its organization', () => {
    for (const [name, leaf] of everyLeaf({})) {
      const { sql } = render(leaf);
      const reads = sql.match(/"device_patches" dp\b/g) ?? [];
      const pinned = sql.match(/dp\.device_id = "devices"\."id" AND dp\.org_id IS NOT DISTINCT FROM "devices"\."org_id"/g) ?? [];
      expect(pinned.length, name).toBe(reads.length);
    }
  });

  it('reads the catalog row only for a field it decides', () => {
    const catalog = new Set(['patch.critical', 'patch.important', 'patch.os', 'patch.thirdParty']);
    for (const [name, leaf] of everyLeaf({})) {
      const { sql } = render(leaf);
      if (sql === 'TRUE' || sql === 'FALSE') continue;
      expect(sql.includes('JOIN "patches" p'), name).toBe(catalog.has(name.split(' ')[0]!));
    }
  });

  it('compiles a date test to rows that decide it: none is a maximum over the device\'s rows', () => {
    for (const [name, leaf] of everyLeaf({})) {
      if (TIME_FIELDS.some((field) => name.startsWith(field))) expect(render(leaf).sql, name).not.toMatch(/max\(/);
    }
    const before = render(fields['patch.lastScannedAt']!.compile('before', '2026-12-01T00:00:00Z', {})).sql;
    // The device's own scan time decides before a row is read, and is never NULL under the NOT.
    const own = String.raw`coalesce\(\("devices"\."last_patch_scan_at" AT TIME ZONE 'UTC'\)`;
    expect(before).toMatch(new RegExp(
      String.raw`^\(\(${own} IS NOT NULL, false\) OR EXISTS \(.*dp\.last_checked_at IS NOT NULL\)\) AND NOT \(${own} >= .*, false\) OR EXISTS \(.*dp\.last_checked_at >= `, 's'));
    // An install time has nothing to do with the last scan.
    expect(render(fields['patch.lastInstalledAt']!.compile('isNotNull', undefined, {})).sql).not.toContain('last_patch_scan_at');
  });

  it('refuses an operator it does not take, and values that are not its type, with FilterValueError', () => {
    const refused: Array<[string, string, unknown]> = [
      ['patch.failed', 'contains', '1'],
      ['patch.failed', 'in', [1, 2]],
      ['patch.failed', 'greaterThan', -1],
      ['patch.failed', 'greaterThan', 1.5],
      ['patch.failed', 'greaterThan', '3'],
      ['patch.failed', 'equals', null],
      ['patch.failed', 'equals', 2 ** 31],
      ['patch.compliant', 'equals', 'true'],
      ['patch.compliant', 'greaterThan', true],
      ['patch.lastActivity', 'before', 'yesterday'],
      ['patch.lastActivity', 'before', 7],
      ['patch.lastActivity', 'withinLast', { amount: 0, unit: 'days' }],
      ['patch.lastActivity', 'withinLast', { amount: 3, unit: 'fortnights' }],
      ['patch.lastActivity', 'withinLast', '7d'],
      ['patch.lastScannedAt', 'equals', '2026-12-01'],
      // Values the database could not represent are refused here, naming the field.
      ['patch.lastActivity', 'withinLast', { amount: 100_000, unit: 'months' }],
      ['patch.lastActivity', 'notWithinLast', { amount: 6_000, unit: 'weeks' }],
      ['patch.lastActivity', 'before', '-005000-01-01T00:00:00Z'],
      ['patch.lastActivity', 'after', '+100000-01-01T00:00:00Z'],
    ];
    for (const [field, operator, value] of [
      ['patch.lastActivity', 'withinLast', { amount: 1_200, unit: 'months' }],
      ['patch.lastActivity', 'withinLast', { amount: 100_000, unit: 'minutes' }],
      ['patch.lastActivity', 'before', '1999-01-01'],
    ] as Array<[string, string, unknown]>) {
      expect(() => fields[field]!.compile(operator, value, {}), `${field} ${operator} ${JSON.stringify(value)}`).not.toThrow();
    }
    for (const [field, operator, value] of refused) {
      expect(() => fields[field]!.compile(operator, value, {}), `${field} ${operator} ${JSON.stringify(value)}`).toThrow(FilterValueError);
    }
  });
});

describe('patch projection: devices missing one patch', () => {
  const missing = (operator: string, value: unknown, args: unknown = {}) => fields['patch.missing']!.compile(operator, value, args);

  it('is a row of the listed device, in its organization, that is outstanding for that patch', () => {
    const { sql, params } = render(missing('equals', PATCH));
    expect(sql).toMatch(/^EXISTS \(SELECT 1 FROM "device_patches" dp WHERE /);
    expect(sql).toContain('dp.device_id = "devices"."id" AND dp.org_id IS NOT DISTINCT FROM "devices"."org_id"');
    expect(sql).toContain("dp.status IN ('pending')");
    expect(sql).toMatch(/dp\.patch_id = \$\d+::uuid/);
    expect(params).toEqual([PATCH]);
    expect(sql).not.toContain(PATCH_PROJECTION_ALIAS);
  });

  it('does not depend on the ring, as the number of devices behind a patch does not', () => {
    expect(render(missing('equals', PATCH, { ringId: RING }))).toEqual(render(missing('equals', PATCH)));
  });

  it('takes "equals" one patch id and refuses everything else', () => {
    const refused: Array<[string, unknown]> = [
      ['notEquals', PATCH], ['in', [PATCH]], ['isNull', null], ['contains', PATCH],
      ['equals', 'KB5034441'], ['equals', ''], ['equals', null], ['equals', undefined], ['equals', [PATCH]],
      ['equals', 7], ['equals', true], ['equals', `${PATCH}' OR true`], ['equals', { id: PATCH }],
    ];
    for (const [operator, value] of refused) {
      expect(() => missing(operator, value), `${operator} ${JSON.stringify(value)}`).toThrow(FilterValueError);
    }
  });
});

describe('patch projection: args', () => {
  it('takes an optional ring id and nothing else', () => {
    const schema = patchProjection.argsSchema;
    expect(schema.safeParse(undefined)).toMatchObject({ success: true, data: {} });
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ ringId: RING }).success).toBe(true);
    expect(schema.safeParse({ ringId: 'ring-1' }).success).toBe(false);
    expect(schema.safeParse({ ringId: RING, orgId: RING }).success).toBe(false);
  });

  it('checks the ring in the first read only when one is named', () => {
    expect(patchProjection.verifyArgs!({})).toBeUndefined();
    expect(typeof patchProjection.verifyArgs!({ ringId: RING })).toBe('function');
  });
});
