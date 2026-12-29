import { describe, expect, it } from 'vitest';
import type { UsagePeriod } from './printersHash';
import { resolveUsageRange } from './usagePeriods';

const NOW = new Date('2026-12-03T15:00:00Z');

describe('resolveUsageRange', () => {
  it.each([['last30', '2026-11-04', '2026-12-03'], ['last90', '2026-09-05', '2026-12-03'],
    ['thisMonth', '2026-12-01', '2026-12-03'], ['lastMonth', '2026-11-01', '2026-11-30']])(
    '%s is %s to %s', (period, from, to) => {
      expect(resolveUsageRange(period as UsagePeriod, { from: null, to: null }, NOW)).toEqual({ from, to });
    });

  it('lastMonth in January is the previous December', () => {
    expect(resolveUsageRange('lastMonth', { from: null, to: null }, new Date('2027-01-15T00:00:00Z')))
      .toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });

  it('uses the UTC day, not the local one', () => {
    expect(resolveUsageRange('thisMonth', { from: null, to: null }, new Date('2026-12-01T00:30:00Z')))
      .toEqual({ from: '2026-12-01', to: '2026-12-01' });
  });

  it('custom needs both dates in order', () => {
    expect(resolveUsageRange('custom', { from: '2026-11-10', to: null }, NOW)).toBeNull();
    expect(resolveUsageRange('custom', { from: '2026-11-10', to: '2026-11-01' }, NOW)).toBeNull();
  });

  it('custom passes valid dates through, including a single day', () => {
    expect(resolveUsageRange('custom', { from: '2026-11-01', to: '2026-11-30' }, NOW)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(resolveUsageRange('custom', { from: '2026-11-05', to: '2026-11-05' }, NOW)).toEqual({ from: '2026-11-05', to: '2026-11-05' });
  });

  it('custom rejects malformed dates', () => {
    expect(resolveUsageRange('custom', { from: '2026-11-1', to: '2026-11-30' }, NOW)).toBeNull();
  });
});
