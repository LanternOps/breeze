import { describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  ERROR_CODES,
  NETWORK_ASSET_FILTER_RULES,
  type FilterCondition,
  type FilterConditionGroup,
  type FilterOperator,
  type FilterValue,
} from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { compileNetworkAssetFilter } from './filter';

const ctx = {
  scope: { orgCondition: () => undefined, orgId: null, siteId: null, allowedSiteIds: undefined }, siteId: null,
  ranges: sql`SELECT THE_RANGES`,
};
const ID = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const all = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const compile = (filter: FilterConditionGroup | null) => {
  const compiled = compileNetworkAssetFilter(filter, ctx);
  return {
    ...new PgDialect().sqlToQuery(compiled.where), needs: [...compiled.needs].sort(), with: new PgDialect().sqlToQuery(compiled.with).sql,
  };
};
const refusal = (filter: FilterConditionGroup) => {
  try {
    compileNetworkAssetFilter(filter, ctx);
  } catch (error) {
    return error;
  }
  return null;
};

/** Field, operator, value; a part of the SQL, the parameters, the joins. */
type Case = [string, FilterOperator, FilterValue | null, string, unknown[], string[]];
const oneOf = (field: string, one: string, two: string, column: string, joins: string[], keepsEmpty = false): Case[] => {
  const kept = keepsEmpty ? `${column} IS NULL OR ` : '';
  return [
    [field, 'equals', one, `${column} = $1`, [one], joins],
    [field, 'notEquals', one, `${kept}${column} != $1`, [one], joins],
    [field, 'in', [one, two], `${column} IN ($1, $2)`, [one, two], joins],
    [field, 'notIn', [one, two], `${kept}${column} NOT IN ($1, $2)`, [one, two], joins],
  ];
};
const SEEN = 'coalesce("discovered_assets"."last_seen_at", "discovered_assets"."first_seen_at")';
const IP = 'host("discovered_assets"."ip_address")::inet';
const CASES: Case[] = [
  ...oneOf('organization', ID, ID2, '"discovered_assets"."org_id"', []),
  ...oneOf('site', ID, ID2, '"discovered_assets"."site_id"', []),
  ...oneOf('profile', ID, ID2, '"discovery_profiles"."id"', ['profile'], true),
  ...oneOf('type', 'printer', 'nas', '"discovered_assets"."asset_type"', []),
  ...oneOf('approval', 'pending', 'approved', '"discovered_assets"."approval_status"', []),
  ...oneOf('monitoring', 'active', 'none', "ELSE 'none' END)", ['checks', 'snmp']),
  ...oneOf('collection', 'failing', 'partial', "ELSE 'failing' END)", ['snmp']),
  ['network', 'equals', '10.0.0.0/24', `${IP} <<= $1::inet`, ['10.0.0.0/24'], []],
  ['network', 'equals', 'none', '"discovered_assets"."ip_address" IS NULL', [], []],
  ['network', 'equals', 'outside', 'FROM scanned_ranges', [], []],
  ['network', 'in', ['none', '10.0.0.0/24', 'none', '10.0.0.0/24'], `("discovered_assets"."ip_address" IS NULL OR ${IP} <<= $1::inet)`, ['10.0.0.0/24'], []],
  ['network', 'in', ['fe80::/10', 'none'], `(${IP} <<= $1::inet OR "discovered_assets"."ip_address" IS NULL)`, ['fe80::/10'], []],
  ['lastSeen', 'withinLast', { amount: 7, unit: 'days' }, `${SEEN} >= NOW() - $1 * INTERVAL '1 day'`, [7], []],
  ['lastSeen', 'notWithinLast', { amount: 2, unit: 'weeks' }, `${SEEN} < NOW() - $1 * INTERVAL '1 week'`, [2], []],
  ['lastSeen', 'before', '2026-12-01', `${SEEN} < $1`, ['2026-12-01'], []],
  ['lastSeen', 'after', '2026-12-01T10:00Z', `${SEEN} > $1`, ['2026-12-01T10:00Z'], []],
  ['linked', 'equals', true, '"devices"."id" IS NOT NULL', [], ['linkedDevice']],
  ['linked', 'equals', false, '"devices"."id" IS NULL', [], ['linkedDevice']],
  ['manufacturer', 'contains', '5%_', '"discovered_assets"."manufacturer" ILIKE $1', ['%5\\%\\_%'], []],
  ['manufacturer', 'notContains', 'hp', '"discovered_assets"."manufacturer" IS NULL OR "discovered_assets"."manufacturer" NOT ILIKE $1', ['%hp%'], []],
  ['manufacturer', 'isEmpty', null, "'), '') = ''", [], []],
  ['manufacturer', 'isNotEmpty', null, "'), '') <> ''", [], []],
  ['tags', 'contains', '5%_', '(EXISTS (SELECT 1 FROM unnest("discovered_assets"."tags") AS tag(value) WHERE tag.value ILIKE $1))', ['%5\\%\\_%'], []],
  ['tags', 'notContains', 'core', '(NOT EXISTS (SELECT 1 FROM unnest("discovered_assets"."tags")', ['%core%'], []],
  ['tags', 'isEmpty', null, 'coalesce(cardinality("discovered_assets"."tags"), 0) = 0', [], []],
  ['tags', 'isNotEmpty', null, 'coalesce(cardinality("discovered_assets"."tags"), 0) > 0', [], []],
];

describe('compileNetworkAssetFilter', () => {
  it('takes no filter, or an empty one: every row, no join', () => {
    expect(compile(null)).toMatchObject({ sql: 'true', needs: [] });
    expect(compile(all())).toMatchObject({ sql: 'true', needs: [] });
    expect(compile({ operator: 'OR', conditions: [] })).toMatchObject({ sql: 'true', needs: [] });
  });

  it.each(CASES)('%s %s %j', (field, operator, value, part, params, needs) => {
    const compiled = compile(all({ field, operator, value } as FilterCondition));
    expect(compiled.sql).toContain(part);
    expect(compiled.params).toEqual(params);
    expect(compiled.needs).toEqual(needs);
    // Its own brackets, so what stands beside it is ANDed to all of it.
    expect(compiled.sql).toMatch(/^\(.*\)$/s);
  });

  it('has a case for every field and operator the API takes', () => {
    const wanted = Object.entries(NETWORK_ASSET_FILTER_RULES)
      .flatMap(([field, rule]) => (rule.where === 'printers' ? [] : rule.operators.map((operator) => `${field} ${operator}`)));
    expect(new Set(CASES.map(([field, operator]) => `${field} ${operator}`))).toEqual(new Set(wanted));
  });

  it('nests groups, each in brackets, and adds up what they join', () => {
    const { sql: text, params, needs } = compile(all(
      { field: 'type', operator: 'equals', value: 'nas' },
      { operator: 'OR', conditions: [
        { field: 'collection', operator: 'equals', value: 'failing' },
        all({ field: 'linked', operator: 'equals', value: true }, { field: 'approval', operator: 'equals', value: 'pending' }),
      ] },
    ));
    expect(text).toMatch(/^\(\(.* = \$1\) AND \(\(.* = \$2\) OR \(\(.* IS NOT NULL\) AND \(.* = \$3\)\)\)\)$/s);
    expect(params).toEqual(['nas', 'failing', 'pending']);
    expect(needs).toEqual(['linkedDevice', 'snmp']);
  });

  it.each<[string, FilterCondition]>([
    ['an unknown field', { field: 'colour', operator: 'equals', value: 'red' }],
    ['a field of Printers', { field: 'printerState', operator: 'equals', value: 'low' }],
    ['an operator the field does not take', { field: 'network', operator: 'notEquals', value: 'none' }],
    ['a value the field does not have', { field: 'approval', operator: 'equals', value: 'maybe' }],
    ['a value that is no id', { field: 'organization', operator: 'equals', value: 'A' }],
    ['an empty list', { field: 'type', operator: 'in', value: [] }],
  ])('refuses %s with its name, also inside a group', (_name, condition) => {
    for (const filter of [all(condition), { operator: 'OR' as const, conditions: [all(condition)] }]) {
      expect(refusal(filter)).toMatchObject({
        status: 400, errorCode: ERROR_CODES.INVALID_LIST_QUERY, message: expect.stringContaining(`"${condition.field}"`),
        details: { path: ['filter'] },
      });
    }
  });

  it('reads the scanned ranges once, before the statement, however often the filter names "outside"', () => {
    const outside: FilterCondition = { field: 'network', operator: 'in', value: Array.from({ length: 300 }, () => 'outside') };
    const nested = all(outside, { operator: 'OR', conditions: [outside, all(outside, { field: 'network', operator: 'equals', value: 'outside' })] });
    const compiled = compile(nested);
    expect(compiled.with.match(/THE_RANGES/g)).toHaveLength(1);
    expect(compiled.sql).not.toContain('THE_RANGES');
    // One comparison for each condition: a value that is repeated in a list counts once.
    expect(compiled.sql.match(/FROM scanned_ranges/g)).toHaveLength(4);
    expect(compile(all({ field: 'network', operator: 'equals', value: 'none' })).with).toBe('');
    expect(compile(null).with).toBe('');
  });

  it('never answers "outside" without the scanned ranges', () => {
    const outside = all({ field: 'network', operator: 'equals', value: 'outside' });
    expect(() => compileNetworkAssetFilter(outside, { ...ctx, ranges: null })).toThrow(/ranges/);
  });
});
