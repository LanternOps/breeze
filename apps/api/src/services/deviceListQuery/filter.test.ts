import { describe, expect, it, vi } from 'vitest';
import { eq, sql, type SQL } from 'drizzle-orm';
import { PgDialect, type PgColumn } from 'drizzle-orm/pg-core';
import type { DeviceListQueryInput, FilterConditionGroup } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));
const { facts } = vi.hoisted(() => ({ facts: {} as { registry?: import('../deviceFactTestFamily').DeviceFactTestRegistry } }));
vi.mock('../deviceFacts', () => ({
  deviceFactCompiler: (key: string) => facts.registry?.deviceFactCompiler(key),
  deviceFactRead: (family: 'security') => facts.registry?.deviceFactRead(family),
}));
vi.mock('../deviceFacts/ready', async () => ({ readyDeviceFactField: (await import('@breeze/shared')).deviceFactField }));

import { compileDeviceListFilter, validateDeviceListFilter, withScalarOperands } from './filter';
import { compileDeviceListQuery } from './run';
import type { DeviceListAuth } from './scope';
import { DeviceListQueryError } from './errors';
import { buildGroupSQL, FilterValueError } from '../filterEngine';
import { deviceFactTestRegistry } from '../deviceFactTestFamily';
import { compileDeviceListProjections } from './projections/compile';
import { DEVICE_LIST_PROJECTIONS } from './projections';

facts.registry = deviceFactTestRegistry();
facts.registry.use(DEVICE_LIST_PROJECTIONS);

const group = (conditions: FilterConditionGroup['conditions'], operator: 'AND' | 'OR' = 'AND'): FilterConditionGroup =>
  ({ operator, conditions }) as FilterConditionGroup;

describe('validateDeviceListFilter', () => {
  it('returns the filter to compile, each value in its column\'s kind, as the request-rule check does (#14387)', () => {
    const filter = group([
      { field: 'uptimeSeconds', operator: 'between', value: { from: '10', to: '90' } },
      { field: 'lastSeenAt', operator: 'after', value: '2026-03-02' },
    ] as unknown as FilterConditionGroup['conditions']);
    expect(validateDeviceListFilter(filter)).toEqual(group([
      { field: 'uptimeSeconds', operator: 'between', value: { from: 10, to: 90 } },
      { field: 'lastSeenAt', operator: 'after', value: '2026-03-02' },
    ] as FilterConditionGroup['conditions']));
  });

  it('refuses an impossible date as sent, at the condition', () => {
    const filter = group([{ field: 'lastSeenAt', operator: 'between', value: { from: '2026-02-30', to: '2026-04-01' } }] as unknown as FilterConditionGroup['conditions']);
    expect(() => validateDeviceListFilter(filter)).toThrow(expect.objectContaining({ status: 400, details: { path: ['filter', 'conditions', 0] } }));
  });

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

  // #8957
  it('accepts siteId notIn', () => {
    const filter = group([{ field: 'siteId', operator: 'notIn', value: ['33333333-3333-4333-8333-333333333333'] }] as FilterConditionGroup['conditions']);
    expect(() => validateDeviceListFilter(filter)).not.toThrow();
    expect(() => compileDeviceListFilter(filter)).not.toThrow();
  });

  it('answers INVALID_LIST_QUERY at the condition path for siteId notIn []', () => {
    const filter = group([
      { field: 'osType', operator: 'equals', value: 'windows' },
      group([{ field: 'siteId', operator: 'notIn', value: [] }], 'OR'),
    ] as FilterConditionGroup['conditions']);
    expect(() => validateDeviceListFilter(filter)).toThrow(expect.objectContaining({
      status: 400,
      errorCode: 'INVALID_LIST_QUERY',
      message: expect.stringContaining('Choose at least one site to exclude'),
      details: { path: ['filter', 'conditions', 1, 'conditions', 0] },
    }));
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

describe('compileDeviceListFilter with conditions that share a read', () => {
  const dialect = new PgDialect();
  const leaf = (name: string) => (operator: string, value: unknown) => sql`${sql.raw(name)}(${operator}, ${String(value)})`;
  const read = sql`LEFT JOIN LATERAL (SELECT 1) shared_a ON true`;
  const otherRead = sql`LEFT JOIN LATERAL (SELECT 2) shared_b ON true`;
  const fields = new Map([['a.one', leaf('a_one')], ['a.two', leaf('a_two')], ['b.one', leaf('b_one')], ['own', leaf('own')]]);
  const reads = new Map([['a.one', read], ['a.two', read], ['b.one', otherRead]]);
  const condition = (field: string, value = 'x') => ({ field, operator: 'equals', value });
  const render = (filter: FilterConditionGroup) =>
    dialect.sqlToQuery(compileDeviceListFilter(filter, fields, reads)).sql.replace(/\s+/g, ' ');
  const of = (conditions: unknown[], operator: 'AND' | 'OR' = 'AND') => group(conditions as FilterConditionGroup['conditions'], operator);
  const count = (text: string, part: string) => text.split(part).length - 1;

  it('reads once for every condition of an AND, and leaves the other conditions outside the read', () => {
    const out = render(of([condition('a.one'), condition('own'), condition('a.two'), ...Array.from({ length: 10 }, () => condition('a.one'))]));
    expect(out).toMatch(/^own\(\$1, \$2\) AND \(SELECT a_one\(.*\) AND a_two\(.* FROM \(SELECT 1\) filter_row LEFT JOIN LATERAL \(SELECT 1\) shared_a ON true\)$/);
    expect(count(out, 'shared_a ON true')).toBe(1);
  });

  it('treats an AND inside an AND as its own conditions', () => {
    const out = render(of([of([condition('own'), condition('a.one')]), condition('a.two')]));
    expect(out).toMatch(/^own\(.*\) AND \(SELECT a_one\(.*\) AND a_two\(/);
    expect(count(out, 'LATERAL')).toBe(1);
  });

  it('evaluates an OR that has such a condition whole inside the read', () => {
    const out = render(of([condition('own'), of([condition('a.one'), condition('own'), of([condition('a.two'), condition('own')])], 'OR')]));
    expect(out).toMatch(/^own\([^)]*\) AND \(SELECT \(a_one\([^)]*\) OR own\([^)]*\) OR a_two\([^)]*\) AND own\([^)]*\)\) FROM \(SELECT 1\) filter_row LEFT JOIN/);
    expect(count(out, 'LATERAL')).toBe(1);
    expect(render(of([condition('a.one'), condition('own')], 'OR'))).toMatch(/^\(SELECT \(a_one\([^)]*\) OR own\([^)]*\)\) FROM/);
  });

  it('joins each projection\'s read once, and only those the filter uses', () => {
    const out = render(of([condition('a.one'), condition('b.one'), condition('b.one')]));
    expect([count(out, 'shared_a ON true'), count(out, 'shared_b ON true')]).toEqual([1, 1]);
    expect(render(of([condition('b.one')]))).not.toContain('shared_a');
    expect(render(of([condition('own'), condition('own')]))).not.toContain('filter_row');
  });

  it('names the condition a projection refuses, inside a nested AND too', () => {
    const refuse = () => { throw new FilterValueError('no'); };
    expect(() => compileDeviceListFilter(of([condition('own'), of([condition('own'), condition('a.one')])]), new Map([...fields, ['a.one', refuse]]), reads))
      .toThrow(expect.objectContaining({ status: 400, details: { path: ['filter', 'conditions', 1, 'conditions', 1] } }));
  });
});

describe('validateDeviceListFilter: operand shape', () => {
  const leaf = (field: string, operator: string, value?: unknown) =>
    group([(value === undefined ? { field, operator } : { field, operator, value })] as FilterConditionGroup['conditions']);

  it.each([
    ['a scalar for in', leaf('hostname', 'in', 'x')],
    ['a scalar for notIn', leaf('osType', 'notIn', 'windows')],
    ['a scalar for hasAny', leaf('tags', 'hasAny', 'x')],
    ['a scalar for hasAll', leaf('tags', 'hasAll', 'x')],
    ['a scalar for a software list', leaf('software.installed', 'in', 'chrome')],
    ['an array for equals', leaf('hostname', 'equals', ['a', 'b'])],
    ['an empty list for equals', leaf('hostname', 'equals', [])],
    ['two values for matches', leaf('hostname', 'matches', ['a', 'b'])],
    ['an empty list for greaterThan', leaf('metrics.cpuPercent', 'greaterThan', [])],
    ['an array for greaterThan', leaf('metrics.cpuPercent', 'greaterThan', [1, 2])],
    ['an array for before', leaf('lastSeenAt', 'before', ['2026-01-01', '2026-02-01'])],
    ['a range for equals', leaf('metrics.cpuPercent', 'equals', { from: 1, to: 2 })],
    ['a number for matches', leaf('hostname', 'matches', 5)],
    ['a scalar for between', leaf('metrics.cpuPercent', 'between', 5)],
    ['a scalar for withinLast', leaf('lastSeenAt', 'withinLast', 5)],
    ['a scalar for notWithinLast', leaf('lastSeenAt', 'notWithinLast', '7 days')],
    ['a missing value for equals', leaf('hostname', 'equals')],
    ['a missing value for in', leaf('hostname', 'in')],
    ['a missing value for between', leaf('metrics.cpuPercent', 'between')],
    ['a missing value for withinLast', leaf('lastSeenAt', 'withinLast')],
  ])('%s is 400 at the value', (_name, filter) => {
    expect(() => validateDeviceListFilter(filter)).toThrow(expect.objectContaining({
      status: 400,
      errorCode: 'INVALID_LIST_QUERY',
      details: { path: ['filter', 'conditions', 0, 'value'] },
    }));
  });

  it.each([
    ['in with a list', leaf('hostname', 'in', ['a', 'b'])],
    ['in with an empty list', leaf('hostname', 'in', [])],
    ['hasAny with a list', leaf('tags', 'hasAny', ['x'])],
    ['equals with a string', leaf('hostname', 'equals', 'a')],
    ['equals with a number', leaf('metrics.cpuPercent', 'equals', 5)],
    ['before with a date string', leaf('lastSeenAt', 'before', '2026-01-01')],
    ['before with a date', leaf('lastSeenAt', 'before', new Date('2026-01-01'))],
    ['between with numbers', leaf('metrics.cpuPercent', 'between', { from: 1, to: 90 })],
    ['between with dates', leaf('lastSeenAt', 'between', { from: new Date('2026-01-01'), to: new Date('2026-02-01') })],
    ['withinLast with an amount and unit', leaf('lastSeenAt', 'withinLast', { amount: 7, unit: 'days' })],
    ['isNull with no value', leaf('hostname', 'isNull')],
    ['isEmpty with no value', leaf('tags', 'isEmpty')],
    ['a yes/no field with no value', leaf('patches.pending', 'equals')],
    ['a yes/no field with yes', leaf('patches.pending', 'equals', 'yes')],
    ['software.version with its name and version', leaf('software.version', 'below', { name: 'Chrome', version: '120' })],
  ])('%s passes', (_name, filter) => {
    expect(() => validateDeviceListFilter(filter)).not.toThrow();
  });

  // What `origin/main` answered with rows for, kept as it was: these operators
  // read a list as one string (`contains` and its kin, the software fields), as
  // all of its values (`workloadRuntimes contains`), or a yes/no field reads any
  // list as yes.
  it.each([
    ['two values for contains', leaf('hostname', 'contains', ['a', 'b'])],
    ['an empty list for contains', leaf('hostname', 'contains', [])],
    ['two values for notContains', leaf('hostname', 'notContains', ['a', 'b'])],
    ['an empty list for startsWith', leaf('hostname', 'startsWith', [])],
    ['two values for endsWith', leaf('hostname', 'endsWith', ['a', 'b'])],
    ['two values for a yes/no field', leaf('patches.pending', 'equals', ['yes', 'no'])],
    ['an empty list for a yes/no field', leaf('logShippingFailing', 'notEquals', [])],
    ['two runtimes for workloadRuntimes contains', leaf('workloadRuntimes', 'contains', ['docker', 'podman'])],
    ['two names for software.installed equals', leaf('software.installed', 'equals', ['a', 'b'])],
    ['an empty list for software.notInstalled contains', leaf('software.notInstalled', 'contains', [])],
  ])('%s passes, as before', (_name, filter) => {
    expect(() => validateDeviceListFilter(filter)).not.toThrow();
  });

  it('a condition nested in an OR names its own path', () => {
    const filter = group([
      { field: 'hostname', operator: 'equals', value: 'a' },
      group([{ field: 'hostname', operator: 'in', value: 'x' }] as FilterConditionGroup['conditions'], 'OR'),
    ] as FilterConditionGroup['conditions']);
    expect(() => validateDeviceListFilter(filter)).toThrow(expect.objectContaining({
      details: { path: ['filter', 'conditions', 1, 'conditions', 0, 'value'] },
    }));
  });
});

describe('a one-item list where one value is expected reads as that value', () => {
  const ORG = '00000000-0000-4000-8000-000000000001';
  const auth = {
    scope: 'organization', orgId: ORG, partnerId: null, partnerOrgAccess: null, accessibleOrgIds: [ORG],
    canAccessOrg: (id: string) => id === ORG,
    orgCondition: (column: PgColumn): SQL => eq(column, ORG),
  } as unknown as DeviceListAuth;
  const dialect = new PgDialect();
  const compiled = (value: unknown, field: string, operator: string, cls: DeviceListQueryInput['class'] = 'all') => {
    const out = compileDeviceListQuery(auth, undefined, {
      scope: {}, class: cls, page: 1, pageSize: 50,
      filter: group([{ field, operator, value }] as FilterConditionGroup['conditions']),
    } as DeviceListQueryInput);
    return (['agent', 'network', 'manual'] as const).map((branch) => dialect.sqlToQuery(out.where[branch]));
  };

  // A stored rule keeps its list when its operator changes (an `in` switched to
  // `equals` keeps ['online']), and the Devices list sends stored rules inline.
  it.each([
    ['hostname', 'equals', 'alpha'],
    ['hostname', 'notEquals', 'alpha'],
    ['hostname', 'contains', 'alp'],
    ['hostname', 'notContains', 'alp'],
    ['hostname', 'startsWith', 'alp'],
    ['hostname', 'endsWith', 'pha'],
    ['hostname', 'matches', '^al'],
    ['status', 'equals', 'online'],
    ['status', 'notEquals', 'online'],
    ['metrics.cpuPercent', 'greaterThan', 50],
    ['metrics.cpuPercent', 'greaterThanOrEquals', 50],
    ['metrics.cpuPercent', 'lessThan', 50],
    ['metrics.cpuPercent', 'lessThanOrEquals', 50],
    ['uptimeSeconds', 'equals', 200],
    ['lastSeenAt', 'before', '2026-01-01'],
    ['lastSeenAt', 'after', '2026-01-01'],
    ['daysSinceLastSeen', 'greaterThan', 5],
    ['warranty.status', 'equals', 'expired'],
    ['orgId', 'equals', ORG],
    ['custom.color', 'equals', 'red'],
    ['workloadRuntimes', 'contains', 'docker'],
    ['software.installed', 'contains', 'Browser'],
    ['software.vendor', 'equals', 'Example'],
    ['patches.pending', 'equals', 'yes'],
    ['patches.pending', 'equals', 'no'],
    ['system.rebootRequired', 'notEquals', 'no'],
    ['logShippingFailing', 'equals', 'no'],
  ])('%s %s [%s] compiles as the value, on every branch', (field, operator, value) => {
    expect(compiled([value], field, operator)).toEqual(compiled(value, field, operator));
  });

  it('groupId keeps its list: one id and several compile as before', () => {
    const [g1, g2] = ['00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000a2'];
    for (const operator of ['equals', 'notEquals']) {
      const [one] = compiled([g1], 'groupId', operator, 'agent');
      const [scalar] = compiled(g1, 'groupId', operator, 'agent');
      const [two] = compiled([g1, g2], 'groupId', operator, 'agent');
      expect(one).toEqual(scalar);
      expect(two!.params).toEqual(expect.arrayContaining([g1, g2]));
    }
  });

  it('a list operator, a range and a nested condition keep their shape; the request is not changed', () => {
    const filter = group([
      { field: 'hostname', operator: 'in', value: ['alpha'] },
      group([{ field: 'hostname', operator: 'equals', value: ['beta'] }], 'OR'),
    ] as FilterConditionGroup['conditions']);
    const before = JSON.stringify(filter);
    const out = withScalarOperands(filter);
    expect(out.conditions[0]).toMatchObject({ value: ['alpha'] });
    expect((out.conditions[1] as FilterConditionGroup).conditions[0]).toMatchObject({ value: 'beta' });
    expect(JSON.stringify(filter)).toBe(before);
  });
});

describe('the list\'s own reading of two shared fields', () => {
  const ORG = '00000000-0000-4000-8000-000000000001';
  const SITE = '00000000-0000-4000-8000-0000000000b1';
  const listAuth = {
    scope: 'organization', orgId: ORG, partnerId: null, partnerOrgAccess: null, accessibleOrgIds: [ORG],
    canAccessOrg: (id: string) => id === ORG,
    orgCondition: (column: PgColumn): SQL => eq(column, ORG),
  } as unknown as DeviceListAuth;
  const where = (conditions: unknown[], permissions?: { allowedSiteIds?: string[] }) => new PgDialect().sqlToQuery(compileDeviceListQuery(listAuth, permissions, {
    scope: {}, class: 'agent', page: 1, pageSize: 50, filter: group(conditions as FilterConditionGroup['conditions']),
  } as DeviceListQueryInput).where.agent);
  const SHOWN = `(CASE WHEN "devices"."status" NOT IN ('decommissioned', 'quarantined') AND "devices"."maintenance_until" > now() THEN 'maintenance' ELSE "devices"."status"::text END)`;

  it('status is the status the badge shows, for every operator', () => {
    for (const [operator, value, tail] of [
      ['equals', 'maintenance', ' = $'], ['notEquals', 'online', ' != $'],
      ['in', ['online', 'offline'], ' IN ($'], ['notIn', ['maintenance'], ' NOT IN ($'],
    ] as const) {
      expect(where([{ field: 'status', operator, value }]).sql, operator).toContain(`${SHOWN}${tail}`);
    }
    // Nested as well.
    expect(where([group([{ field: 'status', operator: 'equals', value: 'online' }] as FilterConditionGroup['conditions'], 'OR')]).sql).toContain(SHOWN);
  });

  it('an unknown status is still a 400', () => {
    expect(() => where([{ field: 'status', operator: 'equals', value: 'asleep' }])).toThrow(expect.objectContaining({ status: 400 }));
  });

  it('Critical counts the open alerts the Attention column counts, acknowledged ones included', () => {
    const yes = where([{ field: 'alerts.critical', operator: 'equals', value: 'yes' }]);
    expect(yes.sql).toMatch(/EXISTS \(SELECT 1 FROM "alerts" WHERE "alerts"\."device_id" = "devices"\."id" AND "alerts"\."severity" = 'critical'/);
    // Literals: with bind parameters the planner could not use the index of the open critical alerts.
    expect(yes.sql).toContain(`"alerts"."status" IN ('active', 'acknowledged')`);
    expect(yes.sql).not.toContain('NOT (EXISTS');
    for (const condition of [
      { field: 'alerts.critical', operator: 'equals', value: 'no' },
      { field: 'alerts.critical', operator: 'notEquals', value: true },
    ]) expect(where([condition]).sql).toContain('NOT (EXISTS');
    // The column's own site rule.
    expect(where([{ field: 'alerts.critical', operator: 'equals', value: 'yes' }], { allowedSiteIds: [SITE] }).sql).toContain('"alerts"."topology_site_id"');
  });

  it('stored rules keep the shared engine\'s reading: the column, and active alerts', () => {
    const stored = new PgDialect().sqlToQuery(buildGroupSQL(group([
      { field: 'status', operator: 'equals', value: 'online' },
      { field: 'alerts.critical', operator: 'equals', value: 'yes' },
    ] as FilterConditionGroup['conditions'])));
    expect(stored.sql).not.toContain('maintenance_until');
    expect(stored.sql).toContain("status = 'active' AND severity = 'critical'");
  });
});

describe('a device fact in the list (#15690)', () => {
  const dialect = new PgDialect();
  const render = (query: SQL) => {
    const { sql: statement, params } = dialect.sqlToQuery(query);
    return { statement: statement.replace(/\s+/g, ' '), params };
  };
  const condition = (field: string, operator: string, value: unknown) => ({ field, operator, value });
  const of = (conditions: unknown[], operator: 'AND' | 'OR' = 'AND') => group(conditions as FilterConditionGroup['conditions'], operator);
  const NOT_MOUNTED = condition('onedrive.mountedCount', 'equals', 0);
  const FIREWALL = condition('securityStatus.firewallEnabled', 'equals', false);
  const OS = condition('osType', 'equals', 'windows');
  const FILTERS = {
    shared: of([NOT_MOUNTED]),
    plain: of([FIREWALL, OS]),
    and: of([NOT_MOUNTED, OS, condition('onedrive.driftCount', 'greaterThan', 2), FIREWALL]),
    or: of([NOT_MOUNTED, FIREWALL, OS], 'OR'),
    nested: of([OS, of([NOT_MOUNTED, of([condition('onedrive.entitledCount', 'greaterThan', 0), OS])], 'OR')]),
  };

  it('a fact without its projection compiles to the same condition as with it', () => {
    const projection = compileDeviceListProjections([{ name: 'securityStatus' }, { name: 'onedrive' }]);
    for (const [name, filter] of Object.entries(FILTERS)) {
      const withIt = compileDeviceListFilter(validateDeviceListFilter(filter, new Set(projection.filterFields.keys())), projection.filterFields, projection.filterReads);
      const without = compileDeviceListFilter(validateDeviceListFilter(filter));
      expect(render(without), name).toEqual(render(withIt));
      // The meaning a group's rule has.
      expect(render(without), name).toEqual(render(buildGroupSQL(filter)));
    }
  });

  it('beside another projection too, and a page field still needs its projection', () => {
    const { filterFields, filterReads } = compileDeviceListProjections([{ name: 'onedrive' }]);
    const filter = of([condition('onedrive.driftCount', 'greaterThan', 0), NOT_MOUNTED, FIREWALL]);
    const { statement } = render(compileDeviceListFilter(validateDeviceListFilter(filter, new Set(filterFields.keys())), filterFields, filterReads));
    expect(statement.split('FROM (SELECT 1) filter_row').length - 1).toBe(1);
    for (const field of ['securityStatus.status', 'securityStatus.riskLevel', 'securityStatus.encryptionStatus', 'securityStatus.adminAccounts']) {
      expect(() => validateDeviceListFilter(of([condition(field, 'equals', 'protected')]))).toThrow(`Unknown filter field: ${field}`);
    }
  });

  it('a value the fact cannot take is a 400 naming the condition', () => {
    const wrong = of([OS, of([condition('securityStatus.firewallEnabled', 'equals', 'yes')], 'OR')]);
    const expected = expect.objectContaining({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['filter', 'conditions', 1, 'conditions', 0] } });
    expect(() => validateDeviceListFilter(wrong)).toThrow(expected);
    expect(() => compileDeviceListFilter(wrong)).toThrow(expected);
  });

  it('a network or manual row matches no fact', () => {
    const auth = { canAccessOrg: () => true, orgCondition: () => undefined } as unknown as DeviceListAuth;
    const compiled = compileDeviceListQuery(auth, undefined, { scope: {}, class: 'all', filter: FILTERS.shared, page: 1, pageSize: 50 } as unknown as DeviceListQueryInput);
    expect(render(compiled.where.network).statement).toMatch(/\(FALSE\)\)?$/);
    expect(render(compiled.where.manual).statement).toMatch(/\(FALSE\)\)?$/);
  });
});
