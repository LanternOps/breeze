/**
 * Shapes and arithmetic shared by the totals above the invoice, quote and
 * contract lists. Amounts are exact decimals from the database, one per
 * currency; nothing here adds two currencies together.
 */
import { roundToCurrency } from '@breeze/shared';

export interface CurrencyAmount {
  currencyCode: string;
  /** Fixed-2 decimal string, like every amount on the wire. */
  amount: string;
}

/** Newest first; created_at texts of one column compare like the times they stand for. Undated groups are left out. */
export function newestFirst<T>(groups: readonly T[], newest: (g: T) => string | null): T[] {
  return groups.filter((g) => newest(g) !== null).sort((a, b) => (newest(a)! < newest(b)! ? 1 : newest(a)! > newest(b)! ? -1 : 0));
}

const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));

/** Fixed-point digits kept below the cent before the one final rounding. */
const SCALE = 10n ** 12n;

/**
 * Sum of `cents / months` over the parts, rounded ONCE, half up, at the
 * currency's minor unit. Exact: the parts are added as one fraction, so 1/3 + 2/3
 * of a cent is a cent and not two rounded halves.
 */
export function monthlyAmount(parts: readonly { cents: bigint; months: number }[], currencyCode: string): string {
  let num = 0n;
  let den = 1n;
  for (const p of parts) {
    const months = BigInt(p.months);
    num = num * months + p.cents * den;
    den *= months;
    const g = gcd(num < 0n ? -num : num, den) || 1n;
    num /= g; den /= g;
  }
  // To a decimal string for roundToCurrency. The cut-off digits are at 1e-14 of a
  // major unit; a value exactly on a half has a short expansion or none at all.
  const neg = num < 0n;
  const scaled = ((neg ? -num : num) * SCALE) / den;
  const digits = scaled.toString().padStart(15, '0');
  return roundToCurrency(`${neg ? '-' : ''}${digits.slice(0, -14)}.${digits.slice(-14)}`, currencyCode);
}

/** '1234.50' → 123450n. */
export function decimalToCents(value: string): bigint {
  const [whole = '0', frac = ''] = value.replace('-', '').split('.');
  const cents = BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0').slice(0, 2));
  return value.startsWith('-') ? -cents : cents;
}
