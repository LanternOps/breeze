import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import { flowFilterSupports, flowStatusOf, orgAgnosticFlowsHash } from './flowFilterCatalog';

const supports = flowFilterSupports(((key: string) => key) as never);
const is = (value: unknown, field = 'status', operator = 'equals') => ({ field, operator, value }) as FilterCondition;
const group = (operator: 'AND' | 'OR', ...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator, conditions });
const ONE = 'flows:flowFilters.refused.oneStatus';
const NOT_HERE = 'flows:flowFilters.refused.notHere';

describe('flowFilterSupports', () => {
  it.each(['draft', 'enabled', 'paused', 'disabled'])('takes "status is %s" and sends it', (status) => {
    expect(supports(group('AND', is(status)))).toEqual({ ok: true });
    // One condition reads the same either way.
    expect(supports(group('OR', is(status)))).toEqual({ ok: true });
    expect(flowStatusOf(group('AND', is(status)))).toBe(status);
  });

  it.each<[string, FilterConditionGroup, Array<{ path: number[]; reason: string }>]>([
    ['two statuses in one condition', group('AND', is(['draft', 'paused'], 'status', 'in')), [{ path: [0], reason: ONE }]],
    ['two statuses joined with AND', group('AND', is('draft'), is('paused')), [{ path: [1], reason: ONE }]],
    ['two statuses joined with OR', group('OR', is('draft'), is('paused')), [{ path: [1], reason: ONE }]],
    ['"is not"', group('AND', is('draft', 'status', 'notEquals')), [{ path: [0], reason: NOT_HERE }]],
    ['a status there is not', group('AND', is('archived')), [{ path: [0], reason: NOT_HERE }]],
    ['a status without a value', group('AND', is('')), [{ path: [0], reason: NOT_HERE }]],
    ['another field', group('AND', is('x', 'name', 'contains')), [{ path: [0], reason: NOT_HERE }]],
    ['another field beside a status', group('AND', is('draft'), is(3, 'tier')), [{ path: [1], reason: NOT_HERE }]],
    ['a status inside a group', group('AND', group('AND', is('draft'))), [{ path: [0, 0], reason: NOT_HERE }]],
  ])('refuses %s, and says where', (_name, filter, unsupported) => {
    expect(supports(filter)).toEqual({ ok: false, unsupported });
  });

  it('sends no status without a filter', () => {
    expect(flowStatusOf(null)).toBeUndefined();
  });
});

describe('orgAgnosticFlowsHash', () => {
  const filters = encodeListFilter(group('AND', is('paused')));

  it('keeps the status, the order and the page size, and drops the page number', () => {
    expect(parseListHash(orgAgnosticFlowsHash(`#filters=${filters}&sort=name.asc&size=25&page=3`))).toMatchObject({
      filter: group('AND', is('paused')), sort: { key: 'name', dir: 'asc' }, pageSize: 25, page: 1,
    });
  });

  it('keeps a filter that cannot be read, so the list goes on holding', () => {
    expect(parseListHash(orgAgnosticFlowsHash('#filters=broken')).unreadableFilter).toBe('broken');
  });

  it('is empty when there is nothing to keep', () => {
    expect(orgAgnosticFlowsHash('#page=2')).toBe('');
  });
});
