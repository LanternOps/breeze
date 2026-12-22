import { describe, expect, it } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter, parseListHash } from '../list/useListHashState';
import { translateLegacyFilterKeys, type LegacyFilterKeys } from './legacyFilterKeys';

const SEVERITIES = ['critical', 'high'];
const legacyKeys: LegacyFilterKeys = {
  severity: (values) =>
    values.every((v) => SEVERITIES.includes(v)) ? { field: 'severity', operator: 'in', value: values } : null,
  hideNoise: (values) =>
    values.length === 0 || values[0] === '1' ? { field: 'noise', operator: 'equals', value: false } : values[0] === '0' ? undefined : null,
};
const translate = (hash: string, opts = {}) => translateLegacyFilterKeys(hash, { legacyKeys, ...opts });
const critical = { field: 'severity', operator: 'in', value: ['critical'] };
const quiet = { field: 'noise', operator: 'equals', value: false };

describe('translateLegacyFilterKeys', () => {
  it('leaves a hash without old keys as it is, byte for byte', () => {
    for (const hash of ['', '#', '#a%20b&filters=x&q=a,b', '#1234&&sort=new']) expect(translate(hash)).toBe(hash);
    expect(translateLegacyFilterKeys('#severity=critical')).toBe('#severity=critical');
  });

  it('ANDs the conditions of several old keys and keeps the other segments', () => {
    const next = translate('#1234&severity=critical&site=s%201&hideNoise');
    expect(next.startsWith('#1234&site=s%201&filters=')).toBe(true);
    expect(parseListHash(next).filter).toEqual({ operator: 'AND', conditions: [critical, quiet] });
  });

  it('a value that narrows nothing, and an empty one, leave no filter', () => {
    expect(translate('#hideNoise=0&severity=&q=x')).toBe('#q=x');
    expect(translate('#hideNoise=0')).toBe('');
  });

  it('an unknown old value is unreadable', () => {
    const next = translate('#severity=critical,bogus&hideNoise=1&q=x');
    const state = parseListHash(next);
    expect(state.filter).toBeNull();
    expect(state.unreadableFilter).toBe('old:severity=critical,bogus&hideNoise=1');
    expect(state.search).toBe('x');
    // Translating again changes nothing.
    expect(translate(next)).toBe(next);
  });

  it('filters wins and the old keys are dropped', () => {
    const raw = encodeListFilter({ operator: 'AND', conditions: [quiet] } as FilterConditionGroup);
    expect(translate(`#severity=critical&filters=${raw}`)).toBe(`#filters=${raw}`);
    // Also one that cannot be read: it holds the list rather than give way.
    expect(parseListHash(translate('#severity=critical&filters=broken')).unreadableFilter).toBe('broken');
  });

  it('writes the prefixed key, and never takes a tab for an old key', () => {
    const next = translate('#severity&severity=high', { knownTabs: ['severity'], hashPrefix: 'list' });
    expect(next.startsWith('#severity&list.filters=')).toBe(true);
    expect(parseListHash(next, { knownTabs: ['severity'], hashPrefix: 'list' }).filter?.conditions).toEqual([
      { field: 'severity', operator: 'in', value: ['high'] },
    ]);
  });
});
