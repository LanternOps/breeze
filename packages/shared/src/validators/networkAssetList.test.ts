import { describe, expect, it } from 'vitest';
import {
  NETWORK_ASSET_APPROVALS,
  NETWORK_ASSET_MONITORING,
  NETWORK_ASSET_TYPES,
  SNMP_COLLECTION_STATES,
} from '../types/networkAssetList';
import type { FilterCondition, FilterConditionGroup, FilterOperator } from '../types/filters';
import { DEVICE_LIST_PAGE_SIZES } from '../types/deviceList';
import {
  NETWORK_ASSET_FILTER_RULES,
  checkNetworkAssetFilter,
  networkAssetListQuerySchema,
  networkAssetSummaryQuerySchema,
} from './networkAssetList';

const ID = '3f2b8c1e-0000-4000-8000-000000000001';
const OTHER = '3f2b8c1e-0000-4000-8000-000000000002';
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const is = (field: string, operator: FilterOperator, value: unknown): FilterCondition =>
  ({ field, operator, value }) as FilterCondition;

const ONE_OF: FilterOperator[] = ['equals', 'notEquals', 'in', 'notIn'];
const TEXT: FilterOperator[] = ['contains', 'notContains', 'isEmpty', 'isNotEmpty'];
const PRINTER_STATES = ['critical', 'low', 'not_reporting', 'no_supply_data', 'ok', 'not_monitored'];

/** The filter table of the plan: field, operators, good single values, bad single values, who asks. */
const TABLE: Array<[string, FilterOperator[], unknown[], unknown[], 'api' | 'printers' | 'both']> = [
  ['organization', ONE_OF, [ID], ['contoso', '', 7, null], 'both'],
  ['site', ONE_OF, [ID], ['a', ID.slice(1)], 'both'],
  ['profile', ONE_OF, [ID], ['gone'], 'api'],
  ['type', ONE_OF, [...NETWORK_ASSET_TYPES], ['bogus', 'Printer', 'constructor'], 'api'],
  ['approval', ONE_OF, [...NETWORK_ASSET_APPROVALS], ['bogus'], 'api'],
  ['monitoring', ONE_OF, [...NETWORK_ASSET_MONITORING], ['configured'], 'api'],
  ['collection', ONE_OF, [...SNMP_COLLECTION_STATES], ['attention'], 'api'],
  ['network', ['equals', 'in'],
    ['10.0.0.0/24', '10.0.0.5/24', '0.0.0.0/0', '10.0.0.5', '2001:db8::/32', '2001:db8::1', '::1', 'none', 'outside'],
    ['10.0.0.0/33', '10.0.0', '10.0.0.256', '10.0.0.0/', '/24', '10.0.0.0/2 4', ' 10.0.0.5', '10.0.0.5/-1', '2001:db8::/129', 'fe80::1%eth0', '2001:db8:::1', 'other', '', 10],
    'api'],
  ['lastSeen', ['before', 'after'],
    ['2026-01-01', '2024-02-29', '2026-01-01T10:00', '2026-01-01T10:00:00.000Z', new Date(0)],
    ['yesterday-ish', '', '2026-02-30', '2026-02-30T10:00:00Z', '2026-01-01T25:00', '2026-01-01T10:00:00+02:00', '0000-01-01', 5, new Date('x')],
    'api'],
  ['lastSeen', ['withinLast', 'notWithinLast'],
    [{ amount: 7, unit: 'days' }, { amount: 1, unit: 'minutes' }, { amount: 0.5, unit: 'hours' },
      { amount: 36_500, unit: 'days' }, { amount: 5_214, unit: 'weeks' }, { amount: 1_216, unit: 'months' }],
    ['7 days', { amount: 0, unit: 'days' }, { amount: -1, unit: 'days' }, { amount: 1, unit: 'years' }, { amount: 1, unit: 'constructor' }, { amount: 36_501, unit: 'days' }, { amount: 5_215, unit: 'weeks' }, { amount: 1_217, unit: 'months' },
      { amount: '7', unit: 'days' }, null],
    'api'],
  ['linked', ['equals'], [true, false], ['yes', 1, null], 'api'],
  ['manufacturer', ['contains', 'notContains'], ['HP', '100%_\\'], ['', '  ', 5, 'a\u0000b', '\ud800'], 'api'],
  ['tags', ['contains', 'notContains'], ['floor 2'], [''], 'api'],
  ['printerState', ONE_OF, PRINTER_STATES, ['attention'], 'printers'],
  ['runsOutWithinDays', ['lessThanOrEquals'], [0, 14], [-1, Number.NaN, Number.POSITIVE_INFINITY, '14'], 'printers'],
  ['model', ['contains', 'notContains'], ['LaserJet'], [''], 'printers'],
];
const LISTS = new Set<FilterOperator>(['in', 'notIn']);
const sidesOf = (where: 'api' | 'printers' | 'both') => (where === 'both' ? (['api', 'printers'] as const) : ([where] as const));
const rows = TABLE.flatMap(([field, operators, good, bad, where]) =>
  operators.map((operator) => ({ field, operator, good, bad, where })));

describe('NETWORK_ASSET_TYPES', () => {
  it('holds the 14 values of discovered_asset_type, in its order', () => {
    expect(NETWORK_ASSET_TYPES).toEqual([
      'workstation', 'server', 'printer', 'router', 'switch', 'firewall', 'access_point', 'phone', 'iot', 'camera',
      'nas', 'unknown', 'website', 'service',
    ]);
    expect(new Set(NETWORK_ASSET_TYPES).size).toBe(14);
  });
});

describe('NETWORK_ASSET_FILTER_RULES', () => {
  it('has the fields, operators and sides of the table', () => {
    const expected = new Map<string, { operators: FilterOperator[]; where: string }>();
    for (const [field, operators, , , where] of TABLE) {
      expected.set(field, { operators: [...(expected.get(field)?.operators ?? []), ...operators], where });
    }
    for (const field of ['manufacturer', 'tags', 'model']) expected.get(field)!.operators = TEXT;
    expect(Object.keys(NETWORK_ASSET_FILTER_RULES).sort()).toEqual([...expected.keys()].sort());
    for (const [field, rule] of Object.entries(NETWORK_ASSET_FILTER_RULES)) {
      expect({ field, operators: [...rule.operators].sort(), where: rule.where })
        .toEqual({ field, operators: [...expected.get(field)!.operators].sort(), where: expected.get(field)!.where });
    }
  });

  it('names the allowed values of every field with a fixed choice', () => {
    expect(NETWORK_ASSET_FILTER_RULES.type.values).toEqual(NETWORK_ASSET_TYPES);
    expect(NETWORK_ASSET_FILTER_RULES.approval.values).toEqual(NETWORK_ASSET_APPROVALS);
    expect(NETWORK_ASSET_FILTER_RULES.monitoring.values).toEqual(NETWORK_ASSET_MONITORING);
    expect(NETWORK_ASSET_FILTER_RULES.collection.values).toEqual(SNMP_COLLECTION_STATES);
    expect([...NETWORK_ASSET_FILTER_RULES.printerState.values!].sort()).toEqual([...PRINTER_STATES].sort());
    expect(NETWORK_ASSET_FILTER_RULES.site.values).toBeUndefined();
  });
});

describe('checkNetworkAssetFilter', () => {
  it.each(rows)('$field $operator takes each good value', ({ field, operator, good, where }) => {
    for (const side of sidesOf(where)) {
      for (const value of good) {
        expect(checkNetworkAssetFilter(and(is(field, operator, LISTS.has(operator) ? [value] : value)), side), JSON.stringify(value)).toBeNull();
      }
      if (LISTS.has(operator)) expect(checkNetworkAssetFilter(and(is(field, operator, good)), side)).toBeNull();
    }
  });

  it.each(rows)('$field $operator refuses each bad value and names the field', ({ field, operator, good, bad, where }) => {
    for (const side of sidesOf(where)) {
      for (const value of bad) {
        const issue = checkNetworkAssetFilter(and(is(field, operator, LISTS.has(operator) ? [good[0], value] : value)), side);
        expect(issue, JSON.stringify(value)).toEqual({ field, reason: expect.stringMatching(/\S/) });
      }
      // One value where a list belongs, and a list where one value belongs.
      expect(checkNetworkAssetFilter(and(is(field, operator, LISTS.has(operator) ? good[0] : [good[0]])), side)?.field).toBe(field);
      expect(checkNetworkAssetFilter(and(is(field, operator, undefined)), side)?.field).toBe(field);
      if (LISTS.has(operator)) expect(checkNetworkAssetFilter(and(is(field, operator, [])), side)?.field).toBe(field);
    }
  });

  it.each(['manufacturer', 'tags'])('%s isEmpty and isNotEmpty read no value', (field) => {
    for (const operator of ['isEmpty', 'isNotEmpty'] as const) {
      for (const value of ['', null, undefined]) expect(checkNetworkAssetFilter(and(is(field, operator, value)), 'api')).toBeNull();
    }
  });

  it('refuses an operator the field does not take', () => {
    expect(checkNetworkAssetFilter(and(is('network', 'notEquals', '10.0.0.0/24')), 'api')?.field).toBe('network');
    expect(checkNetworkAssetFilter(and(is('linked', 'notEquals', true)), 'api')?.field).toBe('linked');
    expect(checkNetworkAssetFilter(and(is('type', 'contains', 'printer')), 'api')?.field).toBe('type');
  });

  it.each(['reachability', 'constructor', '__proto__', 'Type'])('refuses the unknown field %s', (field) => {
    expect(checkNetworkAssetFilter(and(is(field, 'equals', 'x')), 'api')).toEqual({ field, reason: expect.any(String) });
  });

  it('refuses a field of the other side', () => {
    for (const { field, operator, good, where } of rows.filter((r) => r.where !== 'both')) {
      const value = LISTS.has(operator) ? good : good[0];
      expect(checkNetworkAssetFilter(and(is(field, operator, value)), where === 'api' ? 'printers' : 'api')?.field).toBe(field);
    }
  });

  it('looks into nested groups and names the first thing refused', () => {
    const nested = and(
      is('type', 'equals', 'printer'),
      { operator: 'OR', conditions: [is('site', 'in', [ID, OTHER]), and(is('approval', 'equals', 'bogus'))] },
      is('monitoring', 'equals', 'bogus'),
    );
    expect(checkNetworkAssetFilter(nested, 'api')?.field).toBe('approval');
  });
});

describe('networkAssetListQuerySchema', () => {
  const read = (query: Record<string, string>) => networkAssetListQuerySchema.safeParse(query);
  const refusedAt = (query: Record<string, string>) => read(query).error?.issues[0]?.path[0];
  const filter = and(is('type', 'equals', 'printer'), is('lastSeen', 'withinLast', { amount: 7, unit: 'days' }));

  it('fills in the defaults', () => {
    expect(read({}).data).toEqual({ monitored: false, sortBy: 'lastSeen', sortDir: 'desc', page: 1, limit: 50, includeTotal: true });
  });

  it('reads every parameter', () => {
    expect(read({
      orgId: ID, siteId: OTHER, monitored: 'true', search: '  00:11 ', filter: JSON.stringify(filter),
      sortBy: 'name', sortDir: 'asc', page: '3', limit: '100', includeTotal: 'false',
    }).data).toEqual({
      orgId: ID, siteId: OTHER, monitored: true, search: '00:11', filter,
      sortBy: 'name', sortDir: 'asc', page: 3, limit: 100, includeTotal: false,
    });
  });

  it('takes the page sizes of the lists and no other', () => {
    for (const limit of DEVICE_LIST_PAGE_SIZES) expect(read({ limit: String(limit) }).data?.limit).toBe(limit);
    for (const limit of ['30', '0', '-10', 'x', '']) expect(refusedAt({ limit })).toBe('limit');
  });

  it.each(['0', '-1', '1.5', 'x', '', '10001'])('refuses page %j', (page) => {
    expect(refusedAt({ page })).toBe('page');
  });

  it.each([
    ['not JSON', '{'],
    ['empty', ''],
    ['JSON that is no group', '[]'],
    ['a condition without a group', JSON.stringify(is('type', 'equals', 'printer'))],
    ['an empty group', JSON.stringify(and())],
    ['too long', JSON.stringify(and(is('manufacturer', 'contains', 'x'.repeat(8000))))],
    ['too many conditions', JSON.stringify(and(...Array.from({ length: 21 }, () => is('type', 'equals', 'printer'))))],
    ['too deep', JSON.stringify(and(and(and(and(is('type', 'equals', 'printer'))))))],
  ])('refuses a filter that is %s', (_name, raw) => {
    expect(refusedAt({ filter: raw })).toBe('filter');
  });

  it('refuses a filter list over the bound of the lists', () => {
    // 501 short values stay under 8,000 characters, so it is the bound that refuses.
    const raw = JSON.stringify(and(is('type', 'in', Array.from({ length: 501 }, () => 'nas'))));
    expect(raw.length).toBeLessThan(8000);
    expect(refusedAt({ filter: raw })).toBe('filter');
  });

  it('leaves the fields of the filter and the sort key to the read, which names them', () => {
    expect(read({ filter: JSON.stringify(and(is('bogus', 'equals', 'x'))), sortBy: 'bogus' }).success).toBe(true);
  });

  it('reads a blank search as none, and refuses one that is too long or holds NUL', () => {
    expect(read({ search: '  ' }).data?.search).toBeUndefined();
    expect(read({ search: 'x'.repeat(200) }).success).toBe(true);
    expect(refusedAt({ search: 'x'.repeat(201) })).toBe('search');
    expect(refusedAt({ search: 'a\u0000' })).toBe('search');
  });

  it('refuses a malformed id, flag or direction', () => {
    expect(refusedAt({ orgId: 'x' })).toBe('orgId');
    expect(refusedAt({ siteId: 'x' })).toBe('siteId');
    expect(refusedAt({ monitored: 'yes' })).toBe('monitored');
    expect(refusedAt({ includeTotal: '0' })).toBe('includeTotal');
    expect(refusedAt({ sortDir: 'up' })).toBe('sortDir');
  });
});

describe('networkAssetSummaryQuerySchema', () => {
  it('takes three optional ids', () => {
    expect(networkAssetSummaryQuerySchema.parse({})).toEqual({});
    expect(networkAssetSummaryQuerySchema.parse({ orgId: ID, siteId: ID, profileId: OTHER })).toEqual({ orgId: ID, siteId: ID, profileId: OTHER });
    for (const key of ['orgId', 'siteId', 'profileId']) {
      expect(networkAssetSummaryQuerySchema.safeParse({ [key]: 'x' }).error?.issues[0]?.path).toEqual([key]);
    }
  });
});
