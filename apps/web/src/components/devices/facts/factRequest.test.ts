import { describe, expect, it } from 'vitest';
import { DEVICE_FACT_FAMILIES, DEVICE_FACTS, type DeviceFactsAnswer, type DeviceListQuery, type FilterConditionGroup } from '@breeze/shared';
import { factFamilyOfSort, factFilterFields, factInRules, pageInclude, supportsFacts, withFactInclude, type FactOffer } from './factRequest';

const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const is = (field: string, value: unknown = true) => ({ field, operator: 'equals', value }) as FilterConditionGroup['conditions'][number];
const answer = (families: DeviceFactsAnswer['families'], limits: Partial<DeviceFactsAnswer['limits']> = {}): FactOffer => ({
  answer: { families, searchAlso: [], limits: { projections: 3, exportProjectionColumns: 24, classAllSort: false, ...limits } },
});
const LIST = { list: true, group: false };
const BOTH = answer({ security: LIST, onedrive: LIST });
const NONE: FactOffer = { answer: null };
const QUERY: DeviceListQuery = { scope: {}, class: 'agent', page: 1, pageSize: 50 };
const names = (query: DeviceListQuery) => query.include?.map((entry) => entry.name);
const ask = (query: Partial<DeviceListQuery>, opts: { page?: string[]; columns?: Parameters<typeof withFactInclude>[1]['columnFamilies']; offer?: FactOffer } = {}) =>
  withFactInclude({ ...QUERY, ...query }, { page: new Set(opts.page), columnFamilies: opts.columns ?? [], offer: opts.offer ?? BOTH });

describe('withFactInclude', () => {
  it('no projection until a fact is shown, sorted by or filtered by', () => {
    const plain = { ...QUERY, filter: and(is('status', 'online')), sort: { key: 'hostname', dir: 'asc' } } as DeviceListQuery;
    expect(ask(plain)).toEqual(plain);
    expect(ask({}, { columns: ['onedrive'] }).include).toEqual([{ name: 'onedrive', args: {} }]);
    expect(names(ask({ sort: { key: 'securityStatus.firewallEnabled', dir: 'asc' } }))).toEqual(['securityStatus']);
    expect(names(ask({ filter: and(is('status'), { operator: 'OR', conditions: [is('onedrive.signedIn')] }) }))).toEqual(['onedrive']);
    // Once, however often it is used.
    expect(names(ask({ filter: and(is('securityStatus.reported')), sort: { key: 'securityStatus.provider', dir: 'asc' } }, { columns: ['security', 'security'] })))
      .toEqual(['securityStatus']);
  });

  it('a query asked again without the fact names it no more', () => {
    const shown = ask({}, { columns: ['security'] });
    expect(ask(shown)).toEqual(QUERY);
  });

  it('never more projections than the limit: the filter first, then the sort, then the columns in order', () => {
    const page = ['patch', 'software'];
    const include = page.map((name) => ({ name, args: {} }));
    expect(names(ask({ include }, { page, columns: ['onedrive', 'security'] }))).toEqual([...page, 'onedrive']);
    const sorted = ask({ include, sort: { key: 'securityStatus.provider', dir: 'asc' } }, { page, columns: ['onedrive'] });
    expect(names(sorted)).toEqual([...page, 'securityStatus']);
    const filtered = ask({ include, filter: and(is('onedrive.signedIn')), sort: { key: 'securityStatus.provider', dir: 'asc' } }, { page });
    expect(names(filtered)).toEqual([...page, 'onedrive']);
    // The server refuses a sort whose projection is not named.
    expect(filtered.sort).toBeUndefined();
    const wide = answer({ security: LIST, onedrive: LIST }, { projections: 8 });
    expect(names(ask({ include }, { page, columns: ['onedrive', 'security'], offer: wide }))).toEqual([...page, 'onedrive', 'securityStatus']);
  });

  it("a family's sort key that is no fact keeps its place: after the filter, before the columns", () => {
    const sort = { key: 'onedrive.kfmShare', dir: 'desc' } as const;
    expect(ask({ sort })).toEqual({ ...QUERY, sort, include: [{ name: 'onedrive', args: {} }] });
    const page = ['patch', 'software'];
    const include = page.map((name) => ({ name, args: {} }));
    const sorted = ask({ include, sort }, { page, columns: ['security'] });
    expect([names(sorted), sorted.sort]).toEqual([[...page, 'onedrive'], sort]);
    const filtered = ask({ include, sort, filter: and(is('securityStatus.reported')) }, { page, columns: ['onedrive'] });
    expect([names(filtered), filtered.sort]).toEqual([[...page, 'securityStatus'], undefined]);
  });

  it("the page's own include is never duplicated or dropped", () => {
    const own = { name: 'securityStatus', args: {} };
    const ring = { name: 'patch', args: { ringId: 'r1' } };
    const asked = ask({ include: [ring, own] }, { page: ['patch', 'securityStatus'], columns: ['security'], offer: NONE });
    expect(asked.include).toEqual([ring, own]);
    expect(pageInclude([own], 'security')).toEqual([own]);
    expect(pageInclude([ring], 'security')).toEqual([ring, own]);
    expect(pageInclude(undefined, 'security')).toEqual([own]);
    expect(pageInclude(undefined, undefined)).toBeUndefined();
  });

  it('a family the server did not name is not asked for', () => {
    const only = answer({ security: LIST, onedrive: { list: false, group: false } });
    expect(names(ask({}, { columns: ['security', 'onedrive', 'cis'], offer: only }))).toEqual(['securityStatus']);
    expect(ask({ sort: { key: 'onedrive.driftCount', dir: 'desc' } }, { offer: only })).toEqual(QUERY);
    expect(ask({}, { columns: ['security'], offer: NONE })).toEqual(QUERY);
    expect(names(ask({}, { columns: ['security'], offer: { ...NONE, own: 'security' } }))).toEqual(['securityStatus']);
  });
});

describe('factFamilyOfSort', () => {
  it("finds every key of each family's list, and no other", () => {
    for (const family of DEVICE_FACT_FAMILIES) {
      for (const key of DEVICE_FACTS[family].sortKeys) expect(factFamilyOfSort(key), key).toBe(family);
    }
    for (const key of [undefined, 'hostname', 'patch.pending', 'custom.cost_center', 'onedrive.reported']) expect(factFamilyOfSort(key), key).toBeUndefined();
  });
});

describe('supportsFacts', () => {
  const check = (filter: FilterConditionGroup, offer: FactOffer, page: string[] = []) =>
    supportsFacts(filter, { page: new Set(page), offer, unknown: (field) => `unknown ${field}`, full: 'full' });

  it('refuses each condition on a fact the server did not name, at any depth, and no other', () => {
    const filter = and(is('status'), is('securityStatus.provider', 'eset'), { operator: 'OR', conditions: [is('hostname'), is('onedrive.reported')] });
    expect(check(filter, BOTH)).toEqual({ ok: true });
    expect(check(filter, NONE)).toEqual({
      ok: false,
      unsupported: [{ path: [1], reason: 'unknown securityStatus.provider' }, { path: [2, 1], reason: 'unknown onedrive.reported' }],
    });
    expect(check(filter, NONE, ['securityStatus', 'onedrive'])).toEqual({ ok: true });
    // Not a fact: the server says what it thinks of it, as before.
    expect(check(and(is('securityStatus.riskLevel', 'high'), is('patch.failed', 1)), NONE)).toEqual({ ok: true });
  });

  it('refuses a fact that does not fit beside what the list always loads', () => {
    const filter = and(is('onedrive.reported'), is('securityStatus.reported'));
    expect(check(filter, BOTH, ['patch', 'software'])).toEqual({ ok: false, unsupported: [{ path: [1], reason: 'full' }] });
  });
});

describe('factFilterFields', () => {
  const labels = {
    'securityStatus.antivirusStatus': { label: 'Antivirus status', values: { protected: 'Protected' } },
    'securityStatus.localAccounts': { label: 'Local accounts' },
  };
  const fieldsOf = (offer: FactOffer) => factFilterFields('security', offer, labels, 'Security');

  it('fields left out of the answer are not offered', () => {
    expect(fieldsOf(NONE)).toEqual([]);
    expect(fieldsOf(answer({ onedrive: LIST }))).toEqual([]);
    expect(fieldsOf(answer({ security: { list: false, group: true } }))).toEqual([]);
    expect(fieldsOf(BOTH).map((field) => [field.key, field.label, field.categoryLabel])).toEqual([
      ['securityStatus.antivirusStatus', 'Antivirus status', 'Security'],
      ['securityStatus.localAccounts', 'Local accounts', 'Security'],
    ]);
    expect(fieldsOf(BOTH)[0]).toMatchObject({ enumValues: ['protected', 'unprotected', 'unknown'], enumLabels: { protected: 'Protected' } });
  });

  it('newOperators are offered only when the server names the family', () => {
    const accounts = (offer: FactOffer) => fieldsOf(offer).find((field) => field.key === 'securityStatus.localAccounts')!.operators;
    expect(accounts({ ...NONE, own: 'security' })).not.toContain('isNull');
    expect(accounts({ ...NONE, own: 'security' })).toContain('greaterThan');
    expect(accounts({ ...BOTH, own: 'security' })).toEqual(expect.arrayContaining(['greaterThan', 'isNull', 'isNotNull']));
  });

  it('a fact can be in a rule once the server takes the family there, compared as a rule can', () => {
    const open = answer({ security: { list: true, group: true }, onedrive: { list: true, group: true } });
    expect(fieldsOf(BOTH).some((field) => field.inRules)).toBe(false);
    expect(fieldsOf(open).every((field) => field.inRules)).toBe(true);
    const lastReport = (operator: string) => ({ field: 'onedrive.lastReportedAt', operator, value: '2026-01-01' }) as never;
    expect([factInRules(lastReport('withinLast'), open), factInRules(lastReport('before'), open), factInRules(lastReport('withinLast'), BOTH)])
      .toEqual([true, false, false]);
    expect(factInRules(is('patch.failed') as never, open)).toBe(false);
  });
});
