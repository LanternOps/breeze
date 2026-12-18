import { describe, it, expect } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import type { Device } from './deviceTypes';
import { evaluateNetworkAssetFilter } from './mergedListFilter';

// #14329 parity: the older Devices page judges network and manual rows in the
// browser. `tags contains` must agree with the server (filterEngine
// `tagsContainsSQL`): a row matches when any tag contains the text, ignoring
// case; `%` and `_` are literal; no tags never match; empty text matches any
// row with at least one tag. Same values as
// apps/api/src/__tests__/integration/tagsContainsFilter.integration.test.ts.

const base = {
  hostname: 'row', os: '' as Device['os'], osVersion: '', status: 'online' as Device['status'],
  cpuPercent: 0, ramPercent: 0, lastSeen: new Date().toISOString(), orgId: 'org-1', orgName: '',
  siteId: 'site-1', siteName: '', agentVersion: '',
};
const net = (id: string, tags: Device['tags'] | undefined): Device =>
  ({ ...base, id, deviceClass: 'network', assetType: 'switch', tags } as Device);
const manual = (id: string, tags: Device['tags']): Device =>
  ({ ...base, id, deviceClass: 'manual', assetType: 'printer', status: 'unknown', tags } as Device);

// The integration fixture's org A network and manual assets.
const rows: Device[] = [
  net('netFront', ['Front-POS', 'Lab-1']),
  net('netPromo', ['pos%promo']),
  net('netDecoy', ['posXpromo']), // matches `pos%p` only if % were a wildcard
  net('netEmpty', []),
  net('netNull', undefined),
  manual('manFront', ['FRONT-pos']),
  manual('manPromo', ['POS%PROMO']),
  manual('manEmpty', []),
];

const tagsContains = (value: unknown): FilterConditionGroup =>
  ({ operator: 'AND', conditions: [{ field: 'tags', operator: 'contains', value }] } as FilterConditionGroup);
const matching = (value: unknown) =>
  rows.filter((d) => evaluateNetworkAssetFilter(tagsContains(value), d).matches).map((d) => d.id);

describe('tags contains on network and manual rows matches the server (#14329)', () => {
  it.each([
    ['pos', ['netFront', 'netPromo', 'netDecoy', 'manFront', 'manPromo']],
    ['POS%P', ['netPromo', 'manPromo']],
    [['LAB'], ['netFront']],
    ['', ['netFront', 'netPromo', 'netDecoy', 'manFront', 'manPromo']],
    ['nothing-has-this', []],
  ])('%j', (value, expected) => {
    expect(matching(value)).toEqual(expected);
  });

  it('treats _ literally and never matches a NULL element', () => {
    const tagged = net('n', ['a_b', null as unknown as string]);
    expect(evaluateNetworkAssetFilter(tagsContains('A_B'), tagged).matches).toBe(true);
    expect(evaluateNetworkAssetFilter(tagsContains('a_'), net('m', ['axb'])).matches).toBe(false);
    expect(evaluateNetworkAssetFilter(tagsContains(''), net('o', [null as unknown as string])).matches).toBe(false);
  });

  it('matches nothing for several values (the server refuses them)', () => {
    expect(matching(['pos', 'lab'])).toEqual([]);
    expect(matching([])).toEqual([]);
  });

  it('keeps the other tags operators whole-tag', () => {
    const tagged = net('n', ['core', 'idf-1']);
    const cond = (operator: string, value: unknown) =>
      ({ operator: 'AND', conditions: [{ field: 'tags', operator, value }] } as FilterConditionGroup);
    expect(evaluateNetworkAssetFilter(cond('hasAny', ['idf']), tagged).matches).toBe(false);
    expect(evaluateNetworkAssetFilter(cond('hasAny', ['IDF-1']), tagged).matches).toBe(true);
    expect(evaluateNetworkAssetFilter(cond('notContains', 'core'), tagged).matches).toBe(false);
  });

  it('leaves workloadRuntimes agent-only on network and manual rows', () => {
    const cond = { operator: 'AND', conditions: [{ field: 'workloadRuntimes', operator: 'contains', value: 'dock' }] } as FilterConditionGroup;
    for (const d of [net('n', ['docker']), manual('m', ['docker'])]) {
      expect(evaluateNetworkAssetFilter(cond, d)).toEqual({ matches: false, inapplicableFields: ['workloadRuntimes'] });
    }
  });
});

// The value is one text: a string, or a list of exactly one string. Anything
// else matches nothing, as the server refuses it. Same table as
// apps/api/src/__tests__/fixtures/tagsContainsValues.fixture.ts.
describe('tags contains on network and manual rows reads one text, as the server does (#14329)', () => {
  const tagged = rows.filter((d) => (d.tags ?? []).length > 0).map((d) => d.id);

  it.each([
    ['a string', 'Pos', ['netFront', 'netPromo', 'netDecoy', 'manFront', 'manPromo']],
    ['a list of one string', ['Pos'], ['netFront', 'netPromo', 'netDecoy', 'manFront', 'manPromo']],
    ['the empty string', '', tagged],
    ['a list of the empty string', [''], tagged],
  ])('accepts %s', (_label, value, expected) => {
    expect(matching(value)).toEqual(expected);
  });

  it.each([
    ['a list holding an empty list', [[]]],
    ['a list holding a list of one string', [['pos']]],
    ['a list holding a list of two strings', [['pos', 'lab']]],
    ['a list holding null', [null]],
    ['a list holding an object', [{ a: 1 }]],
    ['a list holding a number', [7]],
    ['a list holding a boolean', [true]],
    ['null', null],
    ['an object', { a: 1 }],
    ['a number', 7],
    ['a boolean', true],
    ['an empty list', []],
    ['a list of two strings', ['pos', 'lab']],
  ])('matches nothing for %s', (_label, value) => {
    expect(matching(value)).toEqual([]);
    // A row with a tag for each text such a value would stringify to.
    const trap = net('trap', ['null', '7', 'true', '[object Object]', 'pos,lab', 'pos']);
    expect(evaluateNetworkAssetFilter(tagsContains(value), trap).matches).toBe(false);
  });
});
