import { describe, expect, it } from 'vitest';
import { draftToRates, ratesToDraft } from './modelPrices';

const typed = (value: string) => {
  const rates = draftToRates({ inputCentsPerM: value, outputCentsPerM: '1', cacheReadCentsPerM: '0', cacheWriteCentsPerM: '0' });
  return typeof rates === 'string' ? rates : rates?.inputCentsPerM;
};

describe('model prices', () => {
  it.each([
    ['2.50', 250], ['2,50', 250], [' 2,5 ', 250], ['0,125', 12.5], ['.5', 50], ['10000', 1_000_000], ['0', 0],
    ['0.0000004', 0.00004], ['0.00000001', 0.000001],
  ])('%s dollars are %s cents', (value, cents) => {
    expect(typed(value)).toBe(cents);
  });

  it.each(['10,000', '1,000.50', '1.000,50', '1,2,3', '1e3', '0x10', '-1', '10001', 'free'])('%s is refused', (value) => {
    expect(typed(value)).toBe('invalid');
  });

  it('a price above 0 never becomes 0, which is free', () => {
    expect(typed('0.000000001')).toBe('too_small');
    expect(typed('0,00')).toBe(0);
  });

  it('every stored price comes back exactly, with all six decimals of a cent', () => {
    for (const cents of [1.234567, 0.000001, 0.1, 999_999.999999, 1_000_000]) {
      const rates = { inputCentsPerM: cents, outputCentsPerM: cents, cacheReadCentsPerM: cents, cacheWriteCentsPerM: cents };
      const draft = ratesToDraft(rates);
      expect(draft.inputCentsPerM).toMatch(/^\d+(\.\d+)?$/);
      expect(draftToRates(draft)).toEqual(rates);
    }
  });
});
