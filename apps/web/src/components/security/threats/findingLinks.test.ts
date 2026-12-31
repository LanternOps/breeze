import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { parseHashGrammar } from '@/lib/hashParams';
import { parseListHash } from '../../shared/list/useListHashState';
import { FINDINGS_PREFIX, THREATS_PATH, findingsHref, openFindingHref } from './findingLinks';

const ID = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const read = (href: string) => {
  const [path, hash = ''] = href.split('#');
  expect(path).toBe(THREATS_PATH);
  return parseListHash(`#${hash}`, { hashPrefix: FINDINGS_PREFIX });
};
const only = (field: string, operator: string, value: unknown): FilterConditionGroup => ({
  operator: 'AND',
  conditions: [{ field, operator, value } as FilterCondition],
});

describe('findingsHref', () => {
  it('without a filter is the page itself', () => {
    expect(findingsHref()).toBe('/security/threats');
    expect(findingsHref(null)).toBe('/security/threats');
    expect(findingsHref({ operator: 'AND', conditions: [] })).toBe('/security/threats');
  });

  it.each([
    only('state', 'in', ['open', 'closed']),
    only('status', 'equals', 'allowed'),
    only('severity', 'equals', 'critical'),
    only('source', 'in', ['sentinelone', 'huntress']),
    only('category', 'equals', 'trojan'),
    only('deviceId', 'equals', ID),
    only('orgId', 'equals', ID),
    only('hasIncident', 'equals', false),
    only('disconnected', 'equals', true),
    only('detectedAt', 'greaterThanOrEquals', '2026-01-01'),
  ])('is read back by parseListHash with the prefix: %j', (filter) => {
    expect(read(findingsHref(filter)).filter).toEqual(filter);
  });

  it('sort, page and size are read back; page 1 is not written', () => {
    expect(read(findingsHref(null, { sort: 'detectedAt.desc', page: 3, size: 25 }))).toMatchObject({
      filter: null, sort: { key: 'detectedAt', dir: 'desc' }, page: 3, pageSize: 25,
    });
    expect(findingsHref(null, { page: 1 })).toBe('/security/threats');
  });
});

describe('openFindingHref', () => {
  it('names the finding, and nothing of the list', () => {
    const href = openFindingHref(`s1:${ID}`);
    expect(parseHashGrammar(href.split('#')[1]!, []).params).toEqual({ open: [`s1:${ID}`] });
    expect(read(href)).toMatchObject({ filter: null, sort: null, page: 1 });
  });
});
