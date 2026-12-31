import { roundToCurrency, toCents } from '@breeze/shared';
import type { InvoiceLine } from './invoiceTypes';

type TotalsLine = Pick<InvoiceLine, 'customerVisible' | 'taxable' | 'lineTotal'>;

/**
 * An invoice's figures at a tax rate, step for step as the API's
 * `computeInvoiceTotals` (services/invoiceMath.ts) works them out: sum the
 * persisted lineTotal over customer-visible lines (bundle children persist
 * '0.00', so recomputing qty×price would count them twice), round the tax half-up
 * at the classic cent boundary FIRST (rounding the major-unit float instead loses
 * ties to FP noise), then let the CURRENCY decide each figure's final boundary,
 * the total built from the already-rounded subtotal + tax. A 2-decimal-only
 * rounding would promise a fractional yen that the server never produces (#6441).
 */
export function invoiceTotalsAtRate(lines: TotalsLine[], taxRate: string | null | undefined, currency: string) {
  let subtotalCents = 0;
  let taxableCents = 0;
  for (const l of lines) {
    if (!l.customerVisible) continue;
    const cents = toCents(l.lineTotal);
    subtotalCents += cents;
    if (l.taxable) taxableCents += cents;
  }
  const taxCents = Math.floor(taxableCents * (taxRate ? Number(taxRate) : 0) + 0.5);
  const subtotal = roundToCurrency(subtotalCents / 100, currency);
  const taxTotal = roundToCurrency(taxCents / 100, currency);
  return { subtotal, taxTotal, total: roundToCurrency(Number(subtotal) + Number(taxTotal), currency) };
}
