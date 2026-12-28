import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DEVICE_LIST_PROJECTION_SORT_KEYS } from '@breeze/shared';

vi.mock('../../../db', () => ({ db: {} }));

import { DEVICE_LIST_PROJECTIONS } from './index';
import { compileDeviceListProjections } from './compile';
import {
  MANAGEMENT_POSTURE_PROJECTION_ALIAS,
  managementPostureProjection,
  postureEntrySql,
} from './managementPosture';
import { FilterValueError } from '../../filterEngine';
import { MANAGEMENT_POSTURE_CATEGORIES } from '../../../routes/agents/schemas';

const dialect = new PgDialect();
const render = (part: Parameters<PgDialect['sqlToQuery']>[0]) => dialect.sqlToQuery(part);

const detected = managementPostureProjection.filterFields!['managementPosture.detected']!;
const scannedAt = managementPostureProjection.filterFields!['managementPosture.scannedAt']!;
const args = { category: 'rmm', product: 'Example RMM' } as const;

describe('managementPosture projection registration', () => {
  it('is registered under its own name with its three sort keys shared', () => {
    expect(DEVICE_LIST_PROJECTIONS.managementPosture).toBe(managementPostureProjection);
    for (const key of ['managementPosture.status', 'managementPosture.version', 'managementPosture.scannedAt']) {
      expect(DEVICE_LIST_PROJECTION_SORT_KEYS as readonly string[]).toContain(key);
      expect(Object.keys(managementPostureProjection.sortKeys ?? {})).toContain(key);
      expect(managementPostureProjection.sortKeyTypes?.[key], key).toBeDefined();
    }
  });

  it('declares both filter fields device-reported (the agent reports the scan and its collectedAt)', () => {
    expect(detected.deviceReported).toBe(true);
    expect(scannedAt.deviceReported).toBe(true);
    const compiled = compileDeviceListProjections([{ name: 'managementPosture', args }]);
    expect([...compiled.deviceReportedFields].sort()).toEqual(['managementPosture.detected', 'managementPosture.scannedAt']);
    // No arg names anything the caller could be refused: no extra read.
    expect(compiled.argChecks).toEqual([]);
  });
});

describe('managementPosture projection args', () => {
  const parse = (value: unknown) => managementPostureProjection.argsSchema.safeParse(value);

  it('takes every ingest category, an optional product and an optional status', () => {
    expect(parse({ category: 'rmm' }).success).toBe(true);
    for (const category of MANAGEMENT_POSTURE_CATEGORIES) expect(parse({ category, product: 'A' }).success, category).toBe(true);
    for (const status of ['active', 'installed', 'unknown']) expect(parse({ ...args, status }).success, status).toBe(true);
  });

  it('refuses an unknown category or status, an empty or over-long product, and unknown keys', () => {
    for (const value of [
      undefined, {}, { product: 'A' }, { category: 'nope', product: 'A' }, { category: 'rmm', product: '' },
      { category: 'rmm', product: 'x'.repeat(256) }, { ...args, status: 'gone' }, { ...args, version: '1' }, { ...args, product: 3 },
    ]) {
      expect(parse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it('a bad args value is a 400 at the include entry', () => {
    expect(() => compileDeviceListProjections([{ name: 'managementPosture', args: { category: 'nope', product: 'A' } }]))
      .toThrow(expect.objectContaining({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['include', 0, 'args'] } }));
  });
});

describe('managementPosture projection SQL', () => {
  it('reads only the outer device row: no FROM in the lateral, no table in the shared filter read', () => {
    const lateral = render(managementPostureProjection.lateral(args)).sql;
    expect(lateral).toMatch(new RegExp(`^LEFT JOIN LATERAL \\(\\s*SELECT .* AS entry, .* AS scanned_at\\s*\\) ${MANAGEMENT_POSTURE_PROJECTION_ALIAS} ON true$`, 's'));
    expect(lateral).not.toMatch(/\bFROM\b/);
    const { filterReads } = compileDeviceListProjections([{ name: 'managementPosture', args }]);
    expect([...filterReads.keys()].sort()).toEqual(['managementPosture.detected', 'managementPosture.scannedAt']);
    expect(new Set(filterReads.values()).size).toBe(1);
    const read = render([...filterReads.values()][0]!).sql;
    expect(read).toMatch(/OFFSET 0\s*\) list_filter_management_posture ON true$/);
    // The stored scan is named once, below two levels the planner keeps apart, and no table is read.
    expect(read.match(/management_posture"/g)).toHaveLength(1);
    expect(read).toContain(`FROM (SELECT "devices"."management_posture" || '{}'::jsonb AS posture OFFSET 0) stored`);
    expect(read.match(/\bFROM\b/g)).toHaveLength(1);
    for (const leaf of [
      detected.compile('equals', true, args), detected.compile('notEquals', true, args),
      scannedAt.compile('withinLast', { amount: 7, unit: 'days' }, args), scannedAt.compile('isNull', undefined, args),
    ]) {
      const out = render(leaf).sql;
      expect(out).not.toMatch(/\bFROM\b/);
      expect(out).not.toContain(MANAGEMENT_POSTURE_PROJECTION_ALIAS);
      expect(out).not.toMatch(/"devices"|jsonb/);
      expect(out).toMatch(/^\(list_filter_management_posture\.(entry|scanned_at) /);
    }
  });

  it('binds category, product and status as parameters, never as SQL text', () => {
    const out = render(postureEntrySql({ category: 'remoteAccess', product: "x' OR 1=1 --", status: 'installed' }));
    expect(out.params).toEqual(expect.arrayContaining(['remoteAccess', "x' OR 1=1 --", 'installed']));
    expect(out.sql).not.toContain("x' OR");
    // With a status: the one entry of that status; without: active, then installed, then any.
    expect(out.sql.match(/jsonb_path_query_first/g)).toHaveLength(1);
    expect(render(postureEntrySql(args)).sql.match(/jsonb_path_query_first/g)).toHaveLength(3);
  });

  it('matches in strict, silent jsonpath mode: no unwrapping, and odd stored entries match nothing instead of raising', () => {
    const out = render(postureEntrySql(args));
    for (const path of out.params.filter((p): p is string => typeof p === 'string' && p.includes('$[*]'))) {
      expect(path.startsWith('strict ')).toBe(true);
    }
    expect(out.sql.match(/::jsonpath, jsonb_build_object\([^)]*\), true\)/g)).toHaveLength(3);
  });

  it('without a product it matches any product of the category, in the same status order', () => {
    const any = render(postureEntrySql({ category: 'backup' }));
    expect(any.params.filter((p) => typeof p === 'string' && p.includes('$[*]'))).toEqual([
      'strict $[*] ? (@.status == "active")', 'strict $[*] ? (@.status == "installed")', 'strict $[*]',
    ]);
    const one = render(postureEntrySql({ category: 'backup', status: 'installed' }));
    expect(one.params).toEqual(expect.arrayContaining(['strict $[*] ? (@.status == $s)', 'installed']));
  });

  it('the status sort is the rank (active, installed, unknown, then any other), not the status text', () => {
    const out = render(managementPostureProjection.sortKeys!['managementPosture.status']!);
    expect(out.sql).toMatch(/WHEN \$\d+ THEN \$\d+::int WHEN \$\d+ THEN \$\d+::int WHEN \$\d+ THEN \$\d+::int ELSE /);
    expect(out.sql).toMatch(/ELSE \$\d+::int END\) END\)$/);
    expect(out.params).toEqual(['active', 0, 'installed', 1, 'unknown', 2, 3]);
  });

  it('detected equals true / notEquals false is "has an entry"; the other two are "has none"', () => {
    expect(render(detected.compile('equals', true, args)).sql).toMatch(/IS NOT NULL\)$/);
    expect(render(detected.compile('notEquals', false, args)).sql).toMatch(/IS NOT NULL\)$/);
    expect(render(detected.compile('equals', false, args)).sql).toMatch(/[^T] NULL\)$/);
    expect(render(detected.compile('notEquals', true, args)).sql).toMatch(/[^T] NULL\)$/);
  });

  it('refuses operators and values the fields do not take', () => {
    const refusals: Array<() => unknown> = [
      () => detected.compile('greaterThan', true, args),
      () => detected.compile('equals', 'true', args),
      () => detected.compile('in', [true], args),
      () => scannedAt.compile('equals', '2026-12-01', args),
      () => scannedAt.compile('before', 'not a date', args),
      () => scannedAt.compile('before', '1', args),
      () => scannedAt.compile('before', '2026-12-01T10:00:00', args),
      () => scannedAt.compile('after', 'December 1, 2026', args),
      () => scannedAt.compile('after', '10000-01-01', args),
      () => scannedAt.compile('withinLast', { amount: 0, unit: 'days' }, args),
      () => scannedAt.compile('withinLast', { amount: 7, unit: 'years' }, args),
      () => scannedAt.compile('notWithinLast', { amount: 36_501, unit: 'days' }, args),
    ];
    for (const refuse of refusals) expect(refuse).toThrow(FilterValueError);
  });

  it('an unparseable collectedAt reads as never scanned, never as an error', () => {
    expect(render(managementPostureProjection.filterRead!(args)).sql).toContain(`pg_input_is_valid((stored.posture->>'collectedAt'), 'timestamptz')`);
    expect(render(managementPostureProjection.lateral(args)).sql)
      .toContain(`pg_input_is_valid(("devices"."management_posture"->>'collectedAt'), 'timestamptz')`);
    for (const value of ['2026-12-01', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00.250+02:00']) {
      expect(() => scannedAt.compile('before', value, args), value).not.toThrow();
    }
  });
});
