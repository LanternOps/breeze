import { describe, expect, it } from 'vitest';
import { formatTableSort, nextTableSort, parseTableSort, sortRows } from './tableSort';

const KEYS = ['name', 'seen'] as const;

describe('tableSort', () => {
  it('writes the direction as a leading minus and reads only the columns of the table', () => {
    expect(parseTableSort('name', KEYS)).toEqual({ key: 'name', direction: 'asc' });
    expect(parseTableSort('-seen', KEYS)).toEqual({ key: 'seen', direction: 'desc' });
    expect(parseTableSort('-bogus', KEYS)).toBeNull();
    expect(parseTableSort(undefined, KEYS)).toBeNull();
    expect(formatTableSort({ key: 'seen', direction: 'desc' })).toBe('-seen');
    expect(formatTableSort(null)).toBe('');
  });

  it('goes from ascending to descending to the order of the list itself', () => {
    const asc = nextTableSort(null, 'name');
    const desc = nextTableSort(asc, 'name');
    expect([asc, desc, nextTableSort(desc, 'name')]).toEqual([{ key: 'name', direction: 'asc' }, { key: 'name', direction: 'desc' }, null]);
    expect(nextTableSort(desc, 'seen')).toEqual({ key: 'seen', direction: 'asc' });
  });

  it('sorts numbers inside text by their value, keeps rows without a value last, and leaves the input alone', () => {
    const rows = [{ name: 'sw-10' }, { name: null }, { name: 'SW-9' }, { name: '' }];
    const value = { name: (r: { name: string | null }) => r.name, seen: () => 0 };
    expect(sortRows(rows, { key: 'name', direction: 'asc' }, value).map((r) => r.name)).toEqual(['SW-9', 'sw-10', null, '']);
    expect(sortRows(rows, { key: 'name', direction: 'desc' }, value).map((r) => r.name)).toEqual(['sw-10', 'SW-9', null, '']);
    expect(sortRows(rows, null, value)).toEqual(rows);
    expect(rows[0]!.name).toBe('sw-10');
  });
});
