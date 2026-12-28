import { describe, expect, it } from 'vitest';
import { LIST_ID_PATTERN, LIST_PAGE_SIZES, listPreferencesSchema } from './listPreferences';

const valid = {
  v: 1,
  columns: [{ id: 'hostname', visible: true }, { id: 'custom.asset_tag', visible: false }],
  pageSize: 50,
};

describe('list preference validators', () => {
  it('accepts the listId pattern and nothing else', () => {
    for (const ok of ['devices', 'org.devices', 'software.app-devices', `a${'b'.repeat(63)}`]) {
      expect(LIST_ID_PATTERN.test(ok), ok).toBe(true);
    }
    for (const bad of ['', 'Devices', '1devices', '.devices', '__proto__', 'a_b', 'a/b', `a${'b'.repeat(64)}`]) {
      expect(LIST_ID_PATTERN.test(bad), bad).toBe(false);
    }
  });

  it('accepts a body with and without sort', () => {
    expect(listPreferencesSchema.parse(valid)).toEqual(valid);
    const sorted = { ...valid, sort: { key: 'hostname', dir: 'desc' } };
    expect(listPreferencesSchema.parse(sorted)).toEqual(sorted);
  });

  it('requires v to be 1', () => {
    expect(listPreferencesSchema.safeParse({ ...valid, v: 2 }).success).toBe(false);
    expect(listPreferencesSchema.safeParse({ columns: [], pageSize: 50 }).success).toBe(false);
  });

  it('caps columns at 120', () => {
    const columns = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, visible: true }));
    expect(listPreferencesSchema.safeParse({ ...valid, columns: columns(120) }).success).toBe(true);
    expect(listPreferencesSchema.safeParse({ ...valid, columns: columns(121) }).success).toBe(false);
  });

  it('accepts only the listed page sizes', () => {
    for (const pageSize of LIST_PAGE_SIZES) {
      expect(listPreferencesSchema.safeParse({ ...valid, pageSize }).success).toBe(true);
    }
    expect(listPreferencesSchema.safeParse({ ...valid, pageSize: 500 }).success).toBe(false);
  });

  it('rejects unknown keys at every level', () => {
    expect(listPreferencesSchema.safeParse({ ...valid, userId: 'x' }).success).toBe(false);
    expect(listPreferencesSchema.safeParse({ ...valid, columns: [{ id: 'a', visible: true, width: 1 }] }).success).toBe(false);
    expect(listPreferencesSchema.safeParse({ ...valid, sort: { key: 'a', dir: 'asc', nulls: 'last' } }).success).toBe(false);
  });

  it('accepts a column id outside the basic multilingual plane', () => {
    expect(listPreferencesSchema.safeParse({ ...valid, columns: [{ id: 'custom.\ud83d\ude00', visible: true }] }).success).toBe(true);
  });

  it('rejects text the database cannot store', () => {
    for (const id of ['', 'a\u0000b', '\ud800', 'x'.repeat(129)]) {
      expect(listPreferencesSchema.safeParse({ ...valid, columns: [{ id, visible: true }] }).success).toBe(false);
      expect(listPreferencesSchema.safeParse({ ...valid, sort: { key: id, dir: 'asc' } }).success).toBe(false);
    }
  });
});
