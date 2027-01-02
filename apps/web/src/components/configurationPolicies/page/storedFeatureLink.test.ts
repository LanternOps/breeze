import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

import { changedSince, sameValue, wasStored, withKept } from './storedFeatureLink';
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

describe('wasStored, as the server writes', () => {
  it('ignores the keys and ids the server gives, and spaces around a text', () => {
    const sent = { inlineSettings: { title: ' Restart ', items: [{ name: 'A', itemKey: 'parent', triggers: [{ id: 't-old', type: 'manual' }] }] } };
    expect(wasStored(link({ title: 'Restart', items: [{ name: 'A', itemKey: 'new', triggers: [{ id: 't-new', type: 'manual' }] }] }), sent, null)).toBe(true);
    expect(wasStored(link({ title: 'Restart', items: [{ name: 'A', triggers: [{ id: 't-new', type: 'event' }] }] }), sent, null)).toBe(false);
  });
  it('after a refusal, settings of somebody else beside the same ones are not the own save', () => {
    const sent = { inlineSettings: { enabled: true } };
    expect(wasStored(link({ enabled: true, customLinks: [{ label: 'x' }] }), sent, null, true)).toBe(false);
    expect(wasStored(link({ enabled: true, customLinks: [], portalUrl: null }), sent, null, true)).toBe(true);
  });
});

describe('withKept', () => {
  it('names the backup profile, as a read does', () => {
    const kept = { featurePolicyId: 'profile-1', inlineSettings: { schedule: 'daily' } };
    expect(withKept('backup', link({ backupMode: 'file' }), kept).inlineSettings).toEqual({ schedule: 'daily', backupProfileId: 'profile-1' });
  });
  it('keeps the stored interval of monitors that was not sent', () => {
    expect(withKept('monitors', link({ checkIntervalSeconds: 300, items: [1] }), { inlineSettings: { items: [] } }).inlineSettings).toEqual({ checkIntervalSeconds: 300, items: [] });
    expect(withKept('helper', link({ customLinks: [1] }), { inlineSettings: { enabled: true } }).inlineSettings).toEqual({ enabled: true });
  });
});

it('sameValue does not depend on the order of keys', () => {
  expect(sameValue({ a: { b: 1, c: [1, { d: 2 }] } }, { a: { c: [1, { d: 2 }], b: 1 } })).toBe(true);
  expect(sameValue([1, 2], [2, 1])).toBe(false);
});
