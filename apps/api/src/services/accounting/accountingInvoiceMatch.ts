/**
 * After a create that was sent and never confirmed: is an invoice in the books
 * the one that it made (#15344)?
 *
 * Linking the wrong invoice makes every later update, payment and void land on a
 * stranger's document, so the number alone is no proof, and neither is the
 * number with the customer: number, customer, total and currency must all be the
 * same. Everything else that could be our invoice goes to a person.
 *
 * Neutral and without I/O: each provider reads its own books and describes what
 * it found as `BookInvoice`.
 */
import { AccountingProviderError, type AccountingRefusalCode } from './accountingProviderError';
import type { AccountingProviderId, EarlierInvoiceCreate } from './types';

export interface BookInvoice {
  id: string;
  customerId: string | null;
  currency: string | null;
  total: number | null;
  /** Voided or deleted. */
  gone: boolean;
  /** It carries the mark of another Breeze invoice. */
  ofAnotherInvoice?: boolean;
}
export interface WantedInvoice { customerId: string | null; currencyCode: string; total: string }

export type BookMatch<T> =
  | { kind: 'ours'; invoice: T }
  /** Nothing has this number. */
  | { kind: 'none' }
  /** Ours by number and customer, and voided or deleted since. */
  | { kind: 'voided' }
  /** The number and the customer match, but not the money. */
  | { kind: 'differs' }
  | { kind: 'several' }
  /** Another customer's invoice, or another Breeze invoice, has the number. */
  | { kind: 'taken' };

const cents = (value: number | string | null) => {
  const n = value === null || value === '' ? NaN : Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};

export function sameMoney(book: BookInvoice, want: WantedInvoice): boolean {
  return cents(book.total) !== null && cents(book.total) === cents(want.total)
    && (book.currency ?? '').toUpperCase() === want.currencyCode.toUpperCase();
}

/** `numbered`: every invoice in the books with our number. `linkedElsewhere`: ids that belong to other Breeze invoices. */
export function matchByNumber<T extends BookInvoice>(
  numbered: readonly T[], want: WantedInvoice, linkedElsewhere: ReadonlySet<string>,
): BookMatch<T> {
  if (numbered.length === 0) return { kind: 'none' };
  const ours = numbered.filter((i) => want.customerId !== null && i.customerId === want.customerId
    && !i.ofAnotherInvoice && !linkedElsewhere.has(i.id));
  const live = ours.filter((i) => !i.gone);
  if (live.length > 1) return { kind: 'several' };
  if (live[0]) return sameMoney(live[0], want) ? { kind: 'ours', invoice: live[0] } : { kind: 'differs' };
  return { kind: ours.length > 0 ? 'voided' : 'taken' };
}

const REFUSALS: Record<Exclude<BookMatch<unknown>['kind'], 'ours'>, AccountingRefusalCode> = {
  none: 'remote_absent', voided: 'remote_missing', differs: 'remote_unclear', several: 'duplicate_key', taken: 'number_taken',
};

/** The refusal that the coordinator turns into a message for a person (accountingInvoicePush.ts). */
export function invoiceMatchRefusal(
  provider: AccountingProviderId, kind: Exclude<BookMatch<unknown>['kind'], 'ours'>,
): AccountingProviderError {
  const operation = `${provider} invoice lookup`;
  return new AccountingProviderError({
    kind: kind === 'voided' ? 'not_found' : 'validation', provider, operation, providerCode: REFUSALS[kind],
    message: `${operation} could not tell for certain which invoice an earlier push made (${kind})`,
  });
}

/** What a push does with the match: the invoice to link, null to go on and create, or a refusal for a person. */
export function settleEarlierCreate<T>(provider: AccountingProviderId, match: BookMatch<T>, earlier: EarlierInvoiceCreate): T | null {
  if (match.kind === 'ours') return match.invoice;
  if (match.kind === 'none') {
    if (earlier.whenAbsent === 'ask') throw invoiceMatchRefusal(provider, 'none');
    return null;
  }
  // Two invoices of ours: a third one would never be the answer. And one that was
  // voided there was a decision, which pushing again must not undo.
  if (!earlier.personLooked || match.kind === 'several' || match.kind === 'voided') throw invoiceMatchRefusal(provider, match.kind);
  return null;
}
