import { describe, expect, it } from 'vitest';
import { DAYS_PER_MONTH, formatStorageBytes, formatPacePerMonth } from './storageFormat';

const GIB = 2 ** 30;
const TIB = 2 ** 40;

describe('formatStorageBytes', () => {
  it('below 1 TB: binary units, one decimal, trailing zero trimmed', () => {
    expect(formatStorageBytes(238 * GIB)).toBe('238 GB');
    expect(formatStorageBytes(408.5 * GIB)).toBe('408.5 GB');
    expect(formatStorageBytes(1.5 * GIB)).toBe('1.5 GB');
    expect(formatStorageBytes(1023 * GIB)).toBe('1,023 GB');
    expect(formatStorageBytes(1024)).toBe('1 KB');
    expect(formatStorageBytes(999 * 2 ** 20)).toBe('999 MB');
  });

  it('switches to two decimals at exactly 2^40', () => {
    expect(formatStorageBytes(TIB - 1)).toBe('1,024 GB');
    expect(formatStorageBytes(TIB)).toBe('1 TB');
    expect(formatStorageBytes(1023.9 * GIB)).toBe('1,023.9 GB');
  });

  it('prints 1.819 TB and 1.8 TB differently, and keeps two decimals', () => {
    expect(formatStorageBytes(1.819 * TIB)).toBe('1.82 TB');
    expect(formatStorageBytes(1.8 * TIB)).toBe('1.8 TB');
    expect(formatStorageBytes(1.819 * TIB)).not.toBe(formatStorageBytes(1.8 * TIB));
    expect(formatStorageBytes(8e12)).toBe('7.28 TB');
    expect(formatStorageBytes(14.71 * TIB)).toBe('14.71 TB');
  });

  it('prints a whole number of TB without decimals', () => {
    expect(formatStorageBytes(2 * TIB)).toBe('2 TB');
    expect(formatStorageBytes(1.5 * TIB)).toBe('1.5 TB');
    expect(formatStorageBytes(1.999 * TIB)).toBe('2 TB');
  });

  it('treats NaN, Infinity, negative and zero as 0 Bytes', () => {
    for (const v of [NaN, Infinity, -Infinity, -5, 0]) expect(formatStorageBytes(v)).toBe('0 Bytes');
  });

  it('known limit: under ~10 GB free of several TB, used and total print the same', () => {
    const total = 4 * TIB;
    expect(formatStorageBytes(total - 5 * GIB)).toBe(formatStorageBytes(total));
  });
});

describe('formatPacePerMonth', () => {
  it('signs and sizes the monthly pace', () => {
    expect(DAYS_PER_MONTH).toBe(30.4375);
    expect(formatPacePerMonth((4.2 * GIB) / DAYS_PER_MONTH)).toBe('+4.2 GB/month');
    expect(formatPacePerMonth(-(4.2 * GIB) / DAYS_PER_MONTH)).toBe('-4.2 GB/month');
    expect(formatPacePerMonth(0)).toBe('0 Bytes/month');
    // Exact only with the report's 30.4375-day month (30 would print 1.01 GB).
    expect(formatPacePerMonth(GIB / DAYS_PER_MONTH)).toBe('+1 GB/month');
  });
  it('a pace above 1 TB a month gets two decimals', () => {
    expect(formatPacePerMonth((1.25 * TIB) / DAYS_PER_MONTH)).toBe('+1.25 TB/month');
  });
});

describe('locale argument', () => {
  it('defaults to en-US and follows the given BCP 47 tag', () => {
    expect(formatStorageBytes(408.5 * GIB)).toBe('408.5 GB');
    expect(formatStorageBytes(408.5 * GIB, 'en-US')).toBe('408.5 GB');
    expect(formatStorageBytes(408.5 * GIB, 'de-DE')).toBe('408,5 GB');
    expect(formatStorageBytes(1.819 * TIB, 'de-DE')).toBe('1,82 TB');
    expect(formatStorageBytes(1023.9 * GIB, 'de-DE')).toBe('1.023,9 GB');
    expect(formatPacePerMonth((1.25 * TIB) / DAYS_PER_MONTH, 'de-DE')).toBe('+1,25 TB/month');
  });
  it('an unknown tag falls back to en-US instead of throwing', () => {
    expect(formatStorageBytes(1.5 * GIB, 'not a locale')).toBe('1.5 GB');
  });
});
