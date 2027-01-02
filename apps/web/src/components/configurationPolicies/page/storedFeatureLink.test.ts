import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

import { changedSince, sameValue, wasStored } from './storedFeatureLink';
import type { FeatureLink } from '../featureTabs/types';

const link = (inlineSettings: Record<string, unknown>, updatedAt?: string): FeatureLink => ({
  id: 'l-1', featureType: 'event_log', featurePolicyId: null, inlineSettings, updatedAt,
});

describe('changedSince', () => {
  it.each([
    ['the same time of change', link({ a: 1 }, 't1'), link({ a: 1, b: 2 }, 't1'), false],
    ['another time and other values', link({ a: 1 }, 't1'), link({ a: 2 }, 't2'), true],
    ['another time and the same values', link({ a: 1, b: 2 }, 't1'), link({ b: 2, a: 1 }, 't2'), false],
    ['no time, other values', link({ a: 1 }), link({ a: 2 }), true],
    ['no time, the same values', link({ a: 1 }), link({ a: 1, b: null }), false],
    ['removed', link({ a: 1 }, 't1'), null, true],
    ['removed and made again', link({ a: 1 }, 't1'), { ...link({ a: 1 }, 't2'), id: 'l-2' }, true],
    ['another linked item', link({}, 't1'), { ...link({}, 't2'), featurePolicyId: 'p' }, true],
  ])('%s', (_name, opened, stored, expected) => {
    expect(changedSince(opened, stored)).toBe(expected);
  });
});

describe('wasStored', () => {
  it('takes what the server added as stored', () => {
    expect(wasStored(link({ a: 1, list: [{ x: 1, key: 'k' }], extra: true }), { inlineSettings: { a: 1, list: [{ x: 1 }], n: null } }, null)).toBe(true);
  });
  it('sees another value, a shorter list and another linked item', () => {
    expect(wasStored(link({ a: 2 }), { inlineSettings: { a: 1 } }, null)).toBe(false);
    expect(wasStored(link({ list: [1] }), { inlineSettings: { list: [1, 2] } }, null)).toBe(false);
    expect(wasStored(link({}), { featurePolicyId: 'p' }, null)).toBe(false);
  });
  it('a setting that was left out is not taken as saved while nothing was written', () => {
    const before = link({ a: 1, zone: 'UTC' }, 't1');
    expect(wasStored(before, { inlineSettings: { a: 1 } }, before)).toBe(false);
    expect(wasStored(before, { inlineSettings: { zone: 'UTC', a: 1 } }, before)).toBe(true);
  });
});

it('sameValue does not depend on the order of keys', () => {
  expect(sameValue({ a: { b: 1, c: [1, { d: 2 }] } }, { a: { c: [1, { d: 2 }], b: 1 } })).toBe(true);
  expect(sameValue([1, 2], [2, 1])).toBe(false);
});
