import { describe, expect, it } from 'vitest';
import { MONITOR_KINDS, type FilterCondition, type FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import type { MonitorRow } from './monitorListActions';
import { hashAcrossOrgSwitch, hashForView, matchesMonitor, monitorFilterSupports, viewFromHash } from './monitorFilterQuery';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const monitor = (over: Partial<MonitorRow> = {}): MonitorRow => ({
  id: 'm', name: 'Disk usage', kind: 'disk', severity: 'high', enabled: true, orgId: ORG_A, partnerId: null, ...over,
});
const where = (field: string, operator: string, value: unknown) => ({ field, operator, value }) as FilterCondition;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });
const matches = (row: MonitorRow, filter: FilterConditionGroup | null, search = '', texts: string[] = [row.name]) =>
  matchesMonitor(row, { filter, search }, texts);

describe('matchesMonitor', () => {
  it.each([
    ['severity', 'equals', 'high', { severity: 'high' }, { severity: 'low' }],
    ['severity', 'in', ['high', 'critical'], { severity: 'critical' }, { severity: 'low' }],
    ['severity', 'notEquals', 'high', { severity: 'low' }, { severity: 'high' }],
    ['severity', 'notIn', ['high', 'critical'], { severity: 'low' }, { severity: 'critical' }],
    ['kind', 'equals', 'disk', { kind: 'disk' }, { kind: 'offline' }],
    ['kind', 'in', ['disk', 'cpu'], { kind: 'cpu' }, { kind: 'offline' }],
    ['kind', 'notEquals', 'disk', { kind: 'offline' }, { kind: 'disk' }],
    ['kind', 'notIn', ['disk', 'cpu'], { kind: 'offline' }, { kind: 'cpu' }],
    ['owner', 'equals', 'partner', { orgId: null, partnerId: 'p' }, { orgId: ORG_A }],
    ['owner', 'equals', ORG_A, { orgId: ORG_A }, { orgId: ORG_B }],
    ['owner', 'in', ['partner', ORG_B], { orgId: ORG_B }, { orgId: ORG_A }],
    ['owner', 'notEquals', 'partner', { orgId: ORG_A }, { orgId: null, partnerId: 'p' }],
    ['owner', 'notIn', [ORG_A], { orgId: null, partnerId: 'p' }, { orgId: ORG_A }],
    ['enabled', 'equals', true, { enabled: true }, { enabled: false }],
    ['enabled', 'equals', false, { enabled: false }, { enabled: true }],
    ['enabled', 'equals', 'false', { enabled: false }, { enabled: true }],
  ])('%s %s %j', (field, operator, value, kept, left) => {
    const filter = and(where(field, operator, value));
    expect(matches(monitor(kept as Partial<MonitorRow>), filter)).toBe(true);
    expect(matches(monitor(left as Partial<MonitorRow>), filter)).toBe(false);
  });

  it('reads an owner id in any letter case', () => {
    const id = 'abcdefab-1111-4111-8111-111111111111';
    expect(matches(monitor({ orgId: id }), and(where('owner', 'equals', id.toUpperCase())))).toBe(true);
  });

  it('joins with AND, OR and nested groups', () => {
    const high = where('severity', 'equals', 'high');
    const disabled = where('enabled', 'equals', false);
    expect(matches(monitor(), and(high, disabled))).toBe(false);
    expect(matches(monitor(), or(high, disabled))).toBe(true);
    expect(matches(monitor({ kind: 'cpu' }), and(where('kind', 'equals', 'disk'), or(high, disabled)))).toBe(false);
    expect(matches(monitor(), and(where('kind', 'equals', 'disk'), or(high, disabled)))).toBe(true);
  });

  it('searches each text of the row on its own, whatever the case and the spaces around', () => {
    const texts = ['Disk usage', 'Contoso'];
    expect(matches(monitor(), null, '  dISK ', texts)).toBe(true);
    expect(matches(monitor(), null, 'contoso', texts)).toBe(true);
    expect(matches(monitor(), null, 'usage contoso', texts)).toBe(false);
    expect(matches(monitor(), null, 'cpu', texts)).toBe(false);
    expect(matches(monitor(), and(where('severity', 'equals', 'low')), 'disk', texts)).toBe(false);
  });
});

describe('monitorFilterSupports', () => {
  const supports = monitorFilterSupports((key) => key);
  const NOT_HERE = 'monitoring:monitorFilters.notHere';
  const NO_VALUE = 'common:filterBar.noValue';

  it('takes every value the fields offer', () => {
    for (const severity of ['critical', 'high', 'medium', 'low', 'info']) expect(supports(and(where('severity', 'equals', severity)))).toEqual({ ok: true });
    for (const kind of MONITOR_KINDS) expect(supports(and(where('kind', 'in', [kind])))).toEqual({ ok: true });
    for (const owner of ['partner', ORG_A]) expect(supports(and(where('owner', 'notIn', [owner])))).toEqual({ ok: true });
    for (const enabled of [true, false, 'true', 'false']) expect(supports(and(where('enabled', 'equals', enabled)))).toEqual({ ok: true });
  });

  it.each([
    ['an unknown field', where('hostname', 'equals', 'a'), NOT_HERE],
    ['a name every object has', where('constructor', 'equals', 'a'), NOT_HERE],
    ['an unknown severity', where('severity', 'equals', 'urgent'), NOT_HERE],
    ['one unknown severity among known ones', where('severity', 'in', ['high', 'urgent']), NOT_HERE],
    ['an unknown kind', where('kind', 'in', ['teapot']), NOT_HERE],
    ['an owner that is no id', where('owner', 'equals', 'Contoso'), NOT_HERE],
    ['an operator the field does not take', where('severity', 'contains', 'high'), NOT_HERE],
    ['a list for one value', where('severity', 'equals', ['high']), NOT_HERE],
    ['one value for a list', where('severity', 'in', 'high'), NOT_HERE],
    ['enabled that is neither yes nor no', where('enabled', 'equals', 'maybe'), NOT_HERE],
    ['enabled with a list', where('enabled', 'in', [true]), NOT_HERE],
    ['no value', where('severity', 'equals', ''), NO_VALUE],
    ['an empty list', where('kind', 'in', []), NO_VALUE],
  ])('refuses %s, once and with the reason', (_name, condition, reason) => {
    expect(supports(and(where('enabled', 'equals', true), condition))).toEqual({ ok: false, unsupported: [{ path: [1], reason }] });
  });

  it('names the place of a refused condition inside a group', () => {
    expect(supports(or(where('enabled', 'equals', true), and(where('kind', 'in', ['disk']), where('severity', 'equals', 'urgent')))))
      .toEqual({ ok: false, unsupported: [{ path: [1, 1], reason: NOT_HERE }] });
  });
});

describe('the two views in the hash', () => {
  it.each([
    ['', 'all'], ['#size=50', 'all'], ['#lifecycle', 'all'], ['#needs-conversion', 'needs-conversion'],
    ['#needs-conversion&size=50', 'needs-conversion'], ['needs-conversion&q=disk', 'needs-conversion'], ['#q=needs-conversion', 'all'],
  ])('%s is %s', (hash, view) => expect(viewFromHash(hash)).toBe(view));

  it('keeps every list key both ways', () => {
    const list = `filters=${encodeListFilter(and(where('severity', 'equals', 'high')))}&q=disk&sort=name.asc&page=2&size=25`;
    const there = hashForView(`#${list}`, 'needs-conversion');
    expect(there).toBe(`#needs-conversion&${list}`);
    expect(hashForView(there, 'needs-conversion')).toBe(there);
    expect(hashForView(there, 'all')).toBe(`#${list}`);
  });

  it('writes the bare forms without list keys, and drops an anchor', () => {
    expect(hashForView('', 'needs-conversion')).toBe('#needs-conversion');
    expect(hashForView('#needs-conversion', 'all')).toBe('');
    expect(hashForView('#lifecycle', 'needs-conversion')).toBe('#needs-conversion');
  });
});

describe('hashAcrossOrgSwitch', () => {
  it('takes the page of each rule list beside the Monitors list out too, and keeps its search and size', () => {
    expect(hashAcrossOrgSwitch('#builtin.q=cpu&builtin.page=3&builtin.size=25')).toBe('#builtin.q=cpu&builtin.size=25');
    expect(hashAcrossOrgSwitch('#needs-conversion&legacy.q=disk&legacy.page=2')).toBe('#needs-conversion&legacy.q=disk');
  });

  const high = where('severity', 'equals', 'high');
  const partner = where('owner', 'equals', 'partner');
  const orgA = where('owner', 'in', ['partner', ORG_A]);
  const filtersOf = (group: FilterConditionGroup) => `filters=${encodeListFilter(group)}`;
  const kept = (hash: string) => parseListHash(hashAcrossOrgSwitch(hash) ?? '');

  it('keeps view, search, sort, size and conditions that name no organization, and drops the page', () => {
    const next = hashAcrossOrgSwitch(`#needs-conversion&${filtersOf(and(high, partner))}&q=disk&sort=name.asc&page=3&size=25`)!;
    expect(viewFromHash(next)).toBe('needs-conversion');
    expect(parseListHash(next)).toMatchObject({ filter: and(high, partner), search: 'disk', sort: { key: 'name', dir: 'asc' }, page: 1, pageSize: 25 });
  });

  it('drops what names an organization, also inside a group', () => {
    expect(kept(`#${filtersOf(and(high, orgA))}`).filter).toEqual(and(high));
    expect(kept(`#${filtersOf(and(high, or(partner, orgA)))}`).filter).toEqual(and(high));
    // Without one of its entries, "any of" would mean something else.
    expect(hashAcrossOrgSwitch(`#${filtersOf(or(high, orgA))}`)).toBeNull();
    expect(kept(`#${filtersOf(or(high, partner))}`).filter).toEqual(or(high, partner));
  });

  it('goes into an AND group, and drops only an "any of" as a whole', () => {
    const cpu = where('kind', 'in', ['cpu']);
    const nested = (inner: FilterConditionGroup) => kept(`#${filtersOf(and(cpu, inner))}`).filter;
    expect(nested(and(orgA, high))).toEqual(and(cpu, and(high)));
    expect(nested(and(orgA, and(high, orgA)))).toEqual(and(cpu, and(and(high))));
    expect(nested(and(orgA))).toEqual(and(cpu));
    expect(nested(or(and(orgA, high), partner))).toEqual(and(cpu));
    // An OR of one entry is that entry.
    expect(kept(`#${filtersOf(or(and(orgA, high)))}`).filter).toEqual(or(and(high)));
  });

  it('keeps a filter that cannot be read or used as it is, so the list goes on holding', () => {
    expect(hashAcrossOrgSwitch('#filters=garbage')).toBe('#filters=garbage');
    const refused = and(where('severity', 'equals', 'urgent'), orgA);
    expect(kept(`#${filtersOf(refused)}`).filter).toEqual(refused);
  });

  it('keeps nothing of an empty hash or a bare anchor', () => {
    expect(hashAcrossOrgSwitch('')).toBeNull();
    expect(hashAcrossOrgSwitch('#lifecycle')).toBeNull();
  });
});
