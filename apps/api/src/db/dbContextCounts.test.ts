import { beforeEach, describe, expect, it } from 'vitest';
import {
  DB_CONTEXT_LABEL_CAP,
  OVERFLOW_LABEL,
  UNLABELLED,
  __resetDbContextCountsForTests,
  countDbContext,
  getDbContextCounts,
} from './dbContextCounts';

beforeEach(() => __resetDbContextCountsForTests());

describe('countDbContext (#13611)', () => {
  it('counts per label and scope', () => {
    countDbContext('a.b', 'system');
    countDbContext('a.b', 'system');
    countDbContext('a.b', 'organization');
    expect(getDbContextCounts()).toEqual(
      expect.arrayContaining([
        { label: 'a.b', scope: 'system', count: 2 },
        { label: 'a.b', scope: 'organization', count: 1 },
      ]),
    );
    expect(getDbContextCounts()).toHaveLength(2);
  });

  it('buckets missing and blank labels as unlabelled', () => {
    countDbContext(undefined, 'system');
    countDbContext('   ', 'system');
    expect(getDbContextCounts()).toEqual([{ label: UNLABELLED, scope: 'system', count: 2 }]);
  });

  it('folds labels past the cap into other, but keeps counting known ones', () => {
    for (let i = 0; i < DB_CONTEXT_LABEL_CAP; i++) countDbContext(`l${i}`, 'system');
    countDbContext('brand.new', 'system');
    countDbContext('brand.new2', 'partner');
    countDbContext('l0', 'system');
    const rows = getDbContextCounts();
    expect(rows.find((r) => r.label === 'brand.new')).toBeUndefined();
    expect(rows.filter((r) => r.label === OVERFLOW_LABEL).map((r) => r.count).sort()).toEqual([1, 1]);
    expect(rows.find((r) => r.label === 'l0')?.count).toBe(2);
  });

  it('never throws, whatever it is given', () => {
    expect(() => countDbContext(42 as never, null as never)).not.toThrow();
  });
});
