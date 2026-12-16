import { describe, expect, it } from 'vitest';
import { decodeListFilter, encodeListFilter } from '../shared/list/useListHashState';
import { adoptVendorUpdatesLink, countsDescribeList } from './vendorUpdatesList';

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

describe('countsDescribeList', () => {
  it('holds with no narrowing, and with state chips only', () => {
    expect(countsDescribeList('#vendor-updates')).toBe(true);
    expect(countsDescribeList(listHash([failing]))).toBe(true);
  });

  it('does not hold with any other filter, a search, a group or another class', () => {
    expect(countsDescribeList(listHash([failing, hp]))).toBe(false);
    expect(countsDescribeList(listHash([{ ...failing, operator: 'notEquals' }]))).toBe(false);
    expect(countsDescribeList('#vendor-updates&vendor.q=lap')).toBe(false);
    expect(countsDescribeList('#vendor-updates&vendor.group=g1')).toBe(false);
    expect(countsDescribeList('#vendor-updates&vendor.class=all')).toBe(false);
  });
});
