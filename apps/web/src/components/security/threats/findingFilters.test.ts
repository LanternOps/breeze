import { afterEach, describe, expect, it } from 'vitest';
import { findingListQuerySchema, type FilterCondition, type FilterConditionGroup } from '@breeze/shared';
import { fieldLookup, fieldsToAdd } from '../../shared/filter/fieldLookup';
import type { ListQueryState } from '../../shared/list/types';
import { encodeListFilter, parseListHash } from '../../shared/list/useListHashState';
import { ALL_STATES, filterOf, findingFilterFields, findingFilterSupports, findingRequest } from './findingFilters';

const DEVICE = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const ORG = '4f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const where = (field: string, operator: string, value: unknown) => ({ field, operator, value }) as FilterCondition;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });
const key = (k: string) => k;
const supports = findingFilterSupports(key);
const refusedBy = (rule: typeof supports, filter: FilterConditionGroup) => {
  const answer = rule(filter);
  return answer.ok ? [] : answer.unsupported.map(({ path, reason }) => [path.join('.'), reason.split('.').at(-1)]);
};
const state = (over: Partial<ListQueryState> = {}): ListQueryState => ({ filter: null, search: '', sort: null, page: 1, pageSize: 50, ...over });
const ask = (over: Partial<ListQueryState> = {}, fixed: Parameters<typeof findingRequest>[1] = {}) =>
  Object.fromEntries(findingRequest(state(over), fixed));
/** Through the link and back, as every filter of the list goes. */
const throughLink = (filter: FilterConditionGroup) => parseListHash(`#filters=${encodeListFilter(filter)}`).filter;
const DEFAULTS = { state: 'open,in_progress', sort: 'severity', dir: 'desc', page: '1', limit: '50' };
const BREEZE = where('source', 'equals', 'breeze');

describe('a filter becomes the request', () => {
  const { state: _open, ...named } = DEFAULTS;
  it.each<[FilterCondition[], Record<string, string>]>([
    [[where('state', 'equals', 'contained')], { ...DEFAULTS, state: 'contained' }],
    [[where('state', 'in', ['open', 'closed'])], { ...DEFAULTS, state: 'open,closed' }],
    [[where('status', 'equals', 'removed')], { ...named, status: 'removed' }],
    // Not a closed set: a vendor may have a word that Breeze does not know.
    [[where('status', 'in', ['allowed', 'auto-remediated'])], { ...named, status: 'allowed,auto-remediated' }],
    [[where('state', 'equals', 'closed'), where('status', 'equals', 'removed')], { ...DEFAULTS, state: 'closed', status: 'removed' }],
    [[where('severity', 'in', ['critical', 'unknown'])], { ...DEFAULTS, severity: 'critical,unknown' }],
    [[where('source', 'in', ['sentinelone', 'emsisoft'])], { ...DEFAULTS, source: 'sentinelone,emsisoft' }],
    [[BREEZE, where('category', 'equals', 'trojan')], { ...DEFAULTS, source: 'breeze', category: 'trojan' }],
    [[where('source', 'in', ['breeze']), where('category', 'equals', 'pua')], { ...DEFAULTS, source: 'breeze', category: 'pua' }],
    [[where('deviceId', 'equals', DEVICE)], { ...DEFAULTS, deviceId: DEVICE }],
    [[where('orgId', 'equals', ORG)], { ...DEFAULTS, orgId: ORG }],
    [[where('hasIncident', 'equals', false)], { ...DEFAULTS, hasIncident: 'false' }],
    [[where('disconnected', 'equals', true)], { ...DEFAULTS, disconnected: 'true' }],
  ])('%j', (conditions, expected) => {
    const filter = throughLink(and(...conditions));
    expect(filter).not.toBeNull();
    expect(supports(filter!)).toEqual({ ok: true });
    const sent = ask({ filter });
    expect(sent).toEqual(expected);
    // The server's own schema takes what is sent.
    expect(findingListQuerySchema.safeParse(sent).success).toBe(true);
  });

  it('no state and no status in the filter asks for open and in progress', () => {
    expect(ask()).toEqual(DEFAULTS);
    expect(ask({ filter: and(where('severity', 'equals', 'high')) }).state).toBe('open,in_progress');
  });

  it('search, sort, page and size', () => {
    const sent = ask({ search: ' a,b & c ', sort: { key: 'detectedAt', dir: 'asc' }, page: 3, pageSize: 25 });
    expect(sent).toEqual({ ...DEFAULTS, search: 'a,b & c', sort: 'detectedAt', dir: 'asc', page: '3', limit: '25' });
    expect(ask({ search: '   ' })).toEqual(DEFAULTS);
    // A column that the server cannot sort by, from an edited link.
    expect(ask({ sort: { key: 'title', dir: 'asc' } })).toEqual(DEFAULTS);
    expect(ask({ sort: { key: 'severity', dir: 'asc' } }).dir).toBe('asc');
  });

  it('the organization and the device that the page is fixed to', () => {
    expect(ask({}, { orgId: ORG, deviceId: DEVICE })).toEqual({ ...DEFAULTS, orgId: ORG, deviceId: DEVICE });
  });
});

describe('the found date is a day of the person', () => {
  const zone = process.env.TZ;
  afterEach(() => { process.env.TZ = zone; });
  const days = (operator: string, value: unknown) => {
    const { from, to } = ask({ filter: throughLink(and(where('detectedAt', operator, value))) });
    return [from, to];
  };

  it.each([
    // The clocks go forward on this day: it has 23 hours.
    ['America/New_York', '2026-03-08', '2026-03-08', '2026-03-08T05:00:00.000Z', '2026-03-09T03:59:59.999Z'],
    ['Asia/Tokyo', '2026-06-01', '2026-06-02', '2026-05-31T15:00:00.000Z', '2026-06-02T14:59:59.999Z'],
  ])('%s, %s to %s', (tz, from, to, start, end) => {
    process.env.TZ = tz;
    expect(days('between', { from: new Date(from), to: new Date(to) })).toEqual([start, end]);
    expect(days('greaterThanOrEquals', from)).toEqual([start, undefined]);
    expect(days('lessThanOrEquals', to)).toEqual([undefined, end]);
  });

  it('refuses a day the server cannot hold, in the zone of the person', () => {
    const last = and(where('detectedAt', 'lessThanOrEquals', '9999-12-31'));
    process.env.TZ = 'UTC';
    expect(refusedBy(supports, last)).toEqual([]);
    expect(refusedBy(supports, and(where('detectedAt', 'greaterThanOrEquals', '0000-06-01')))).toEqual([['0', 'notHere']]);
    process.env.TZ = 'America/New_York';
    expect(refusedBy(supports, last)).toEqual([['0', 'notHere']]);
  });
});

describe('each unknown or doubled condition is refused with a reason, at its place', () => {
  it.each<[FilterConditionGroup, string[][]]>([
    [and(where('hostname', 'equals', 'x')), [['0', 'notHere']]],
    [and(where('constructor', 'equals', 'x')), [['0', 'notHere']]],
    [and(where('state', 'equals', 'active')), [['0', 'notHere']]],
    [and(where('state', 'in', [])), [['0', 'notHere']]],
    [and(where('state', 'in', ['open', 'bogus'])), [['0', 'notHere']]],
    [and(where('state', 'notEquals', 'open')), [['0', 'notHere']]],
    [and(where('severity', 'equals', 'bogus')), [['0', 'notHere']]],
    // The server refuses an unknown source.
    [and(where('source', 'in', ['breeze', 'acme'])), [['0', 'notHere']]],
    // The comma parts a list: this would ask for two words.
    [and(where('status', 'equals', 'removed,allowed')), [['0', 'notHere']]],
    [and(where('status', 'equals', ' removed')), [['0', 'notHere']]],
    [and(where('status', 'equals', 'x'.repeat(31))), [['0', 'notHere']]],
    [and(where('deviceId', 'equals', 'dev-1')), [['0', 'notHere']]],
    [and(where('orgId', 'equals', 'org-1')), [['0', 'notHere']]],
    [and(where('hasIncident', 'equals', 'yes')), [['0', 'notHere']]],
    [and(where('disconnected', 'notEquals', true)), [['0', 'notHere']]],
    [and(BREEZE, where('category', 'equals', ' ')), [['1', 'notHere']]],
    [and(where('detectedAt', 'equals', '2026-01-01')), [['0', 'notHere']]],
    [and(where('detectedAt', 'greaterThanOrEquals', '2026-02-30')), [['0', 'notHere']]],
    [and(where('detectedAt', 'between', { from: '2026-01-02', to: '2026-01-01' })), [['0', 'days']]],
    [and(where('severity', 'equals', 'high'), where('severity', 'equals', 'low')), [['1', 'twice']]],
    [or(where('severity', 'equals', 'high'), where('state', 'equals', 'open')), [['0', 'nested'], ['1', 'nested']]],
    [and(where('severity', 'equals', 'high'), and(where('state', 'equals', 'open'))), [['1.0', 'nested']]],
    [and(where('severity', 'equals', 'high'), and()), [['1', 'nested']]],
  ])('%j', (filter, expected) => {
    expect(refusedBy(supports, filter)).toEqual(expected);
  });

  it('one condition alone reads the same with OR', () => {
    expect(supports(or(where('severity', 'equals', 'high')))).toEqual({ ok: true });
  });

  it('a category goes only with the source Breeze', () => {
    const category = where('category', 'equals', 'trojan');
    expect(refusedBy(supports, and(category))).toEqual([['0', 'category']]);
    expect(refusedBy(supports, and(category, where('source', 'equals', 'huntress')))).toEqual([['0', 'category']]);
    expect(refusedBy(supports, and(category, where('source', 'in', ['breeze', 'huntress'])))).toEqual([['0', 'category']]);
    expect(refusedBy(supports, and(category, BREEZE))).toEqual([]);
  });

  it('a condition on what the page is fixed to is refused, unless it says the same', () => {
    const fixed = findingFilterSupports(key, { orgId: ORG, deviceId: DEVICE });
    expect(refusedBy(fixed, and(where('orgId', 'equals', DEVICE)))).toEqual([['0', 'pinned']]);
    expect(refusedBy(fixed, and(where('deviceId', 'equals', ORG)))).toEqual([['0', 'pinned']]);
    expect(refusedBy(fixed, and(where('orgId', 'equals', ORG), where('deviceId', 'equals', DEVICE.toUpperCase())))).toEqual([]);
  });
});

describe('the fields of the bar', () => {
  const lookup = fieldLookup(findingFilterFields(key));
  const offered = (filter: FilterConditionGroup | null) => fieldsToAdd(lookup, filter, supports).map((field) => field.key);

  it('offers every field that the request has, the category only with source Breeze', () => {
    expect(offered(null).sort()).toEqual(['detectedAt', 'deviceId', 'disconnected', 'hasIncident', 'orgId', 'severity', 'source', 'state', 'status']);
    expect(offered(and(BREEZE))).toContain('category');
    expect(offered(and(where('source', 'equals', 'sentinelone')))).not.toContain('category');
  });

  it('offers no value that would be refused', () => {
    for (const field of lookup.offered) {
      for (const value of field.enumValues ?? []) {
        const extra = field.key === 'category' ? [BREEZE] : [];
        expect(refusedBy(supports, and(...extra, where(field.key, 'equals', value))), `${field.key} = ${value}`).toEqual([]);
      }
    }
  });
});

describe('filterOf', () => {
  it('one value reads "is", several "is any of", none is no condition', () => {
    expect(filterOf({ source: ['breeze'], state: ALL_STATES, status: [], severity: undefined, category: 'pup', deviceId: DEVICE, hasIncident: false, disconnected: true })).toEqual(
      and(BREEZE, where('state', 'in', ['open', 'in_progress', 'contained', 'closed']), where('category', 'equals', 'pup'),
        where('deviceId', 'equals', DEVICE), where('hasIncident', 'equals', false), where('disconnected', 'equals', true)),
    );
    expect(filterOf({ status: ['removed'], severity: ['high', 'low'] })).toEqual(and(where('status', 'equals', 'removed'), where('severity', 'in', ['high', 'low'])));
    expect(encodeListFilter(filterOf({}))).toBe('');
  });

  it('makes only what the list takes', () => {
    expect(supports(filterOf({ source: ['breeze'], state: ALL_STATES, status: ['allowed'], severity: ['info'], category: 'pup', deviceId: DEVICE, hasIncident: true, disconnected: false }))).toEqual({ ok: true });
  });
});
