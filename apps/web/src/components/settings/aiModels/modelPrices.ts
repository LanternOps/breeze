import type { ModelRates } from '@breeze/shared';

const RATE_KEYS = ['inputCentsPerM', 'outputCentsPerM', 'cacheReadCentsPerM', 'cacheWriteCentsPerM'] as const;
export type RateKey = (typeof RATE_KEYS)[number];
/** The four prices as typed: US dollars per 1M tokens, the unit the model list shows. */
export type PriceDraft = Record<RateKey, string>;

/** Highest price the API takes (modelRatesSchema in @breeze/shared), in cents. */
const MAX_CENTS = 1_000_000;

export const EMPTY_PRICES: PriceDraft = { inputCentsPerM: '', outputCentsPerM: '', cacheReadCentsPerM: '', cacheWriteCentsPerM: '' };

// Stored with four decimals of a cent, which is six of a dollar: rounding there keeps both ways exact.
const centsToDollars = (cents: number) => String(Number((cents / 100).toFixed(6)));
const dollarsToCents = (dollars: number) => Math.round(dollars * 1_000_000) / 10_000;

export function ratesToDraft(rates: ModelRates | null): PriceDraft {
  if (!rates) return EMPTY_PRICES;
  return Object.fromEntries(RATE_KEYS.map((key) => [key, centsToDollars(rates[key])])) as PriceDraft;
}

/** All four blank: null (no price). All four valid: the rates in cents. Anything else: 'invalid'. */
export function draftToRates(draft: PriceDraft): ModelRates | null | 'invalid' {
  const typed = RATE_KEYS.map((key) => draft[key].trim());
  if (typed.every((value) => value === '')) return null;
  const cents = typed.map((value) => dollarsToCents(Number(value)));
  if (typed.some((value) => value === '') || cents.some((n) => !Number.isFinite(n) || n < 0 || n > MAX_CENTS)) return 'invalid';
  return Object.fromEntries(RATE_KEYS.map((key, i) => [key, cents[i]])) as ModelRates;
}

export const sameRates = (a: ModelRates | null, b: ModelRates | null) =>
  a === b || (a !== null && b !== null && RATE_KEYS.every((key) => a[key] === b[key]));
