import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../db', () => ({ db: {} }));

import { DEVICE_LIST_PROJECTIONS } from './index';
import { compileDeviceListProjections } from './compile';
import { FLEET_FINDING_PROJECTION_ALIAS, FLEET_FINDING_PROJECTION_EMPTY, fleetFindingProjection } from './fleetFinding';
import { FilterValueError } from '../../filterEngine';
import { DeviceListQueryError } from '../errors';

const dialect = new PgDialect();
const render = (part: Parameters<PgDialect['sqlToQuery']>[0]) => dialect.sqlToQuery(part);

const FINDING = '6b1f8f0e-0c1a-4f7e-9d55-2a4b7d3c9e10';
const args = { findingId: FINDING };
const memberField = fleetFindingProjection.filterFields!['fleetFinding.member']!;
const sourceKindField = fleetFindingProjection.filterFields!['fleetFinding.sourceKind']!;

/** A member row must be the finding's, in the finding's organization, and in the listed device's organization. */
function expectMemberRule(text: string): void {
  expect(text).toContain('"fleet_finding_devices" ffd');
  expect(text).toContain('JOIN "fleet_findings" ff ON ff.id = ffd.finding_id AND ff.org_id = ffd.org_id');
  expect(text).toMatch(/ffd\.finding_id = \$\d+::uuid/);
}

describe('fleetFinding: registry and args', () => {
  it('is registered under its own name', () => {
    expect(DEVICE_LIST_PROJECTIONS.fleetFinding).toBe(fleetFindingProjection);
  });

  it('takes exactly one finding id, a uuid', () => {
    const parse = (value: unknown) => fleetFindingProjection.argsSchema.safeParse(value);
    expect(parse(args)).toMatchObject({ success: true, data: args });
    for (const value of [undefined, {}, { findingId: 'nope' }, { findingId: 3 }, { findingId: FINDING, orgId: FINDING }]) {
      expect(parse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it('compiles through the include list: a bad id is a 400 at include.<i>.args; no read check is added', () => {
    expect(() => compileDeviceListProjections([{ name: 'fleetFinding', args: { findingId: 'x' } }]))
      .toThrow(expect.objectContaining({ status: 400, details: { path: ['include', 0, 'args'] } }) as DeviceListQueryError);
    const compiled = compileDeviceListProjections([{ name: 'fleetFinding', args }]);
    expect(compiled.argChecks).toEqual([]);
    expect([...compiled.deviceReportedFields].sort()).toEqual(['fleetFinding.member', 'fleetFinding.sourceKind']);
    expect(Object.keys(compiled.sortKeys).sort()).toEqual(['fleetFinding.firstSeenAt', 'fleetFinding.lastSeenAt', 'fleetFinding.sourceKind']);
    for (const key of Object.values(compiled.sortKeys)) expect(key.candidateKeys).toBeDefined();
  });
});

describe('fleetFinding: lateral and values', () => {
  it('joins the listed device\'s member row of the finding under its alias, looked up by key', () => {
    const out = render(fleetFindingProjection.lateral(args));
    expect(out.sql).toMatch(/^LEFT JOIN LATERAL \(/);
    expect(out.sql).toContain(`) ${FLEET_FINDING_PROJECTION_ALIAS} ON true`);
    expect(out.sql).toContain('AND ffd.device_id = "devices"."id" AND ffd.org_id = "devices"."org_id"');
    expect(out.sql).not.toMatch(/GROUP BY/i);
    expectMemberRule(out.sql);
    expect(out.params).toEqual([FINDING]);
  });

  it('selects member, sourceKind, firstSeenAt and lastSeenAt; a row without a member row is the empty value', () => {
    expect(Object.keys(fleetFindingProjection.select).sort()).toEqual(['firstSeenAt', 'lastSeenAt', 'member', 'sourceKind']);
    expect(FLEET_FINDING_PROJECTION_EMPTY).toEqual({ member: false, sourceKind: null, firstSeenAt: null, lastSeenAt: null });
  });

  it('each sort value reads the finding\'s member rows once, into a map each candidate reads by its key', () => {
    for (const [key, column, type] of [
      ['fleetFinding.lastSeenAt', 'last_seen_at', 'timestamp'], ['fleetFinding.firstSeenAt', 'first_seen_at', 'timestamp'],
      ['fleetFinding.sourceKind', 'source_kind', 'text'],
    ] as const) {
      const out = render(fleetFindingProjection.candidateSortKeys![key]!(args));
      expect(out.sql).toMatch(/^SELECT c\.id,\s+\(\(SELECT jsonb_object_agg\(/);
      expect(out.sql).toContain(`(ffd.device_id::text || '/' || ffd.org_id::text), ffd.${column})`);
      expect(out.sql).toMatch(new RegExp(`->> \\(c\\.id::text \\|\\| '/' \\|\\| c\\.org_id::text\\)\\)::${type} AS sort_value\\s+FROM list_candidates c$`));
      // No join to the candidates: nothing for the planner to look up per candidate.
      expect(out.sql).not.toMatch(/JOIN list_candidates|LATERAL|ON m\./);
      expect(out.sql).not.toContain('"devices"');
      expectMemberRule(out.sql);
    }
    expect(fleetFindingProjection.sortKeyTypes).toEqual({
      'fleetFinding.lastSeenAt': 'timestamp', 'fleetFinding.firstSeenAt': 'timestamp', 'fleetFinding.sourceKind': 'text',
    });
  });
});

describe('fleetFinding: filter fields', () => {
  it('both fields are device-reported', () => {
    expect(memberField.deviceReported).toBe(true);
    expect(sourceKindField.deviceReported).toBe(true);
  });

  it('member tests the listed device against the finding\'s members in one uncorrelated IN, never NULL; negated for false or notEquals', () => {
    const yes = render(memberField.compile('equals', true, args));
    expect(yes.sql).toMatch(/^coalesce\(\("devices"\."id", "devices"\."org_id"\) IN \(SELECT ffd\.device_id, ffd\.org_id FROM /);
    expect(yes.sql).toMatch(/, false\)$/);
    expect(yes.sql).not.toContain(FLEET_FINDING_PROJECTION_ALIAS);
    // Uncorrelated: the member rows never read the outer device.
    expect(yes.sql.slice(yes.sql.indexOf(' IN ('))).not.toContain('"devices"');
    expectMemberRule(yes.sql);
    expect(render(memberField.compile('equals', false, args)).sql).toMatch(/^NOT coalesce\(/);
    expect(render(memberField.compile('notEquals', true, args)).sql).toMatch(/^NOT coalesce\(/);
    expect(render(memberField.compile('notEquals', false, args)).sql).toMatch(/^coalesce\(/);
  });

  it('sourceKind equals and in test the member row\'s source', () => {
    const equals = render(sourceKindField.compile('equals', 'log_correlation', args));
    expect(equals.sql).toMatch(/AND ffd\.source_kind = \$\d+\), false\)$/);
    expect(equals.params).toEqual([FINDING, 'log_correlation']);
    const inList = render(sourceKindField.compile('in', ['log_correlation', 'device_reliability'], args));
    expect(inList.sql).toMatch(/AND ffd\.source_kind IN \(\$\d+, \$\d+\)\), false\)$/);
    expect(inList.params).toEqual([FINDING, 'log_correlation', 'device_reliability']);
  });

  it('refuses operators and values it does not take', () => {
    const refusals: Array<[typeof memberField, string, unknown]> = [
      [memberField, 'equals', 'true'], [memberField, 'equals', 1], [memberField, 'in', [true]], [memberField, 'isNull', undefined],
      [sourceKindField, 'equals', ''], [sourceKindField, 'equals', 3], [sourceKindField, 'equals', 'x'.repeat(41)],
      [sourceKindField, 'in', []], [sourceKindField, 'in', 'log_correlation'], [sourceKindField, 'in', ['a', 2]],
      [sourceKindField, 'in', Array.from({ length: 21 }, (_, i) => `k${i}`)],
      [sourceKindField, 'notEquals', 'log_correlation'], [sourceKindField, 'contains', 'log'],
    ];
    for (const [field, operator, value] of refusals) {
      expect(() => field.compile(operator, value, args), `${operator} ${JSON.stringify(value)}`).toThrow(FilterValueError);
    }
  });
});
