import { describe, expect, it } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { decodeListFilter, encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import { adoptVendorUpdatesLink, fleetCountsView } from './vendorUpdatesList';

const filterOf = (hash: string) => {
  const raw = new URLSearchParams(hash.replace(/^#/, '').split('&').slice(1).join('&')).get('vendor.filters');
  return raw ? decodeListFilter(raw) : null;
};
const unreadableIn = (hash: string) => parseListHash(hash, { hashPrefix: 'vendor', knownTabs: ['vendor-updates'] }).unreadableFilter;
const failing = { field: 'oemUpdate.state', operator: 'equals', value: 'failing' } as const;
const hp = { field: 'oemUpdate.lane', operator: 'equals', value: 'hp' } as const;
const listHash = (conditions: unknown[], rest = '') =>
  `#vendor-updates&vendor.filters=${encodeListFilter({ operator: 'AND', conditions } as never)}${rest}`;

describe('adoptVendorUpdatesLink', () => {
  it('is null for a hash with no link', () => {
    expect(adoptVendorUpdatesLink('#vendor-updates')).toBeNull();
    expect(adoptVendorUpdatesLink(listHash([failing]))).toBeNull();
  });

  it('leaves another tab’s hash alone', () => {
    expect(adoptVendorUpdatesLink('#compliance&state=failing')).toBeNull();
    expect(adoptVendorUpdatesLink('#state=failing')).toBeNull();
  });

  it.each([
    ['at the top', { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] }],
    ['in a nested group', { operator: 'AND', conditions: [{ operator: 'OR', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] }] }],
  ] as Array<[string, FilterConditionGroup]>)('keeps a filter held for a condition without a value %s', (_name, filter) => {
    const held = encodeListFilter(filter);
    expect(adoptVendorUpdatesLink(`#vendor-updates&state=failing&vendor.filters=${held}`)).toBe(`#vendor-updates&vendor.filters=${held}`);
  });

  it('replaces the list’s filter and its page, and keeps other keys', () => {
    const next = adoptVendorUpdatesLink(`${listHash([hp], '&vendor.page=3&vendor.sort=hostname.asc&foo=1')}&state=failing`)!;
    expect(filterOf(next)).toEqual({ operator: 'AND', conditions: [failing] });
    expect(next).not.toContain('vendor.page=');
    expect(next).not.toMatch(/(^|&)state=/);
    expect(next).toContain('vendor.sort=hostname.asc');
    expect(next).toContain('foo=1');
  });

  it('a value outside the vocabulary holds the list, whatever filter it had', () => {
    for (const hash of ['#vendor-updates&state=bogus', '#vendor-updates&state=failing&lane=acer', `${listHash([hp])}&state=bogus`]) {
      const next = adoptVendorUpdatesLink(hash)!;
      expect(next).not.toMatch(/[&#](state|lane)=/);
      expect(unreadableIn(next)).toBeTruthy();
      expect(fleetCountsView(next)).toEqual({ apply: false, lane: null });
    }
  });

  it('a filter that cannot be read is kept beside a state, known or not', () => {
    for (const state of ['bogus', 'failing']) {
      expect(unreadableIn(adoptVendorUpdatesLink(`#vendor-updates&vendor.filters=broken&state=${state}`)!)).toBe('broken');
    }
  });

  it('an empty state is no link', () => {
    expect(adoptVendorUpdatesLink('#vendor-updates&state=')).toBeNull();
  });
});

const dell = { field: 'oemUpdate.lane', operator: 'equals', value: 'dell' } as const;
const all = { apply: true, lane: null };
const hidden = { apply: false, lane: null };

describe('fleetCountsView', () => {
  it('is every lane’s counts with no narrowing, and with state chips only', () => {
    expect(fleetCountsView('#vendor-updates')).toEqual(all);
    expect(fleetCountsView(listHash([failing]))).toEqual(all);
  });

  it('is no counts while the list is held for a condition without a value', () => {
    expect(fleetCountsView(listHash([{ ...failing, value: '' }]))).toEqual({ apply: false, lane: null });
  });

  it('is one lane’s counts when the list is filtered to exactly one lane, alone or with a state chip', () => {
    expect(fleetCountsView(listHash([hp]))).toEqual({ apply: true, lane: 'hp' });
    expect(fleetCountsView(listHash([failing, hp]))).toEqual({ apply: true, lane: 'hp' });
    expect(fleetCountsView(listHash([{ ...hp, operator: 'in', value: ['hp'] }]))).toEqual({ apply: true, lane: 'hp' });
    // Two conditions that leave one lane between them.
    expect(fleetCountsView(listHash([{ ...hp, operator: 'in', value: ['hp', 'dell'] }, dell]))).toEqual({ apply: true, lane: 'dell' });
  });

  it('is every lane’s counts when more than one lane is selected', () => {
    expect(fleetCountsView(listHash([{ ...hp, operator: 'in', value: ['hp', 'dell'] }]))).toEqual(all);
    expect(fleetCountsView(listHash([failing, { ...hp, operator: 'in', value: ['hp', 'dell', 'lenovo'] }]))).toEqual(all);
    expect(fleetCountsView(`#vendor-updates&vendor.filters=${encodeListFilter({ operator: 'OR', conditions: [hp, dell] } as never)}`)).toEqual(all);
    // One vendor however the filter spells it.
    expect(fleetCountsView(`#vendor-updates&vendor.filters=${encodeListFilter({ operator: 'OR', conditions: [hp] } as never)}`)).toEqual({ apply: true, lane: 'hp' });
    expect(fleetCountsView(`#vendor-updates&vendor.filters=${encodeListFilter({ operator: 'OR', conditions: [hp, hp] } as never)}`)).toEqual({ apply: true, lane: 'hp' });
  });

  it('shows no counts for any other filter, a search, a group or another class', () => {
    expect(fleetCountsView(listHash([{ ...failing, operator: 'notEquals' }]))).toEqual(hidden);
    expect(fleetCountsView(listHash([{ ...hp, operator: 'notEquals' }]))).toEqual(hidden);
    expect(fleetCountsView(listHash([{ ...hp, operator: 'isNull' }]))).toEqual(hidden);
    expect(fleetCountsView(listHash([{ ...hp, value: 'acer' }]))).toEqual(hidden);
    // Lanes that leave none between them.
    expect(fleetCountsView(listHash([hp, dell]))).toEqual(hidden);
    expect(fleetCountsView(listHash([{ operator: 'AND', conditions: [hp] }]))).toEqual(hidden);
    // A lane or a state: neither the lane's counts nor every lane's describe it.
    expect(fleetCountsView(`#vendor-updates&vendor.filters=${encodeListFilter({ operator: 'OR', conditions: [failing, hp] } as never)}`)).toEqual(hidden);
    expect(fleetCountsView(`${listHash([hp])}&vendor.q=lap`)).toEqual(hidden);
    expect(fleetCountsView('#vendor-updates&vendor.q=lap')).toEqual(hidden);
    expect(fleetCountsView('#vendor-updates&vendor.group=g1')).toEqual(hidden);
    // A filter that cannot be read is not "no filter": the list shows nothing.
    expect(fleetCountsView('#vendor-updates&vendor.filters=broken')).toEqual(hidden);
    expect(fleetCountsView('#vendor-updates&vendor.class=all')).toEqual(hidden);
  });
});
