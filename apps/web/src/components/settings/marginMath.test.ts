import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { startPrice, computeMarginBreakdown, formatMarginSummary, feedCurrencyCode, marginGuard } from './marginMath';

describe('startPrice', () => {
  it('applies the markup over the cost, rounded to cents', () => {
    expect(startPrice(100, 150, 25, 'USD')).toBe('125.00');
    expect(startPrice(100, 150, 0, 'USD')).toBe('100.00');
    expect(startPrice(33.33, null, 30, 'USD')).toBe('43.33'); // 43.329 -> 43.33
  });
  it('is the list price, else the cost, else blank without a markup', () => {
    expect(startPrice(100, 150, null, 'USD')).toBe('150.00');
    expect(startPrice('100.00', null, null, 'USD')).toBe('100.00');
    expect(startPrice(null, '', 25, 'USD')).toBe('');
    expect(startPrice('n/a', undefined, 25, 'USD')).toBe('');
  });
  it('does not apply the markup to a cost of 0', () => {
    expect(startPrice(0, 150, 25, 'USD')).toBe('150.00');
    expect(startPrice('0.00', '22.50', 25, 'USD')).toBe('22.50');
  });
  it.each([
    ['a list price of 0', 100, 0, '100.00'],
    ['a list price of 0 and no cost', null, '0.00', ''],
    ['a cost of 0 and no list price', 0, null, ''],
    ['both 0', '0.00', '0.00', ''],
    ['a negative list price', null, -5, ''],
  ])('takes %s for a feed without that price', (_name, cost, listPrice, expected) => {
    expect(startPrice(cost, listPrice, null, 'USD')).toBe(expected);
    if (expected === '') expect(startPrice(cost, listPrice, 25, 'USD')).toBe('');
  });
  it('rounds to the minor unit of the currency', () => {
    expect(startPrice(1333, null, 25, 'JPY')).toBe('1666.00'); // 1666.25
    expect(startPrice(null, '1500.50', null, 'JPY')).toBe('1501.00');
  });
});

describe('computeMarginBreakdown', () => {
  it('returns null when cost or price is missing', () => {
    expect(computeMarginBreakdown(null, 100)).toBeNull();
    expect(computeMarginBreakdown(100, null)).toBeNull();
  });

  it('computes markup, margin, and profit', () => {
    const b = computeMarginBreakdown(100, 125)!;
    expect(b.profit).toBe(25);
    expect(b.markupPct).toBeCloseTo(25, 5); // 25/100
    expect(b.marginPct).toBeCloseTo(20, 5); // 25/125
  });

  it('reports negative profit when selling below cost', () => {
    const b = computeMarginBreakdown(100, 80)!;
    expect(b.profit).toBe(-20);
    expect(b.markupPct).toBeCloseTo(-20, 5);
  });

  it('avoids divide-by-zero on a zero cost', () => {
    const b = computeMarginBreakdown(0, 50)!;
    expect(b.markupPct).toBe(0);
    expect(b.marginPct).toBeCloseTo(100, 5);
  });
});

describe('formatMarginSummary', () => {
  it('renders a one-line summary with currency', () => {
    const b = computeMarginBreakdown(100, 125)!;
    expect(formatMarginSummary(b, 'USD')).toBe('Margin 20.0% · Markup 25.0% · Profit USD 25.00');
  });
});

describe('feedCurrencyCode', () => {
  it('normalizes a feed currency to trimmed uppercase ISO and keeps null explicit', () => {
    expect(feedCurrencyCode(' cad ')).toBe('CAD');
    expect(feedCurrencyCode('USD')).toBe('USD');
    expect(feedCurrencyCode(null)).toBeNull();
    expect(feedCurrencyCode(undefined)).toBeNull();
    expect(feedCurrencyCode('   ')).toBeNull();
  });
});

describe('marginGuard', () => {
  it('refuses a margin preview when the feed cost currency differs from the partner currency', () => {
    expect(marginGuard('CAD', 'USD')).toBe(false);
  });

  it('assumes the partner currency when the feed gave no currency (matches the API default)', () => {
    expect(marginGuard(null, 'USD')).toBe(true);
  });

  it('compares case-insensitively', () => {
    expect(marginGuard('usd', 'USD')).toBe(true);
    expect(marginGuard(' eur ', 'eur')).toBe(true);
  });
});

describe('feedMatchesCurrency (quote-currency gate, multi-currency wave 3 review #3)', () => {
  it('only matches an explicit, equal ISO code — a missing feed currency is unknown, not assumed', async () => {
    const { feedMatchesCurrency } = await import('./marginMath');
    expect(feedMatchesCurrency('usd', 'USD')).toBe(true);
    expect(feedMatchesCurrency(' eur ', 'eur')).toBe(true);
    expect(feedMatchesCurrency('USD', 'EUR')).toBe(false);
    expect(feedMatchesCurrency(null, 'USD')).toBe(false);
    expect(feedMatchesCurrency(undefined, 'USD')).toBe(false);
    expect(feedMatchesCurrency('', 'USD')).toBe(false);
  });
});

describe('formatMarginSummary in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('words the line and its numbers in that language', () => {
    const line = formatMarginSummary(computeMarginBreakdown(100, 125)!, 'USD').replace(/\s/g, ' ');
    expect(line).toBe('Marge 20,0 % · Aufschlag 25,0 % · Gewinn USD 25,00');
  });
});
