import { describe, expect, it } from 'vitest';
import { decimalToCents, monthlyAmount, newestFirst } from './billingListTotals';

const parts = (...rows: Array<[string, number]>) => rows.map(([v, months]) => ({ cents: decimalToCents(v), months }));

describe('monthlyAmount', () => {
  it('spreads each value over its months', () => {
    expect(monthlyAmount(parts(['100.00', 1], ['300.03', 3], ['12.00', 12]), 'USD')).toBe('201.01');
    expect(monthlyAmount([], 'USD')).toBe('0.00');
  });
  it('rounds the sum once, not each part', () => {
    // 0.0033… + 0.0066… is exactly one cent; rounded one by one it would be 0.00 + 0.01 or worse.
    expect(monthlyAmount(parts(['0.01', 3], ['0.01', 3], ['0.01', 3]), 'USD')).toBe('0.01');
    expect(monthlyAmount(parts(['0.10', 12], ['0.10', 7], ['0.10', 5]), 'USD')).toBe('0.04');
  });
  it('rounds an exact half up and stays exact far beyond what a float holds', () => {
    expect(monthlyAmount(parts(['0.01', 2]), 'USD')).toBe('0.01');
    expect(monthlyAmount(parts(['90071992547409.93', 1], ['0.01', 1]), 'USD')).toBe('90071992547409.94');
  });
  it('rounds a zero-decimal currency to whole units', () => {
    expect(monthlyAmount(parts(['1000.00', 7]), 'JPY')).toBe('143.00');
    expect(monthlyAmount(parts(['1.00', 2]), 'JPY')).toBe('1.00');
  });
  it('keeps a credit negative', () => {
    expect(monthlyAmount(parts(['-10.00', 4]), 'USD')).toBe('-2.50');
    expect(monthlyAmount(parts(['-0.05', 1], ['0.05', 1]), 'USD')).toBe('0.00');
  });
});

describe('newestFirst', () => {
  it('orders by time, also with and without fractions of a second, and drops undated groups', () => {
    const at = ['2026-01-01 00:00:00', null, '2026-01-01 00:00:00.5', '2026-01-01 00:00:00.45'];
    expect(newestFirst(at, (a) => a)).toEqual(['2026-01-01 00:00:00.5', '2026-01-01 00:00:00.45', '2026-01-01 00:00:00']);
  });
});
