import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import {
  findingFilterSupports, findingHashAcrossOrgSwitch, findingIdFromHash, findingListQuery,
  hashWithFinding, hashWithoutFinding, withoutOrganization,
} from './findingFilterQuery';

const ORG = '11111111-1111-4111-8111-111111111111';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const is = (field: string, value: unknown, operator = 'equals') => ({ field, operator, value }) as FilterCondition;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });
const t = (key: string) => key;
const supports = findingFilterSupports(t, { byOrganization: true });

describe('what the findings list is asked for', () => {
  it('no filter is the default view: open and acknowledged', () => {
    expect(findingListQuery(null, null)).toEqual({ statuses: ['open', 'acknowledged'] });
  });

  // The same requests the selects and status buttons made before.
  it.each([
    ['kind', is('kind', 'log_correlation'), { kind: 'log_correlation', statuses: ['open', 'acknowledged'] }],
    ['severity', is('severity', 'warning'), { severity: 'warning', statuses: ['open', 'acknowledged'] }],
    ['status dismissed', is('status', 'dismissed'), { statuses: ['dismissed'] }],
    ['status resolved', is('status', 'resolved'), { statuses: ['resolved'] }],
    ['several statuses', is('status', ['open', 'dismissed'], 'in'), { statuses: ['open', 'dismissed'] }],
    ['resolved as a list of one', is('status', ['resolved'], 'in'), { statuses: ['resolved'] }],
    ['organization', is('organization', ORG), { orgId: ORG, statuses: ['open', 'acknowledged'] }],
  ])('%s maps to its parameter', (_name, condition, query) => {
    expect(supports(and(condition))).toEqual({ ok: true });
    expect(findingListQuery(and(condition), null)).toEqual(query);
  });

  it('joins the conditions, and the switcher names the organization', () => {
    expect(findingListQuery(and(is('kind', 'log_correlation'), is('severity', 'info')), ORG))
      .toEqual({ orgId: ORG, kind: 'log_correlation', severity: 'info', statuses: ['open', 'acknowledged'] });
  });
});

describe('what the findings list cannot be asked for', () => {
  const refused = (filter: FilterConditionGroup, how = supports) => {
    const answer = how(filter);
    return answer.ok ? [] : answer.unsupported;
  };
  const key = (name: string) => `common:fleetFindingFilters.refused.${name}`;

  it.each([
    ['an unknown field', is('title', 'cpu')],
    ['an unknown kind', is('kind', 'nope')],
    ['two kinds', is('kind', ['log_correlation', 'reliability_offenders'], 'in')],
    ['an unknown severity', is('severity', 'high')],
    ['another operator', is('severity', 'warning', 'notEquals')],
    ['an unknown status in a list', is('status', ['open', 'gone'], 'in')],
    ['an empty list of statuses', is('status', [], 'in')],
    ['an organization that is no id', is('organization', 'Acme')],
  ])('%s', (_name, condition) => {
    expect(refused(and(condition))).toEqual([{ path: [0], reason: key('notHere') }]);
  });

  it.each([['resolved', 'dismissed'], ['open', 'resolved'], ['open', 'acknowledged', 'dismissed', 'resolved']])('resolved together with another status (%s, %s)', (...statuses) => {
    expect(refused(and(is('status', statuses, 'in')))).toEqual([{ path: [0], reason: key('resolvedAlone') }]);
  });

  it('a second condition on one field', () => {
    expect(refused(and(is('kind', 'log_correlation'), is('kind', 'reliability_offenders')))).toEqual([{ path: [1], reason: key('twice') }]);
  });

  it('conditions joined with OR, and a group', () => {
    expect(refused(or(is('kind', 'log_correlation'), is('severity', 'info'))).map((r) => r.reason)).toEqual([key('nested'), key('nested')]);
    expect(refused(and(or(is('kind', 'log_correlation'), is('severity', 'info')))).map((r) => r.path)).toEqual([[0, 0], [0, 1]]);
  });

  it('an organization while the switcher names one', () => {
    const inOrg = findingFilterSupports(t, { byOrganization: false });
    expect(refused(and(is('organization', ORG)), inOrg)).toEqual([{ path: [0], reason: key('organization') }]);
    expect(inOrg(and(is('kind', 'log_correlation')))).toEqual({ ok: true });
  });
});

describe('the finding in the hash', () => {
  const filters = `filters=${encodeListFilter(and(is('severity', 'warning')))}`;

  it.each([
    ['#<id>', `#${A}`, A],
    ["#<id> and its device list's keys", `#${A}&members.sort=x.asc&members.page=2`, A],
    ['#<id> and a filter', `#${A}&${filters}`, A],
    ['a filter and the id after it', `#${filters}&${A}`, A],
    ['a filter alone', `#${filters}`, null],
    ['nothing', '', null],
  ])('%s', (_name, hash, id) => {
    expect(findingIdFromHash(hash)).toBe(id);
  });

  it('opening keeps the filter and starts another device list', () => {
    expect(hashWithFinding(`#${filters}`, A)).toBe(`#${A}&${filters}`);
    expect(hashWithFinding(`#${A}&${filters}&members.page=2`, B)).toBe(`#${B}&${filters}`);
  });

  it('opening the same finding again changes nothing', () => {
    const hash = `#${A}&${filters}&members.page=2`;
    expect(hashWithFinding(hash, A)).toBe(hash);
  });

  it("closing keeps the filter and drops the finding and its device list's keys", () => {
    expect(hashWithoutFinding(`#${A}&members.sort=x.asc&${filters}&members.page=2`)).toBe(`#${filters}`);
    expect(hashWithoutFinding(`#${A}`)).toBe('');
  });
});

describe('the filter across a switch of the organization', () => {
  const link = (filter: FilterConditionGroup) => `filters=${encodeListFilter(filter)}`;

  it('keeps what means the same everywhere, without the organization and the finding', () => {
    const hash = `#${A}&members.page=2&${link(and(is('organization', ORG), is('severity', 'warning')))}`;
    expect(findingHashAcrossOrgSwitch(hash)).toBe(link(and(is('severity', 'warning'))));
    expect(findingHashAcrossOrgSwitch(`#${link(and(is('organization', ORG)))}`)).toBeNull();
    expect(findingHashAcrossOrgSwitch(`#${A}`)).toBeNull();
  });

  it('keeps a filter that cannot be read, so the list goes on holding', () => {
    expect(findingHashAcrossOrgSwitch('#filters=broken')).toBe('filters=broken');
  });

  it('takes the organization out of a flat filter only', () => {
    expect(withoutOrganization(and(is('organization', ORG)))).toBeNull();
    const either = or(is('organization', ORG), is('severity', 'info'));
    expect(withoutOrganization(either)).toBe(either);
  });
});
