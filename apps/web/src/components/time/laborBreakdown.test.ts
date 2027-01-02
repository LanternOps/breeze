import { afterEach, describe, expect, it } from 'vitest';
import { LOCALE_STORAGE_KEY } from '@/lib/appearance';
import { laborBreakdown } from './laborBreakdown';

const entry = { endedAt: '2026-06-08T10:00:00Z', isBillable: true, durationMinutes: 25, hourlyRate: '135.00', currencyCode: 'EUR' };
const said = (over: Partial<typeof entry> = {}) => {
  let values: Record<string, unknown> | undefined;
  laborBreakdown((_key, options) => { values = options; return ''; }, { ...entry, ...over });
  return values!;
};

afterEach(() => localStorage.clear());

describe('the quantity of a labour line', () => {
  it('has the decimal mark of the amounts beside it', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    expect(said()).toMatchObject({ hours: '0,42', amount: expect.stringContaining('56,70') });
    expect(said({ durationMinutes: 0 }).hours).toBe('0,00');
  });

  it('keeps its two decimals in English', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    expect(said({ durationMinutes: 30 }).hours).toBe('0.50');
  });
});
