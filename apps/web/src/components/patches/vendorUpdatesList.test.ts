import { describe, expect, it } from 'vitest';
import { decodeListFilter, encodeListFilter } from '../shared/list/useListHashState';
import { adoptVendorUpdatesLink, fleetCountsView } from './vendorUpdatesList';

const filterOf = (hash: string) => {
  const raw = new URLSearchParams(hash.replace(/^#/, '').split('&').slice(1).join('&')).get('vendor.filters');
  return raw ? decodeListFilter(raw) : null;
};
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

  it('replaces the list’s filter and its page, and keeps other keys', () => {
    const next = adoptVendorUpdatesLink(`${listHash([hp], '&vendor.page=3&vendor.sort=hostname.asc&foo=1')}&state=failing`)!;
    expect(filterOf(next)).toEqual({ operator: 'AND', conditions: [failing] });
    expect(next).not.toContain('vendor.page=');
    expect(next).not.toMatch(/(^|&)state=/);
    expect(next).toContain('vendor.sort=hostname.asc');
    expect(next).toContain('foo=1');
  });

  it('a value outside the vocabulary filters nothing, and clears the old filter', () => {
    const next = adoptVendorUpdatesLink(`${listHash([hp])}&state=bogus`)!;
    expect(next).toBe('#vendor-updates');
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
