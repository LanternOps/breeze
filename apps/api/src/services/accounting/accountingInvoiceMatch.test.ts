import { describe, expect, it } from 'vitest';
import { invoiceMatchRefusal, matchByNumber, settleEarlierCreate, type BookInvoice, type BookMatch } from './accountingInvoiceMatch';
import type { EarlierInvoiceCreate } from './types';

const want = { customerId: 'cust-1', currencyCode: 'USD', total: '100.00' };
const book = (over: Partial<BookInvoice> = {}): BookInvoice => ({ id: 'b-1', customerId: 'cust-1', currency: 'USD', total: 100, gone: false, ...over });
const none = new Set<string>();
const kind = (numbered: BookInvoice[], linked: ReadonlySet<string> = none) => matchByNumber(numbered, want, linked).kind;

describe('matchByNumber', () => {
  it('is ours only when customer, total and currency are the same', () => {
    expect(matchByNumber([book()], want, none)).toEqual({ kind: 'ours', invoice: book() });
    expect(kind([book({ currency: 'usd', total: 100.001 })])).toBe('ours');
    expect(kind([book({ total: 100.01 })])).toBe('differs');
    expect(kind([book({ total: null })])).toBe('differs');
    expect(kind([book({ currency: 'CAD' })])).toBe('differs');
    expect(kind([book({ currency: null })])).toBe('differs');
  });
  it('an invoice of somebody else, or of another Breeze invoice, only takes the number', () => {
    expect(kind([book({ customerId: 'cust-2' })])).toBe('taken');
    expect(kind([book({ customerId: null })])).toBe('taken');
    expect(kind([book({ ofAnotherInvoice: true })])).toBe('taken');
    expect(kind([book()], new Set(['b-1']))).toBe('taken');
    expect(matchByNumber([book({ customerId: null })], { ...want, customerId: null }, none).kind).toBe('taken');
    expect(kind([book(), book({ id: 'b-2', customerId: 'cust-2' })])).toBe('ours');
  });
  it('tells nothing there, a voided one and several apart', () => {
    expect(kind([])).toBe('none');
    expect(kind([book({ gone: true, total: 0 })])).toBe('voided');
    expect(kind([book({ gone: true, total: 0 }), book({ id: 'b-2' })])).toBe('ours');
    expect(kind([book(), book({ id: 'b-2' })])).toBe('several');
  });
});

describe('settleEarlierCreate', () => {
  const earlier = (over: Partial<EarlierInvoiceCreate> = {}): EarlierInvoiceCreate =>
    ({ personLooked: false, whenAbsent: 'create', expired: false, linkedElsewhere: async () => none, ...over });
  const settle = (match: BookMatch<string>, over?: Partial<EarlierInvoiceCreate>) => settleEarlierCreate('quickbooks', match, earlier(over));
  it('links ours, and creates when nothing is there', () => {
    expect(settle({ kind: 'ours', invoice: 'x' })).toBe('x');
    expect(settle({ kind: 'none' })).toBeNull();
    expect(() => settle({ kind: 'none' }, { whenAbsent: 'ask' })).toThrow(/could not tell/);
  });
  it.each(['differs', 'taken'] as const)('%s stops Breeze, and not a person who looked', (k) => {
    expect(() => settle({ kind: k })).toThrow(/could not tell/);
    expect(settle({ kind: k }, { personLooked: true })).toBeNull();
  });
  it.each(['several', 'voided'] as const)('%s always stops', (k) => {
    expect(() => settle({ kind: k }, { personLooked: true })).toThrow(/could not tell/);
  });
  it('a refusal says what was seen, in the neutral codes', () => {
    expect((['none', 'voided', 'differs', 'several', 'taken'] as const).map((k) => invoiceMatchRefusal('xero', k).providerCode))
      .toEqual(['remote_absent', 'remote_missing', 'remote_unclear', 'duplicate_key', 'number_taken']);
  });
});
