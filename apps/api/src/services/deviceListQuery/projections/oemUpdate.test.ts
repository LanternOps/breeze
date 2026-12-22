import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DEVICE_LIST_PROJECTION_SORT_KEYS, OEM_DISPLAY_STATES } from '@breeze/shared';

vi.mock('../../../db', () => ({ db: {} }));

import { FilterValueError } from '../../filterEngine';
import { compileDeviceListProjections } from './compile';
import { DEVICE_LIST_PROJECTIONS } from './index';
import { OEM_UPDATE_PROJECTION_ALIAS, oemUpdateProjection } from './oemUpdate';

const dialect = new PgDialect();
const render = (query: SQL) => dialect.sqlToQuery(query);

const parse = (args: unknown = {}) => oemUpdateProjection.argsSchema.parse(args);
const compileLeaf = (field: string, operator: string, value: unknown, args: unknown = parse()) =>
  render(oemUpdateProjection.filterFields![field]!.compile(operator, value, args));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('oemUpdate projection', () => {
  it('is registered under its name', () => {
    expect(DEVICE_LIST_PROJECTIONS.oemUpdate).toBe(oemUpdateProjection);
    expect(oemUpdateProjection.name).toBe('oemUpdate');
  });

  it('takes no request args, and reads its clock and gates once, when the args are parsed', () => {
    expect(oemUpdateProjection.argsSchema.safeParse(undefined).success).toBe(true);
    expect(oemUpdateProjection.argsSchema.safeParse({ ringId: 'x' }).success).toBe(false);
    vi.useFakeTimers({ now: new Date('2026-12-15T10:00:00.000Z') });
    const args = parse();
    vi.setSystemTime(new Date('2026-12-16T10:00:00.000Z'));
    // The lateral, the filter and the sort of one request evaluate the state at the same instant.
    expect(render(oemUpdateProjection.lateral(args)).params).toContain('2026-12-15T10:00:00.000Z');
    expect(render(oemUpdateProjection.filterRead!(args)).params).toContain('2026-12-15T10:00:00.000Z');
    expect(compileLeaf('oemUpdate.lastAttemptAt', 'withinLast', { amount: 7, unit: 'days' }, args).params).toContain('2026-12-15T10:00:00.000Z');
    expect(render(oemUpdateProjection.candidateSortKeys!['oemUpdate.state']!(args)).params).toContain('2026-12-15T10:00:00.000Z');
  });

  it('reads the listed device\'s status and trusted policy side, pinned to its organization', () => {
    vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', 'true');
    const { sql } = render(oemUpdateProjection.lateral(parse()));
    expect(sql).toMatch(/^LEFT JOIN LATERAL \(/);
    expect(sql).toMatch(new RegExp(`\\) ${OEM_UPDATE_PROJECTION_ALIAS} ON true$`));
    expect(sql).toContain('"device_oem_update_status"."device_id" = "devices"."id"');
    expect(sql).toContain('"device_oem_update_status"."org_id" = "devices"."org_id"');
    expect(sql).toContain('"device_oem_policy_side"."device_id" = "devices"."id"');
    expect(sql).toContain('"device_oem_policy_side"."org_id" = "devices"."org_id"');
    expect(sql).toContain('"device_oem_policy_side"."gates_fingerprint" = ');
    // One row per device: no aggregate, no grouping.
    expect(sql).not.toMatch(/GROUP BY|count\(/i);
  });

  it('with the flag off the policy side never joins and nothing is pending', () => {
    vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', 'false');
    const { sql } = render(oemUpdateProjection.lateral(parse()));
    expect(sql).toMatch(/"device_oem_policy_side"\."device_id" = "devices"\."id" and false/);
    expect(sql).not.toContain('gates_fingerprint');
    expect(sql).toMatch(/false AND "device_oem_policy_side"\."device_id" IS NULL/);
  });

  it('selects the fleet row\'s fields, and its empty value has each of them', () => {
    const keys = ['state', 'lane', 'lastOutcome', 'lastAttemptAt', 'lastSuccessAt', 'rebootPendingSince', 'scheduleNotHandedBack', 'pendingRefresh'];
    expect(Object.keys(oemUpdateProjection.select)).toEqual(keys);
    expect(Object.keys(oemUpdateProjection.empty)).toEqual(keys);
    expect(oemUpdateProjection.empty).toEqual({
      state: 'not_managed', lane: null, lastOutcome: null, lastAttemptAt: null, lastSuccessAt: null,
      rebootPendingSince: null, scheduleNotHandedBack: false, pendingRefresh: false,
    });
    // timestamptz columns are written in UTC whatever the session's zone.
    expect(render(oemUpdateProjection.select.lastAttemptAt!).sql).toMatch(/^to_char\(.* AT TIME ZONE 'UTC', /);
  });

  it('declares the shared oemUpdate sort keys, each read over the candidates and typed for the class union', () => {
    const shared = DEVICE_LIST_PROJECTION_SORT_KEYS.filter((key) => key.startsWith('oemUpdate.'));
    expect(shared).toEqual(['oemUpdate.state', 'oemUpdate.lane', 'oemUpdate.lastAttemptAt', 'oemUpdate.lastSuccessAt']);
    expect(Object.keys(oemUpdateProjection.candidateSortKeys!)).toEqual(shared);
    expect(oemUpdateProjection.sortKeys).toBeUndefined();
    expect(oemUpdateProjection.sortKeyTypes).toEqual({
      'oemUpdate.state': 'integer', 'oemUpdate.lane': 'text',
      'oemUpdate.lastAttemptAt': 'timestamptz', 'oemUpdate.lastSuccessAt': 'timestamptz',
    });
    for (const key of shared) {
      const { sql } = render(oemUpdateProjection.candidateSortKeys![key]!(parse()));
      expect(sql, key).toMatch(/^SELECT c\.id, .* AS sort_value FROM list_candidates c /s);
      // One pass over the candidates: joined, never a correlated read per candidate.
      expect(sql, key).not.toMatch(/LATERAL|EXISTS|\(SELECT/i);
      expect(sql, key).toContain('"device_oem_update_status"."device_id" = c.id');
    }
    // The state orders as the fleet tab lists the states.
    const { params } = render(oemUpdateProjection.candidateSortKeys!['oemUpdate.state']!(parse()));
    expect(params.slice(0, OEM_DISPLAY_STATES.length)).toEqual([...OEM_DISPLAY_STATES]);
    // A date key reads the status row only.
    expect(render(oemUpdateProjection.candidateSortKeys!['oemUpdate.lastAttemptAt']!(parse())).sql).not.toContain('device_oem_policy_side');
  });

  it('declares which filter fields devices report', () => {
    const reported = Object.fromEntries(Object.entries(oemUpdateProjection.filterFields!).map(([field, def]) => [field, def.deviceReported]));
    expect(reported).toEqual({
      'oemUpdate.state': true,
      'oemUpdate.lane': true,
      // Stamped by the server when it sends a run.
      'oemUpdate.lastAttemptAt': false,
      'oemUpdate.lastSuccessAt': true,
    });
    const compiled = compileDeviceListProjections([{ name: 'oemUpdate' }]);
    expect([...compiled.deviceReportedFields].sort()).toEqual(['oemUpdate.lane', 'oemUpdate.lastSuccessAt', 'oemUpdate.state']);
  });

  it('the filter fields share one read of the listed device\'s two rows, pinned to its organization', () => {
    vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', 'true');
    const { filterReads } = compileDeviceListProjections([{ name: 'oemUpdate' }]);
    expect([...filterReads.keys()]).toEqual(Object.keys(oemUpdateProjection.filterFields!));
    expect(new Set(filterReads.values()).size).toBe(1);
    const { sql } = render([...filterReads.values()][0]!);
    expect(sql).toMatch(/^LEFT JOIN LATERAL \(/);
    expect(sql).toMatch(/OFFSET 0\s+\) list_filter_oem_update ON true$/);
    for (const table of ['device_oem_update_status', 'device_oem_policy_side']) {
      expect(sql.match(new RegExp(`LEFT JOIN "${table}"`, 'g')), table).toHaveLength(1);
      expect(sql, table).toContain(`"${table}"."device_id" = "devices"."id"`);
      expect(sql, table).toContain(`"${table}"."org_id" = "devices"."org_id"`);
    }
    expect(sql).toContain('"device_oem_policy_side"."gates_fingerprint" = ');
  });

  it('a condition reads nothing itself: it tests a column of the shared read, and is never NULL', () => {
    for (const [field, operator, value] of [
      ['oemUpdate.state', 'equals', 'failing'], ['oemUpdate.state', 'notEquals', 'up_to_date'],
      ['oemUpdate.state', 'in', ['overdue', 'failing']], ['oemUpdate.state', 'notIn', ['not_managed']],
      ['oemUpdate.lane', 'equals', 'dell'], ['oemUpdate.lane', 'isNull', undefined], ['oemUpdate.lane', 'in', ['hp', 'lenovo']],
      ['oemUpdate.lastAttemptAt', 'withinLast', { amount: 7, unit: 'days' }], ['oemUpdate.lastSuccessAt', 'before', '2026-12-01'],
      ['oemUpdate.lastSuccessAt', 'isNull', undefined], ['oemUpdate.lastAttemptAt', 'notWithinLast', { amount: 2, unit: 'weeks' }],
    ] as const) {
      const { sql } = compileLeaf(field, operator, value);
      const column = field.split('.')[1]!.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
      const name = `${field} ${operator}`;
      expect(sql, name).toMatch(operator === 'isNull'
        ? new RegExp(`^\\(list_filter_oem_update\\.${column} IS NULL\\)$`)
        : new RegExp(`^\\(\\(list_filter_oem_update\\.${column} .*\\) IS TRUE\\)$`));
      expect(sql, name).not.toMatch(/SELECT|EXISTS|"/);
    }
    // Values are bound, never written into the statement.
    expect(compileLeaf('oemUpdate.state', 'in', ['overdue', 'failing']).params).toEqual(expect.arrayContaining(['overdue', 'failing']));
    expect(compileLeaf('oemUpdate.lastSuccessAt', 'after', '2026-12-01T00:00:00Z').params).toContain('2026-12-01T00:00:00.000Z');
  });

  it('refuses an operator or value the field does not take', () => {
    for (const [field, operator, value] of [
      ['oemUpdate.state', 'equals', 'broken'],
      ['oemUpdate.state', 'isNull', undefined],
      ['oemUpdate.state', 'in', []],
      ['oemUpdate.state', 'in', 'failing'],
      ['oemUpdate.state', 'contains', 'fail'],
      ['oemUpdate.lane', 'equals', 'acme'],
      ['oemUpdate.lane', 'notIn', ['dell', 7]],
      ['oemUpdate.lastAttemptAt', 'equals', '2026-12-01'],
      ['oemUpdate.lastAttemptAt', 'before', 'yesterday'],
      ['oemUpdate.lastSuccessAt', 'withinLast', { amount: 0, unit: 'days' }],
      ['oemUpdate.lastSuccessAt', 'withinLast', { amount: 3, unit: 'years' }],
      ['oemUpdate.lastSuccessAt', 'withinLast', { amount: 50_000, unit: 'days' }],
    ] as const) {
      expect(() => compileLeaf(field, operator, value), `${field} ${operator} ${JSON.stringify(value)}`).toThrow(FilterValueError);
    }
  });

  it('compiles into one join and one column, and an unknown arg is a 400 at its path', () => {
    const compiled = compileDeviceListProjections([{ name: 'oemUpdate' }]);
    expect(compiled.names).toEqual(['oemUpdate']);
    expect(compiled.joins).toHaveLength(1);
    expect(compiled.argChecks).toEqual([]);
    expect(render(compiled.columns[0]!).sql).toMatch(/^jsonb_build_object\('state', .*\) AS "proj_oemUpdate"$/);
    expect(compiled.sortKeys['oemUpdate.state']).toMatchObject({ type: 'integer' });
    expect(() => compileDeviceListProjections([{ name: 'oemUpdate', args: { lane: 'dell' } }])).toThrow(
      expect.objectContaining({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['include', 0, 'args'] } }),
    );
  });
});
