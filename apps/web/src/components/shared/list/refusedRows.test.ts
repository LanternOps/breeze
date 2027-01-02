import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import { nameWithOrg, refusedRows, withStillSelected } from './refusedRows';

const NAMES: Record<string, string> = { a: 'Alpha', b: 'Beta', c: 'Gamma', d: 'Delta', e: 'Epsilon' };
const nameOf = (id: string) => NAMES[id];
const refused = (ids: string, reason: string, final?: boolean) => [...ids].map((id) => ({ id, reason, final }));

describe('refusedRows', () => {
  it('names up to three rows of each reason once, and counts the rest', () => {
    expect(refusedRows([...refused('abcd', 'in use'), ...refused('e', 'no access')], nameOf).text)
      .toBe('Alpha, Beta, Gamma and 1 more (in use); Epsilon (no access)');
  });

  it('keeps the ticks of the refused rows, but not of those no second try can change', () => {
    const { stay, leave } = refusedRows([...refused('ab', 'in use'), ...refused('c', 'not found', true)], nameOf);
    expect(stay).toEqual(['a', 'b']);
    expect(leave).toEqual(['c']);
  });

  it('counts the rows whose name is not known, and says no id', () => {
    expect(refusedRows(refused('axy', 'in use'), nameOf).text).toBe('Alpha and 2 more (in use)');
    expect(refusedRows(refused('xy', 'in use'), nameOf).text).toBe('2 (in use)');
  });

  it('says no empty brackets where the server gives no reason', () => {
    expect(refusedRows([{ id: 'a' }, { id: 'x' }], nameOf).text).toBe('Alpha and 1 more');
  });

  it('names fewer of each reason when long names would make the message higher than a phone', () => {
    const long = (id: string) => `${NAMES[id]} ${'x'.repeat(70)}`;
    const { text } = refusedRows([...refused('abc', 'in use'), ...refused('de', 'no access')], long);
    expect(text).toMatch(/^Alpha x+ and 2 more \(in use\); Delta x+ and 1 more \(no access\)$/);
  });
});

describe('withStillSelected', () => {
  it('says how many of the refused rows are still ticked, and nothing when none is', () => {
    expect(withStillSelected('2 of 4 changed', 2, 2)).toBe('2 of 4 changed. The 2 that failed are still selected.');
    expect(withStillSelected('2 of 4 changed.', 1, 2)).toBe('2 of 4 changed. 1 of the 2 that failed is still selected.');
    expect(withStillSelected('2 of 4 changed', 0, 2)).toBe('2 of 4 changed');
  });
});

it('nameWithOrg adds the customer only where there is one to tell', () => {
  expect(nameWithOrg('Alpha', 'Acme')).toBe('Alpha (Acme)');
  expect(nameWithOrg('Alpha', null)).toBe('Alpha');
});
