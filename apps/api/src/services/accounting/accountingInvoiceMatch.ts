/**
 * Is an invoice in the books the one that Breeze is about to create, or created
 * without getting an answer (#15344)?
 *
 * Linking the wrong invoice makes every later update, payment and void land on a
 * stranger's document, and creating it again bills the customer twice in the
 * books. So Breeze links by itself only when number, customer, currency and the
 * amount BEFORE TAX are the same. The tax is not compared: both providers work it
 * out themselves, and an invoice of ours with another tax is the known "synced
 * with tax variance" (accountingInvoiceTotals.ts). Everything else that could be
 * our invoice becomes a question to a person.
 *
 * Neutral and without I/O: each provider reads its own books and describes what
 * it found as `BookInvoice`.
 */
import type { AccountingFoundInvoice, AccountingPushQuestionFacts } from '@breeze/shared';
import { AccountingProviderError, type AccountingRefusalCode } from './accountingProviderError';
import type { AccountingInvoicePushHooks, AccountingProviderId, InvoicePushResult } from './types';

export interface BookInvoice {
  id: string;
  number: string | null;
  customerId: string | null;
  currency: string | null;
  total: number | null;
  taxTotal: number | null;
  /** The amounts in the books that can be Breeze's amount before tax. More than one when the books hold prices with tax in them. */
  beforeTax: readonly number[];
  /** ISO date. */
  date: string | null;
  version: string | null;
  /** Voided or deleted. */
  gone: boolean;
  /** It carries the mark of another Breeze invoice, or is linked to one. */
  ofAnotherInvoice?: boolean;
}
export interface WantedInvoice {
  number: string; customerId: string | null; currencyCode: string;
  /** Major-unit decimal string: what the pushed lines add up to. */
  subtotal: string;
}

export type BookMatch<T> =
  | { kind: 'ours'; invoice: T }
  /** Nothing has this number. */
  | { kind: 'none' }
  /** Ours by number and customer, and voided or deleted since. */
  | { kind: 'voided' }
  /** The number and the customer match, but not the money. */
  | { kind: 'differs'; invoices: readonly T[] }
  | { kind: 'several'; invoices: readonly T[] }
  /** Another customer's invoice, or another Breeze invoice, has the number. */
  | { kind: 'taken'; invoices: readonly T[] };

/** What one look into the books shows. */
export interface BookLook<T> {
  match: BookMatch<T>;
  /** Invoices of our customer with our day and our money, but another number. */
  alike: readonly T[];
}

const cents = (value: number | string | null) => {
  const n = value === null || value === '' ? NaN : Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};
const sameCurrency = (book: BookInvoice, want: WantedInvoice) => (book.currency ?? '').toUpperCase() === want.currencyCode.toUpperCase();

/** Same currency and the same amount before tax, with the 1 cent that `computeRemoteVariance` tolerates as well. */
export function sameMoney(book: BookInvoice, want: WantedInvoice): boolean {
  const wanted = cents(want.subtotal);
  return wanted !== null && sameCurrency(book, want)
    && book.beforeTax.some((amount) => { const c = cents(amount); return c !== null && Math.abs(c - wanted) <= 1; });
}

/** `numbered`: every invoice in the books with our number. */
export function matchByNumber<T extends BookInvoice>(numbered: readonly T[], want: WantedInvoice): BookMatch<T> {
  if (numbered.length === 0) return { kind: 'none' };
  const ours = numbered.filter((i) => want.customerId !== null && i.customerId === want.customerId && !i.ofAnotherInvoice);
  const live = ours.filter((i) => !i.gone);
  if (live.length > 1) return { kind: 'several', invoices: live };
  if (live[0]) return sameMoney(live[0], want) ? { kind: 'ours', invoice: live[0] } : { kind: 'differs', invoices: live };
  return ours.length > 0 ? { kind: 'voided' } : { kind: 'taken', invoices: numbered.filter((i) => !i.gone) };
}

// ---------------------------------------------------------------------------
// The question
// ---------------------------------------------------------------------------

/** A question shows this many invoices at most. */
const FOUND_MAX = 10;

export function describeFound(book: BookInvoice, want: WantedInvoice): AccountingFoundInvoice {
  const candidate = !book.ofAnotherInvoice && want.customerId !== null && book.customerId === want.customerId;
  return {
    remoteId: book.id, number: book.number, total: book.total === null ? null : book.total.toFixed(2), currency: book.currency, date: book.date,
    role: candidate ? 'candidate' : book.ofAnotherInvoice ? 'other_invoice' : 'other_customer',
    // Payments of this invoice would go to it in this invoice's currency.
    canLink: candidate && !book.gone && sameCurrency(book, want),
  };
}

/** What a person has to decide, or null. `whenAbsent`: also when the books show nothing at all. */
export function pushQuestionOf<T extends BookInvoice>(
  look: BookLook<T>, want: WantedInvoice, whenAbsent: boolean,
): AccountingPushQuestionFacts | null {
  const facts = (kind: AccountingPushQuestionFacts['kind'], found: readonly T[], canCreate: boolean): AccountingPushQuestionFacts =>
    ({ kind, number: want.number, found: found.slice(0, FOUND_MAX).map((i) => describeFound(i, want)), canCreate });
  switch (look.match.kind) {
    case 'ours': case 'voided': return null;
    case 'differs': case 'several': return facts(look.match.kind, look.match.invoices, false);
    case 'taken': return facts('taken', [...look.match.invoices, ...look.alike], true);
    case 'none': return look.alike.length > 0 ? facts('other_number', look.alike, true) : whenAbsent ? facts('absent', [], true) : null;
  }
}

/** The same question about the same invoices? Then it keeps its name, and an answer to it still holds. */
export function sameQuestion(a: AccountingPushQuestionFacts, b: AccountingPushQuestionFacts): boolean {
  const essence = (q: AccountingPushQuestionFacts) => JSON.stringify([q.kind, q.number, q.canCreate,
    q.found.map((f) => [f.remoteId, f.number, f.total, f.currency, f.date, f.role, f.canLink]).sort()]);
  return essence(a) === essence(b);
}

const REFUSALS: Record<AccountingPushQuestionFacts['kind'], AccountingRefusalCode> = {
  differs: 'remote_unclear', several: 'remote_unclear', other_number: 'remote_unclear', taken: 'number_taken', absent: 'remote_absent',
};

/** A provider stops here, before anything is sent, because a person has to decide (accountingInvoicePush.ts asks them). */
export class InvoicePushQuestion extends AccountingProviderError {
  constructor(provider: AccountingProviderId, readonly facts: AccountingPushQuestionFacts) {
    super({
      kind: 'validation', provider, operation: `${provider} invoice lookup`, providerCode: REFUSALS[facts.kind],
      message: `${provider} invoice lookup: a person has to decide (${facts.kind})`,
    });
    this.name = 'InvoicePushQuestion';
  }
}

function refusal(provider: AccountingProviderId, providerCode: 'remote_missing' | 'remote_not_visible' | 'remote_unclear', message: string): AccountingProviderError {
  return new AccountingProviderError({
    kind: providerCode === 'remote_missing' ? 'not_found' : 'validation', provider, operation: `${provider} invoice lookup`, providerCode, message,
  });
}
/** Voided there since the earlier create. That was a decision, which pushing again must not undo. */
export const voidedInBooks = (provider: AccountingProviderId) => refusal(provider, 'remote_missing', 'The invoice was voided or deleted there');
/** Nothing to compare with: the organization is not linked to a customer any more. */
export const nothingToCompare = (provider: AccountingProviderId) => refusal(provider, 'remote_unclear', 'No number or customer to look the invoice up by');

/** The invoice to link, null to go on and create, or a question. For the look before a create that may be a repeat. */
export function settleLook<T extends BookInvoice>(
  provider: AccountingProviderId, look: BookLook<T>, want: WantedInvoice, hooks: AccountingInvoicePushHooks,
): T | null {
  if (look.match.kind === 'ours') return look.match.invoice;
  if (look.match.kind === 'voided') throw voidedInBooks(provider);
  const earlier = hooks.earlierCreate;
  const facts = pushQuestionOf(look, want, earlier !== undefined && (earlier.asked || (earlier.expired && earlier.automatic)));
  if (facts && !answered(facts, hooks)) throw new InvoicePushQuestion(provider, facts);
  return null;
}

/** "Create a new one" holds for exactly the question it was given to. */
function answered(facts: AccountingPushQuestionFacts, hooks: AccountingInvoicePushHooks): boolean {
  return facts.canCreate && hooks.createDespite !== undefined && sameQuestion(facts, hooks.createDespite);
}

/**
 * The provider refused our number as a duplicate. The invoice to link, or null:
 * create it under a number of the provider's choice. That is only for a number
 * that belongs to somebody else. While a live invoice there has our number and
 * our customer, no answer and no repeat makes a second one.
 */
export function settleDuplicateNumber<T extends BookInvoice>(
  provider: AccountingProviderId, look: BookLook<T>, want: WantedInvoice, hooks: AccountingInvoicePushHooks,
): T | null {
  if (look.match.kind === 'ours') return look.match.invoice;
  const facts = pushQuestionOf(look, want, false);
  if (facts && !facts.canCreate) throw new InvoicePushQuestion(provider, facts);
  if (!hooks.earlierCreate) return null;
  if (look.match.kind === 'voided') throw voidedInBooks(provider);
  // The number is in use and nothing shows by whom: probably our own earlier create, not visible yet.
  if (look.match.kind === 'none') throw refusal(provider, 'remote_not_visible', 'The number is in use, but no invoice shows it yet');
  if (facts && !answered(facts, hooks)) throw new InvoicePushQuestion(provider, facts);
  return null;
}

/**
 * For a void: the invoice that an unconfirmed create left there, null when the
 * books do not show it, or a question. The invoice of another customer is never
 * part of what staff are asked to look at.
 */
export function settleForVoid<T extends BookInvoice>(provider: AccountingProviderId, look: BookLook<T>, want: WantedInvoice): T | null {
  if (look.match.kind === 'ours') return look.match.invoice;
  if (look.match.kind === 'taken' && look.alike.length === 0) return null;
  const facts = pushQuestionOf(look, want, false);
  if (facts) throw new InvoicePushQuestion(provider, facts);
  return null;
}

/** An invoice that is linked as it stands, in the form of a push result: the caller compares tax and total and records the difference. */
export function bookToPushResult(book: BookInvoice): InvoicePushResult {
  return {
    id: book.id, ...(book.number ? { docNumber: book.number } : {}), ...(book.version ? { remoteVersion: book.version } : {}),
    remoteTaxTotal: book.taxTotal === null ? null : book.taxTotal.toFixed(2), remoteTotal: book.total === null ? null : book.total.toFixed(2),
  };
}
