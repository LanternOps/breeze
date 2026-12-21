import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SOFTWARE_REMOVAL_TARGET_STATUSES } from '@breeze/shared';

vi.mock('../../../db', () => ({ db: {} }));

import { DEVICE_LIST_PROJECTIONS } from './index';
import { SOFTWARE_REMOVAL_PROJECTION_ALIAS, softwareRemovalProjection } from './softwareRemoval';
import { FilterValueError } from '../../filterEngine';

const dialect = new PgDialect();
const render = (part: Parameters<PgDialect['sqlToQuery']>[0]) => dialect.sqlToQuery(part);
const statusField = softwareRemovalProjection.filterFields!['softwareRemoval.status']!;
const args = { name: 'Browser', vendor: 'Example Corp' };

describe('softwareRemoval registry and args', () => {
  it('is registered under its own name, beside software', () => {
    expect(DEVICE_LIST_PROJECTIONS.softwareRemoval).toBe(softwareRemovalProjection);
    const names = Object.keys(DEVICE_LIST_PROJECTIONS);
    expect(names.indexOf('softwareRemoval')).toBe(names.indexOf('software') + 1);
  });

  it('takes a trimmed-non-empty name and an optional vendor, strictly', () => {
    const parse = (a: unknown) => softwareRemovalProjection.argsSchema.safeParse(a);
    expect(parse({ name: 'Browser' }).success).toBe(true);
    expect(parse({ name: 'Browser', vendor: '' }).success).toBe(true);
    for (const bad of [undefined, {}, { name: '' }, { name: '  ' }, { name: 'x'.repeat(501) }, { name: 'A', vendor: 'v'.repeat(201) }, { name: 'A', extra: 1 }]) {
      expect(parse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('softwareRemoval lateral', () => {
  it('returns the latest target state of the title per device', () => {
    const out = render(softwareRemovalProjection.lateral(args));
    expect(out.sql).toContain('LEFT JOIN LATERAL');
    expect(out.sql).toContain('"software_removal_run_targets"');
    expect(out.sql).toContain('"software_removal_runs"');
    expect(out.sql).toContain('r.org_id = t.org_id');
    expect(out.sql).toContain('t.target_device_uuid = "devices"."id"');
    expect(out.sql).toContain('lower(r.software_name) = lower($');
    expect(out.sql).toContain(`lower(coalesce(r.vendor, '')) = lower($`);
    expect(out.sql).toMatch(/ORDER BY r\.created_at DESC, r\.id DESC\s+LIMIT 1/);
    expect(out.sql).toContain(SOFTWARE_REMOVAL_PROJECTION_ALIAS);
    expect(out.params).toEqual(expect.arrayContaining(['Browser', 'Example Corp']));
  });

  it('an absent vendor adds no vendor test', () => {
    expect(render(softwareRemovalProjection.lateral({ name: 'Browser' })).sql).not.toContain('vendor');
  });

  it('empty value is all null', () => {
    expect(softwareRemovalProjection.empty).toEqual({ status: null, runId: null, reason: null, completedAt: null });
    expect(Object.keys(softwareRemovalProjection.select).sort()).toEqual(['completedAt', 'reason', 'runId', 'status']);
  });
});

describe('softwareRemoval filter', () => {
  it('is server-recorded, not device-reported', () => {
    expect(statusField.deviceReported).toBe(false);
  });

  it('compiles equals, notEquals, in, notIn and isNull self-contained on devices', () => {
    for (const [op, value] of [['equals', 'failed'], ['notEquals', 'failed'], ['in', ['failed', 'expired']], ['notIn', ['removed']]] as const) {
      const out = render(statusField.compile(op, value, args));
      expect(out.sql, op).toContain('"software_removal_run_targets"');
      expect(out.sql, op).toContain('t.target_device_uuid = "devices"."id"');
      expect(out.sql, op).toMatch(/ORDER BY r\.created_at DESC, r\.id DESC\s+LIMIT 1/);
      expect(out.sql, op).not.toContain(SOFTWARE_REMOVAL_PROJECTION_ALIAS);
    }
    expect(render(statusField.compile('equals', 'failed', args)).params).toContain('failed');
    expect(render(statusField.compile('isNull', undefined, args)).sql).toContain('IS NULL');
    expect(render(statusField.compile('isNotNull', undefined, args)).sql).toContain('IS NOT NULL');
  });

  it('every known status is accepted; a bad value or operator throws', () => {
    for (const s of SOFTWARE_REMOVAL_TARGET_STATUSES) expect(() => statusField.compile('equals', s, args)).not.toThrow();
    expect(() => statusField.compile('equals', 'bogus', args)).toThrow(FilterValueError);
    expect(() => statusField.compile('in', ['failed', 'bogus'], args)).toThrow(FilterValueError);
    expect(() => statusField.compile('in', [], args)).toThrow(FilterValueError);
    expect(() => statusField.compile('contains', 'fail', args)).toThrow(FilterValueError);
  });
});

describe('softwareRemoval RLS context', () => {
  it('reads under the request context: no system-context import, only the two tables plus devices', () => {
    const source = readFileSync(new URL('./softwareRemoval.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/import[^;]*withSystemDbAccessContext/);
    expect(source).not.toMatch(/withSystemDbAccessContext\(/);
    const out = render(softwareRemovalProjection.lateral(args)).sql;
    const tables = [...out.matchAll(/(?:FROM|JOIN) "([a-z_]+)"/g)].map((m) => m[1]).sort();
    expect(tables).toEqual(['software_removal_run_targets', 'software_removal_runs']);
  });
});
