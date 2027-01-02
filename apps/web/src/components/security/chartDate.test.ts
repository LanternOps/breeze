import { describe, expect, it } from 'vitest';
import { formatDate } from '@/lib/dateTimeFormat';
import { chartDate } from './chartDate';

describe('chartDate', () => {
  it('writes the day of a point as the user writes dates, and never the day before', () => {
    const day = new Date(2026, 11, 1);
    expect(chartDate('2026-12-01')).toBe(formatDate(day));
    expect(chartDate('2026-12-01')).not.toBe('2026-12-01');
    expect(chartDate(day.toISOString())).toBe(formatDate(day));
  });

  it('leaves what is no date as it came', () => {
    expect(chartDate('Week 12')).toBe('Week 12');
  });
});
