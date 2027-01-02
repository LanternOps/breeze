import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';
import ReadFailed from '../../shared/ReadFailed';
import { pax8Search, pax8Pricing, type Pax8Product, type Pax8PriceOption } from '../../../lib/api/distributors';
import { computeMarginBreakdown, formatMarginSummary, feedCurrencyCode, feedMatchesCurrency, startPrice } from '../../settings/marginMath';
import { FieldRefusal, moneyError } from './QuoteLineRows';
import { SearchOutcome } from './DistributorLookup';

function toMoney(value: string): number | null {
  if (!value.trim()) return null;
  return moneyError(value, 'invalid', 'invalid') ? null : Number(value);
}

interface Props {
  blockId: string;
  busy: boolean;
  /** The QUOTE's currency — the sell price typed here is stamped with it by
   *  the caller, so a feed number is only prefilled/compared when the Pax8
   *  term is priced in the same currency (no conversion, ever). */
  currencyCode: string;
  /** Partner default markup over cost (%). Null: none set, so the list price is the start price. */
  defaultMarkupPct: number | null;
  onImportAdd: (product: Pax8Product, term: Pax8PriceOption, sellPrice: number) => void;
}

/** The products one search shows. */
const SEARCH_LIMIT = 20;

export default function Pax8ProductLookup({ blockId, busy, currencyCode, defaultMarkupPct, onImportAdd }: Props) {
  const { t } = useTranslation('billing');
  // Quote-currency gate: a Pax8 term priced in another (or an unknown) currency
  // never seeds the sell field and never feeds the margin preview — the
  // operator must type a price in the quote currency. Never a 'USD' fallback.
  // The start price is the buy rate plus the partner's default markup; without
  // a markup it is the suggested retail price.
  const defaultSellPrice = useCallback((opt: Pax8PriceOption | undefined): string => {
    if (!opt || !feedMatchesCurrency(opt.currencyCode, currencyCode)) return '';
    return startPrice(opt.partnerBuyRate, opt.suggestedRetailPrice, defaultMarkupPct, currencyCode);
  }, [currencyCode, defaultMarkupPct]);
  const [query, setQuery] = useState('');
  const [products, setProducts] = useState<Pax8Product[]>([]);
  const [pricing, setPricing] = useState<Record<string, Pax8PriceOption[]>>({});
  const [termIndex, setTermIndex] = useState<Record<string, number>>({});
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Products whose prices could not be read. Never stored as "no prices": that
  // would leave Import & add disabled with nothing to say why.
  const [pricingFailed, setPricingFailed] = useState<Record<string, boolean>>({});
  /** How many products the last search brought; null while one runs and after a failure. */
  const [found, setFound] = useState<number | null>(null);
  /** The query that was answered with nothing; another query was not searched yet. */
  const [noResultsFor, setNoResultsFor] = useState<string | null>(null);

  // The gate has to survive a currency change made AFTER the lookup (#3775
  // review #4). `prices` was seeded only when pricing loaded or a term was
  // picked, while the note and margin recompute every render — so switching the
  // quote currency with results on screen left the foreign-currency number in
  // the field for Import & add to stamp with the NEW currency. Re-derive
  // against each product's SELECTED term, and only on an actual currency
  // change, so a hand-typed price survives ordinary re-renders.
  const prevCurrency = useRef(currencyCode);
  useEffect(() => {
    if (prevCurrency.current === currencyCode) return;
    prevCurrency.current = currencyCode;
    setPrices(Object.fromEntries(products.map((p) => {
      const options = pricing[p.pax8ProductId] ?? [];
      return [p.pax8ProductId, defaultSellPrice(options[termIndex[p.pax8ProductId] ?? 0])];
    })));
  }, [currencyCode, products, pricing, termIndex, defaultSellPrice]);

  // The markup can arrive after a search: move the prices that still hold the
  // old start price, and leave a typed one alone.
  const prevDefault = useRef(defaultSellPrice);
  useEffect(() => {
    const before = prevDefault.current;
    prevDefault.current = defaultSellPrice;
    setPrices((cur) => Object.fromEntries(Object.entries(cur).map(([id, price]) => {
      const term = pricing[id]?.[termIndex[id] ?? 0];
      return [id, price === before(term) ? defaultSellPrice(term) : price];
    })));
    // Only a new pricing rule re-prices; a term change sets its own price.
  }, [defaultSellPrice]);

  // Read when the pricing arrives: a markup that is read meanwhile counts.
  const defaultPriceRef = useRef(defaultSellPrice);
  defaultPriceRef.current = defaultSellPrice;

  const loadPricing = async (productId: string) => {
    if (pricing[productId]) return;
    try {
      const res = await pax8Pricing(productId);
      const body = res.ok ? ((await res.json().catch(() => null)) as { data?: Pax8PriceOption[] } | null) : null;
      const options = body?.data;
      if (!Array.isArray(options)) throw new Error('pax8 pricing read failed');
      setPricingFailed((s) => ({ ...s, [productId]: false }));
      setPricing((s) => ({ ...s, [productId]: options }));
      setTermIndex((s) => ({ ...s, [productId]: 0 }));
      const first = options[0];
      if (first) setPrices((s) => ({ ...s, [productId]: defaultPriceRef.current(first) }));
    } catch {
      setPricingFailed((s) => ({ ...s, [productId]: true }));
    }
  };

  /** The search holds more products than the page shows. */
  const [limited, setLimited] = useState(false);

  const search = async () => {
    const q = query.trim();
    if (!q || searching) return;
    setSearching(true);
    setError(null);
    setNoResultsFor(null);
    setFound(null);
    try {
      // One more than is shown: only that tells "exactly the limit" from "cut off".
      const res = await pax8Search(q, undefined, SEARCH_LIMIT + 1);
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? t('quotes.pax8ProductLookup.searchFailed'));
        setProducts([]);
        return;
      }
      const body = (await res.json().catch(() => null)) as { data?: Pax8Product[] } | null;
      if (!Array.isArray(body?.data)) throw new Error('malformed pax8 search response');
      const results = body.data.slice(0, SEARCH_LIMIT);
      setLimited(body.data.length > SEARCH_LIMIT);
      setProducts(results);
      setFound(results.length);
      setNoResultsFor(results.length === 0 ? q : null);
      await Promise.all(results.map((p) => loadPricing(p.pax8ProductId)));
    } catch {
      setError(t('quotes.pax8ProductLookup.searchFailed'));
      setProducts([]);
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <input
          type="text"
          value={query}
          placeholder={t('quotes.pax8ProductLookup.placeholder')}
          aria-label={t('quotes.pax8ProductLookup.placeholder')}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void search(); } }}
          data-testid={`pax8-product-search-${blockId}`}
          className="h-9 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
        <button
          type="button"
          onClick={() => void search()}
          aria-disabled={searching}
          disabled={!query.trim()}
          data-testid={`pax8-product-search-btn-${blockId}`}
          className="inline-flex h-9 items-center rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 aria-disabled:opacity-50"
        >
          {searching ? t('quotes.pax8ProductLookup.searching') : t('common:actions.search')}
        </button>
      </div>

      <SearchOutcome
        error={error ? { testId: `pax8-product-error-${blockId}`, text: error } : null}
        note={noResultsFor !== null && noResultsFor === query.trim()
          ? { testId: `pax8-product-no-results-${blockId}`, text: t('quotes.pax8ProductLookup.noResults') }
          : limited && found
            ? { testId: `pax8-product-limit-${blockId}`, text: t('quotes.distributorLookup.limitReached', { shown: found }) }
            : null}
        found={found ? t('quotes.distributorLookup.found', { count: found }) : null}
      />

      {products.map((p) => {
        const options = pricing[p.pax8ProductId] ?? [];
        const idx = termIndex[p.pax8ProductId] ?? 0;
        const term = options[idx];
        const cost = term?.partnerBuyRate != null ? Number(term.partnerBuyRate) : null;
        const priceVal = prices[p.pax8ProductId] ?? '';
        const parsed = toMoney(priceVal);
        const priceProblem = priceVal.trim()
          ? moneyError(priceVal, t('quotes.editor.errors.unitPriceZeroOrMore'), t('quotes.editor.errors.atMostTwoDecimals'))
          : null;
        const priceErrorId = `pax8-product-price-error-${p.pax8ProductId}`;
        const sameCurrency = term ? feedMatchesCurrency(term.currencyCode, currencyCode) : true;
        const margin = sameCurrency ? computeMarginBreakdown(cost, parsed) : null;
        const feedCurrency = feedCurrencyCode(term?.currencyCode);
        return (
          <div key={p.pax8ProductId} data-testid={`pax8-product-result-${p.pax8ProductId}`} className="rounded-md border bg-background/40 p-3 text-sm">
            <div className="font-medium">{p.name}</div>
            <div className="text-xs text-muted-foreground">
              {p.vendorName ?? 'Pax8'}{p.vendorSku ? ` · ${p.vendorSku}` : ''}
            </div>
            {pricingFailed[p.pax8ProductId] && (
              <div className="mt-2">
                <ReadFailed
                  testId={`pax8-product-pricing-error-${p.pax8ProductId}`}
                  message={t('quotes.pax8ProductLookup.pricingUnread')}
                  onRetry={() => loadPricing(p.pax8ProductId)}
                />
              </div>
            )}
            {pricing[p.pax8ProductId]?.length === 0 && (
              <p className="mt-2 text-xs text-muted-foreground" data-testid={`pax8-product-no-prices-${p.pax8ProductId}`}>{t('quotes.pax8ProductLookup.noPrices')}</p>
            )}
            {options.length > 0 && (
              <div className="mt-2 flex items-center gap-2">
                <span aria-hidden="true" className="text-xs text-muted-foreground">{t('quotes.pax8ProductLookup.term')}</span>
                <select
                  value={idx}
                  aria-label={t('quotes.pax8ProductLookup.termNamed', { item: p.name })}
                  data-testid={`pax8-product-term-${p.pax8ProductId}`}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setTermIndex((s) => ({ ...s, [p.pax8ProductId]: next }));
                    const opt = options[next];
                    if (opt) setPrices((s) => ({ ...s, [p.pax8ProductId]: defaultSellPrice(opt) }));
                  }}
                  className="h-9 rounded-md border bg-background px-2 text-sm"
                >
                  {options.map((o, i) => (
                    <option key={i} value={i}>
                      {[o.commitmentTerm, o.billingTerm].filter(Boolean).join(' / ') || t('quotes.pax8ProductLookup.option', { number: i + 1 })}
                      {o.partnerBuyRate ? ` — ${t('quotes.pax8ProductLookup.cost', { currency: feedCurrencyCode(o.currencyCode) ?? '?', amount: o.partnerBuyRate })}` : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="mt-2 flex items-center gap-2">
              <span aria-hidden="true" className="text-xs text-muted-foreground">{t('quotes.pax8ProductLookup.sellPrice')}</span>
              <input
                type="number" min="0" step="0.01"
                value={priceVal}
                onChange={(e) => setPrices((s) => ({ ...s, [p.pax8ProductId]: e.target.value }))}
                data-testid={`pax8-product-price-${p.pax8ProductId}`}
                aria-label={t('quotes.distributorLookup.sellPriceNamed', { item: p.name })}
                aria-invalid={priceProblem ? true : undefined}
                aria-describedby={priceProblem ? priceErrorId : undefined}
                className="h-9 w-28 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
              <button
                type="button"
                onClick={() => { if (!busy && parsed != null && term) onImportAdd(p, term, parsed); }}
                aria-disabled={busy}
                disabled={parsed == null || !term}
                aria-label={t('quotes.distributorLookup.importAndAddNamed', { item: p.name })}
                data-testid={`pax8-product-add-${p.pax8ProductId}`}
                className="inline-flex h-9 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 aria-disabled:opacity-50"
              >
                {t('quotes.pax8ProductLookup.importAndAdd')}
              </button>
            </div>
            <FieldRefusal id={priceErrorId} text={priceProblem} className="mt-1.5" />
            {term && !sameCurrency && (
              <p className="mt-1.5 text-xs text-muted-foreground" data-testid={`pax8-product-currency-note-${p.pax8ProductId}`}>
                {feedCurrency
                  ? t('quotes.pax8ProductLookup.feedPriceIn', { feedCurrency, currency: currencyCode })
                  : t('quotes.pax8ProductLookup.feedPriceCurrencyUnknown', { currency: currencyCode })}
              </p>
            )}
            {margin && (
              <p className={`mt-1.5 text-xs tabular-nums ${margin.profit < 0 ? 'text-destructive' : 'text-muted-foreground'}`} data-testid={`pax8-product-margin-${p.pax8ProductId}`}>
                {formatMarginSummary(margin, currencyCode)}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
