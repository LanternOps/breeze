import { describe, expect, it } from 'vitest';
import type { AccountingPushQuestionFacts } from '@breeze/shared';
import {
  InvoicePushQuestion, matchByNumber, pushQuestionOf, sameMoney, sameQuestion, settleDuplicateNumber, settleForVoid, settleLook,
  type BookInvoice, type BookLook, type BookMatch,
} from './accountingInvoiceMatch';
import type { AccountingInvoicePushHooks } from './types';

const want = { number: 'INV-1', customerId: 'cust-1', currencyCode: 'USD', subtotal: '100.00' };
const book = (over: Partial<BookInvoice> = {}): BookInvoice => ({
  id: 'b-1', number: 'INV-1', customerId: 'cust-1', currency: 'USD', total: 107, taxTotal: 7, beforeTax: [100], date: '2026-12-27', version: '0', gone: false, ...over,
});
const kind = (...numbered: BookInvoice[]) => matchByNumber(numbered, want).kind;

describe('matchByNumber', () => {
  it('is ours when customer, currency and the amount before tax are the same, whatever the tax is', () => {
    expect(matchByNumber([book()], want)).toEqual({ kind: 'ours', invoice: book() });
    expect(kind(book({ total: 107.01, taxTotal: 7.01 }))).toBe('ours');
    expect(kind(book({ total: 100, taxTotal: 0 }))).toBe('ours');
    expect(kind(book({ currency: 'usd' }))).toBe('ours');
    // Prices with tax in them: the amounts Breeze sent are the total there.
    expect(kind(book({ total: 100, taxTotal: 6.54, beforeTax: [93.46, 100] }))).toBe('ours');
  });
  it('tolerates one cent, like the variance check, and no more', () => {
    for (const cent of [99.99, 100.01]) expect(kind(book({ beforeTax: [cent] }))).toBe('ours');
    for (const more of [99.98, 100.02, 250]) expect(kind(book({ beforeTax: [more] }))).toBe('differs');
    expect(sameMoney(book({ beforeTax: [107.01 - 7.01] }), want)).toBe(true); // float noise
  });
  it('is not ours when the money is unknown or in another currency', () => {
    expect(kind(book({ beforeTax: [] }))).toBe('differs');
    expect(kind(book({ currency: 'CAD' }))).toBe('differs');
    expect(kind(book({ currency: null }))).toBe('differs');
  });
  it('an invoice of somebody else, or of another Breeze invoice, only takes the number', () => {
    expect(kind(book({ customerId: 'cust-2' }))).toBe('taken');
    expect(kind(book({ customerId: null }))).toBe('taken');
    expect(kind(book({ ofAnotherInvoice: true }))).toBe('taken');
    expect(matchByNumber([book({ customerId: null })], { ...want, customerId: null }).kind).toBe('taken');
    expect(kind(book(), book({ id: 'b-2', customerId: 'cust-2' }))).toBe('ours');
  });
  it('tells nothing there, a voided one and several apart', () => {
    expect(kind()).toBe('none');
    expect(kind(book({ gone: true, beforeTax: [0] }))).toBe('voided');
    expect(kind(book({ gone: true, beforeTax: [0] }), book({ id: 'b-2' }))).toBe('ours');
    expect(kind(book(), book({ id: 'b-2' }))).toBe('several');
  });
});

const look = (match: BookMatch<BookInvoice>, alike: BookInvoice[] = []): BookLook<BookInvoice> => ({ match, alike });
const alike = book({ id: 'b-9', number: '1043' });
const stranger = book({ id: 's-1', customerId: 'cust-2' });

describe('pushQuestionOf', () => {
  it('names what was found, and offers only what is safe', () => {
    expect(pushQuestionOf(look({ kind: 'differs', invoices: [book({ beforeTax: [250], total: 250 })] }), want, false)).toEqual({
      kind: 'differs', number: 'INV-1', canCreate: false,
      found: [{ remoteId: 'b-1', number: 'INV-1', total: '250.00', currency: 'USD', date: '2026-12-27', role: 'candidate', canLink: true }],
    });
    expect(pushQuestionOf(look({ kind: 'several', invoices: [book(), book({ id: 'b-2' })] }), want, false)).toMatchObject({ kind: 'several', canCreate: false });
    expect(pushQuestionOf(look({ kind: 'taken', invoices: [stranger] }, [alike]), want, false)).toMatchObject({
      kind: 'taken', canCreate: true, found: [{ remoteId: 's-1', role: 'other_customer', canLink: false }, { remoteId: 'b-9', role: 'candidate', canLink: true }],
    });
    expect(pushQuestionOf(look({ kind: 'none' }, [alike]), want, false)).toMatchObject({ kind: 'other_number', canCreate: true, found: [{ canLink: true }] });
  });
  it('another currency can be seen but not linked', () => {
    expect(pushQuestionOf(look({ kind: 'differs', invoices: [book({ currency: 'CAD' })] }), want, false)!.found[0]).toMatchObject({ role: 'candidate', canLink: false });
  });
  it('nothing at all is a question only when the caller says so', () => {
    expect(pushQuestionOf(look({ kind: 'none' }), want, false)).toBeNull();
    expect(pushQuestionOf(look({ kind: 'none' }), want, true)).toEqual({ kind: 'absent', number: 'INV-1', canCreate: true, found: [] });
  });
  it('is the same question while the same invoices look the same', () => {
    const q = (l: BookLook<BookInvoice>) => pushQuestionOf(l, want, true) as AccountingPushQuestionFacts;
    const taken = q(look({ kind: 'taken', invoices: [stranger] }, [alike]));
    expect(sameQuestion(taken, { ...taken, found: [...taken.found].reverse() })).toBe(true);
    expect(sameQuestion(taken, q(look({ kind: 'taken', invoices: [stranger] })))).toBe(false);
    expect(sameQuestion(taken, q(look({ kind: 'taken', invoices: [{ ...stranger, total: 9 }] }, [alike])))).toBe(false);
  });
});

const asked = (fn: () => unknown) => {
  try { fn(); } catch (err) { if (err instanceof InvoicePushQuestion) return err.facts.kind; throw err; }
  return null;
};
const EARLIER: AccountingInvoicePushHooks = { earlierCreate: { expired: false, automatic: false, asked: false } };
const answer = (l: BookLook<BookInvoice>, whenAbsent = false): AccountingInvoicePushHooks => ({ ...EARLIER, createDespite: pushQuestionOf(l, want, whenAbsent)! });

describe('settleLook: before a create that may be a repeat', () => {
  const settle = (l: BookLook<BookInvoice>, hooks = EARLIER) => settleLook('quickbooks', l, want, hooks);
  it('links ours, and creates when nothing is there', () => {
    expect(settle(look({ kind: 'ours', invoice: book() }))).toEqual(book());
    expect(settle(look({ kind: 'none' }))).toBeNull();
  });
  it('too old to repeat and nothing there: asks only when nobody asked for the push', () => {
    const old = (automatic: boolean) => ({ earlierCreate: { expired: true, automatic, asked: false } });
    expect(asked(() => settle(look({ kind: 'none' }), old(true)))).toBe('absent');
    expect(settle(look({ kind: 'none' }), old(false))).toBeNull();
  });
  it('with an open question nothing is created without its answer', () => {
    const open = { earlierCreate: { expired: false, automatic: false, asked: true } };
    expect(asked(() => settle(look({ kind: 'none' }), open))).toBe('absent');
    expect(settle(look({ kind: 'ours', invoice: book() }), open)).toEqual(book());
    expect(settle(look({ kind: 'none' }), { ...open, createDespite: pushQuestionOf(look({ kind: 'none' }), want, true)! })).toBeNull();
  });
  it.each([
    ['taken', look({ kind: 'taken', invoices: [stranger] })], ['other_number', look({ kind: 'none' }, [alike])],
  ] as const)('%s: "create a new one" holds for exactly this question', (k, l) => {
    expect(asked(() => settle(l))).toBe(k);
    expect(settle(l, answer(l))).toBeNull();
    const changed = { ...l, alike: [...l.alike, book({ id: 'b-10', number: '1044' })] };
    expect(asked(() => settle(changed, answer(l)))).toBe(k);
  });
  it.each(['differs', 'several'] as const)('%s: no answer makes a second invoice', (k) => {
    const l = look({ kind: k, invoices: [book({ beforeTax: [250] })] });
    expect(asked(() => settle(l, answer(l)))).toBe(k);
  });
  it('one that was voided there is not created again', () => {
    expect(() => settle(look({ kind: 'voided' }))).toThrow(expect.objectContaining({ kind: 'not_found', providerCode: 'remote_missing' }));
  });
});

describe('settleDuplicateNumber: the provider refused our number', () => {
  const settle = (l: BookLook<BookInvoice>, hooks: AccountingInvoicePushHooks) => settleDuplicateNumber('quickbooks', l, want, hooks);
  it('a first push takes another number only when the number is not our customer\'s', () => {
    expect(settle(look({ kind: 'taken', invoices: [stranger] }), {})).toBeNull();
    expect(settle(look({ kind: 'none' }), {})).toBeNull();
    expect(settle(look({ kind: 'ours', invoice: book() }), {})).toEqual(book());
    expect(asked(() => settle(look({ kind: 'differs', invoices: [book()] }), {}))).toBe('differs');
  });
  it('after an unclear create, a number that nobody shows is most likely our own', () => {
    expect(() => settle(look({ kind: 'none' }), EARLIER)).toThrow(expect.objectContaining({ providerCode: 'remote_not_visible' }));
  });
  it('after an unclear create, another customer\'s number needs the answer of a person', () => {
    const l = look({ kind: 'taken', invoices: [stranger] });
    expect(asked(() => settle(l, EARLIER))).toBe('taken');
    expect(settle(l, answer(l))).toBeNull();
  });
});

describe('settleForVoid', () => {
  const settle = (l: BookLook<BookInvoice>) => settleForVoid('xero', l, want);
  it('finds ours, and nothing when it is voided, absent or only the number of somebody else', () => {
    expect(settle(look({ kind: 'ours', invoice: book() }))).toEqual(book());
    expect(settle(look({ kind: 'voided' }))).toBeNull();
    expect(settle(look({ kind: 'none' }))).toBeNull();
    expect(settle(look({ kind: 'taken', invoices: [stranger] }))).toBeNull();
  });
  it('asks when an invoice of our customer could be it', () => {
    expect(asked(() => settle(look({ kind: 'taken', invoices: [stranger] }, [alike])))).toBe('taken');
    expect(asked(() => settle(look({ kind: 'differs', invoices: [book()] })))).toBe('differs');
  });
});

it('a question keeps the neutral refusal codes', () => {
  const code = (l: BookLook<BookInvoice>) => new InvoicePushQuestion('xero', pushQuestionOf(l, want, true)!).providerCode;
  expect([code(look({ kind: 'none' })), code(look({ kind: 'taken', invoices: [stranger] })), code(look({ kind: 'differs', invoices: [book()] }))])
    .toEqual(['remote_absent', 'number_taken', 'remote_unclear']);
});
