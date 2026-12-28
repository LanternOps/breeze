import type { ModelRates } from '@breeze/shared';

const RATE_KEYS = ['inputCentsPerM', 'outputCentsPerM', 'cacheReadCentsPerM', 'cacheWriteCentsPerM'] as const;
export type RateKey = (typeof RATE_KEYS)[number];
/** The four prices as typed: US dollars per 1M tokens, the unit the model list shows. */
export type PriceDraft = Record<RateKey, string>;

/** Highest price the API takes (modelRatesSchema in @breeze/shared), in cents. */
const MAX_CENTS = 1_000_000;

export const EMPTY_PRICES: PriceDraft = { inputCentsPerM: '', outputCentsPerM: '', cacheReadCentsPerM: '', cacheWriteCentsPerM: '' };

// Stored with six decimals of a cent (numeric(20,6) in aiModelRegistry.ts), which is
// eight of a dollar: rounding there keeps both ways exact. `toFixed`, because a small
// number as text is "1e-8".
const centsToDollars = (cents: number) => (cents / 100).toFixed(8).replace(/\.?0+$/, '');
const dollarsToCents = (dollars: number) => Math.round(dollars * 100_000_000) / 1_000_000;

const PLAIN_NUMBER = /^(?:\d+[.,]?\d*|[.,]\d+)$/;
/** "10,000" and "1,234" may mean thousands. "0,125" cannot. */
const MAYBE_THOUSANDS = /^0*[1-9]\d*,\d{3}$/;

/** A price as typed, with a point or a comma for the decimals. NaN when it is not clear which number is meant. */
const parseDollars = (text: string) =>
  (PLAIN_NUMBER.test(text) && !MAYBE_THOUSANDS.test(text) ? Number(text.replace(',', '.')) : Number.NaN);

export function ratesToDraft(rates: ModelRates | null): PriceDraft {
  if (!rates) return EMPTY_PRICES;
  return Object.fromEntries(RATE_KEYS.map((key) => [key, centsToDollars(rates[key])])) as PriceDraft;
}

export type PriceError = 'invalid' | 'too_small';

/**
 * All four blank: null (no price). All four valid: the rates in cents. A price
 * above 0 that would be stored as 0, which means free: 'too_small'. Anything
 * else: 'invalid'. A price that still reads as `stored` does keeps its stored value.
 */
export function draftToRates(draft: PriceDraft, stored: ModelRates | null = null): ModelRates | null | PriceError {
  const typed = RATE_KEYS.map((key) => draft[key].trim());
  if (typed.every((value) => value === '')) return null;
  const shown = ratesToDraft(stored);
  const rates = {} as ModelRates;
  let tooSmall = false;
  for (const [i, key] of RATE_KEYS.entries()) {
    if (stored && typed[i] === shown[key]) {
      rates[key] = stored[key];
      continue;
    }
    const dollars = parseDollars(typed[i]!);
    const cents = dollarsToCents(dollars);
    if (!Number.isFinite(cents) || cents > MAX_CENTS) return 'invalid';
    if (dollars > 0 && cents === 0) tooSmall = true;
    rates[key] = cents;
  }
  return tooSmall ? 'too_small' : rates;
}

/** Literal keys: the i18n keyUsage test cannot check template keys. */
export const PRICE_ERROR_KEYS = {
  invalid: 'aiModels.offering.invalidPrices',
  too_small: 'aiModels.offering.priceTooSmall',
} as const;

export const sameRates = (a: ModelRates | null, b: ModelRates | null) =>
  a === b || (a !== null && b !== null && RATE_KEYS.every((key) => a[key] === b[key]));
