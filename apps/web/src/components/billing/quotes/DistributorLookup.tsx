// apps/web/src/components/billing/quotes/DistributorLookup.tsx
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';
import {
  ecExpressLookup,
  sellPriceDefault,
  tdSynnexSftpProducts,
  type EcProduct,
  type SftpProduct,
} from '../../../lib/api/distributors';
import { computeMarginBreakdown, formatMarginSummary, feedCurrencyCode, feedMatchesCurrency } from '../../settings/marginMath';
import { FieldRefusal, moneyError } from './QuoteLineRows';
import { formatNumber } from '@/lib/i18n/format';
import {
  freshnessOf,
  lifecycleOf,
  nightlyToEcProduct,
  warehouseSummary,
  type Freshness,
} from './nightlyProduct';
import { useStableT } from '@/lib/i18n/useStableT';

/**
 * `ec_express` is the live, exact-match lookup (one SKU or mfg part number at a
 * time — it has no keyword search). `nightly` searches the locally indexed TD
 * SYNNEX price & availability file, which is the only source that can answer
 * "show me every Lenovo dock". It is a nightly snapshot, so every row carries a
 * freshness marker and lifecycle/stock badges.
 */
type LookupSource = 'ec_express' | 'nightly';

const NIGHTLY_MIN_CHARS = 3;
const NIGHTLY_DEBOUNCE_MS = 300;
const NIGHTLY_LIMIT = 25;

function toMoney(value: string): number | null {
  if (!value.trim()) return null;
  return moneyError(value, 'invalid', 'invalid') ? null : Number(value);
}

/** One rendered row: the EC-shaped product every consumer imports, plus the
 *  nightly row it came from (null for the live EC Express lookup). */
interface Result {
  product: EcProduct;
  nightly: SftpProduct | null;
}

interface DistributorLookupProps {
  blockId: string;
  busy: boolean;
  /** The QUOTE's currency — the sell price typed here is stamped with it by
   *  the caller, so MSRP/cost are only prefilled/compared when the feed row is
   *  priced in the same currency (no conversion, ever). */
  currencyCode: string;
  /** Partner default markup over cost (%). Null: none set, so the list price is the start price. */
  defaultMarkupPct: number | null;
  onImportAdd: (product: EcProduct, sellPrice: number) => void;
}

/** What a supplier search came to. Both regions stay in the page, so that the text
 *  that comes into them is read out; empty they take no room in the `space-y-3` list. */
export function SearchOutcome({ error, note, found }: {
  error: { testId: string; text: string } | null;
  /** Shown: nothing matches, or there are more products than the list holds. */
  note: { testId: string; text: string } | null;
  /** Only read out: the list itself shows it. */
  found: string | null;
}) {
  return (
    <div className={`relative ${error || note ? '' : 'last:-mt-3'}`}>
      <div role="alert">
        {error && <p className="text-xs text-destructive" data-testid={error.testId}>{error.text}</p>}
      </div>
      <div role="status">
        {note
          ? <p className="text-xs text-muted-foreground" data-testid={note.testId}>{note.text}</p>
          : found && <span className="sr-only">{found}</span>}
      </div>
    </div>
  );
}

export default function DistributorLookup({ blockId, busy, currencyCode, defaultMarkupPct, onImportAdd }: DistributorLookupProps) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [source, setSource] = useState<LookupSource>('ec_express');
  const [query, setQuery] = useState('');
  const [inStockOnly, setInStockOnly] = useState(false);
  const [results, setResults] = useState<Result[]>([]);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  /** The search holds more products than the page shows. */
  const [limited, setLimited] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Monotonic request id — a slow earlier response must never overwrite the
  // results of a later keystroke (the nightly search fires on every debounce).
  const requestId = useRef(0);

  // Quote-currency gate: a row priced in another (or an unknown) currency never
  // seeds the sell field — the operator must type a price in the quote
  // currency. Never a 'USD' fallback.
  const prefillFor = useCallback((rows: Result[]): Record<string, string> =>
    Object.fromEntries(rows.map((r) => [
      r.product.synnexSku,
      feedMatchesCurrency(r.product.currency, currencyCode) ? sellPriceDefault(r.product, defaultMarkupPct, currencyCode) : '',
    ])), [currencyCode, defaultMarkupPct]);

  // Read when an answer arrives, not when the search started: a markup that is
  // read meanwhile counts, and it does not start the search again.
  const prefillRef = useRef(prefillFor);
  prefillRef.current = prefillFor;

  const applyResults = useCallback((next: Result[], more = false) => {
    setResults(next);
    setLimited(more);
    setPrices(prefillRef.current(next));
  }, []);

  // The gate has to survive a currency change made AFTER the search (#3775
  // review #4). sameCurrency and the note recompute every render, but `prices`
  // was seeded once in applyResults — so switching the quote currency with
  // results on screen left the foreign-currency number sitting in the field,
  // and Import & add then stamped it with the NEW currency. Re-derive on an
  // actual change only, so a hand-typed price survives ordinary re-renders.
  const prevCurrency = useRef(currencyCode);
  useEffect(() => {
    if (prevCurrency.current === currencyCode) return;
    prevCurrency.current = currencyCode;
    setPrices(prefillFor(results));
  }, [currencyCode, results, prefillFor]);

  // The markup can arrive after a search: move the prices that still hold the
  // old start price, and leave a typed one alone.
  const prevPrefill = useRef(prefillFor);
  useEffect(() => {
    const before = prevPrefill.current(results);
    prevPrefill.current = prefillFor;
    const after = prefillFor(results);
    setPrices((cur) => Object.fromEntries(Object.entries(cur).map(([sku, price]) => [
      sku, price === before[sku] ? after[sku] ?? price : price,
    ])));
    // Only a new prefill rule re-prices; new results are priced by applyResults.
  }, [prefillFor]);

  const runSearch = useCallback(async (term: string, mode: LookupSource, stockOnly: boolean) => {
    const q = term.trim();
    if (!q) return;
    if (mode === 'nightly' && q.length < NIGHTLY_MIN_CHARS) return;
    const id = ++requestId.current;
    setSearching(true);
    setError(null);
    try {
      const res = mode === 'nightly'
        ? // One more than is shown: only that tells "exactly the limit" from "cut off".
          await tdSynnexSftpProducts({ q, inStockOnly: stockOnly, limit: NIGHTLY_LIMIT + 1 })
        : await ecExpressLookup(q);
      if (id !== requestId.current) return;
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        if (id !== requestId.current) return;
        setError(body?.error ?? stableT('quotes.distributorLookup.lookupFailed'));
        applyResults([]);
        return;
      }
      const body = (await res.json().catch(() => null)) as { data?: unknown[] } | null;
      if (id !== requestId.current) return;
      // A null body means the response wasn't valid JSON — a failure, not an
      // empty catalog. Never render "no matches" for a broken response.
      if (body === null) {
        setError(stableT('quotes.distributorLookup.lookupFailed'));
        applyResults([]);
        return;
      }
      const rows = body.data ?? [];
      if (mode === 'nightly') {
        applyResults(
          (rows as SftpProduct[]).slice(0, NIGHTLY_LIMIT).map((row) => ({ product: nightlyToEcProduct(row), nightly: row })),
          rows.length > NIGHTLY_LIMIT,
        );
      } else {
        applyResults((rows as EcProduct[]).map((product) => ({ product, nightly: null })));
      }
    } catch {
      if (id !== requestId.current) return;
      setError(stableT('quotes.distributorLookup.lookupFailed'));
      applyResults([]);
    } finally {
      if (id === requestId.current) {
        setSearching(false);
        setSearched(true);
      }
    }
  }, [applyResults, stableT]);

  // Nightly only: debounced keyword search. EC Express stays a deliberate,
  // explicit lookup (Enter / button) — it hits TD SYNNEX live, per keystroke
  // requests would hammer their API.
  useEffect(() => {
    if (source !== 'nightly') return;
    const q = query.trim();
    if (q.length < NIGHTLY_MIN_CHARS) {
      requestId.current += 1; // cancel any in-flight response
      setResults([]);
      setSearched(false);
      setError(null);
      setSearching(false);
      return;
    }
    const timer = setTimeout(() => { void runSearch(q, 'nightly', inStockOnly); }, NIGHTLY_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, source, inStockOnly, runSearch]);

  const changeSource = (next: LookupSource) => {
    if (next === source) return;
    requestId.current += 1;
    setSource(next);
    setResults([]);
    setPrices({});
    setError(null);
    setSearched(false);
    setSearching(false);
  };

  const nightly = source === 'nightly';
  // Nothing while a search runs: the same answer a second time has to be read out again.
  const answered = searched && !searching && !error;
  const tooShort = nightly && query.trim().length > 0 && query.trim().length < NIGHTLY_MIN_CHARS;

  const searchLabel = nightly
    ? t('quotes.distributorLookup.nightlyPlaceholder')
    : t('quotes.distributorLookup.placeholder');

  const freshnessLabel = (freshness: Freshness): string => {
    switch (freshness.unit) {
      case 'unknown': return t('quotes.distributorLookup.syncedUnknown');
      case 'now': return t('quotes.distributorLookup.syncedJustNow');
      case 'minutes': return t('quotes.distributorLookup.syncedMinutesAgo', { count: freshness.count });
      case 'hours': return t('quotes.distributorLookup.syncedHoursAgo', { count: freshness.count });
      case 'days': return t('quotes.distributorLookup.syncedDaysAgo', { count: freshness.count });
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs text-muted-foreground" htmlFor={`quote-distributor-source-${blockId}`}>
          {t('quotes.distributorLookup.source')}
        </label>
        <select
          id={`quote-distributor-source-${blockId}`}
          value={source}
          onChange={(e) => changeSource(e.target.value as LookupSource)}
          data-testid={`quote-distributor-source-${blockId}`}
          className="h-9 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        >
          <option value="ec_express">{t('quotes.distributorLookup.sourceEcExpress')}</option>
          <option value="nightly">{t('quotes.distributorLookup.sourceNightly')}</option>
        </select>
        {nightly && (
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={inStockOnly}
              onChange={(e) => setInStockOnly(e.target.checked)}
              data-testid={`quote-distributor-instock-${blockId}`}
            />
            {t('quotes.distributorLookup.inStockOnly')}
          </label>
        )}
      </div>

      <div className="flex gap-2">
        <input
          type="text"
          value={query}
          placeholder={searchLabel}
          aria-label={searchLabel}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void runSearch(query, source, inStockOnly); } }}
          data-testid={`quote-distributor-search-${blockId}`}
          className="h-9 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
        <button
          type="button"
          onClick={() => { if (!searching) void runSearch(query, source, inStockOnly); }}
          aria-disabled={searching}
          disabled={!query.trim() || tooShort}
          data-testid={`quote-distributor-search-btn-${blockId}`}
          className="inline-flex h-9 items-center rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 aria-disabled:opacity-50"
        >
          {searching ? t('quotes.distributorLookup.searching') : t('common:actions.search')}
        </button>
      </div>

      {nightly && (
        <p className="text-xs text-muted-foreground" data-testid={`quote-distributor-hint-${blockId}`}>
          {t('quotes.distributorLookup.nightlyHint', { count: NIGHTLY_MIN_CHARS })}
        </p>
      )}

      <SearchOutcome
        error={error ? { testId: `quote-distributor-error-${blockId}`, text: error } : null}
        note={!answered ? null
          : results.length === 0 ? { testId: `quote-distributor-empty-${blockId}`, text: t('quotes.distributorLookup.noResults') }
            : limited ? { testId: `quote-distributor-limit-${blockId}`, text: t('quotes.distributorLookup.limitReached', { shown: results.length }) }
              : null}
        found={answered ? t('quotes.distributorLookup.found', { count: results.length }) : null}
      />

      {results.map(({ product: p, nightly: row }) => {
        const priceVal = prices[p.synnexSku] ?? '';
        const parsed = toMoney(priceVal);
        const priceProblem = priceVal.trim()
          ? moneyError(priceVal, t('quotes.editor.errors.unitPriceZeroOrMore'), t('quotes.editor.errors.atMostTwoDecimals'))
          : null;
        const priceErrorId = `quote-distributor-price-error-${p.synnexSku}`;
        const sameCurrency = feedMatchesCurrency(p.currency, currencyCode);
        const margin = sameCurrency ? computeMarginBreakdown(p.cost ?? null, parsed) : null;
        const feedCurrency = feedCurrencyCode(p.currency);
        const lifecycle = row ? lifecycleOf(row) : null;
        const outOfStock = row ? (p.totalQty ?? 0) === 0 : false;
        const warehouses = row ? warehouseSummary(row.warehouses) : '';
        const manufacturer = p.manufacturer?.trim() ?? '';
        const freshness = row ? freshnessOf(row.syncedAt) : null;
        return (
          <div key={p.synnexSku} data-testid={`quote-distributor-result-${p.synnexSku}`} className="rounded-md border bg-background/40 p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{p.name}</span>
              {lifecycle && (
                <span
                  data-testid={`quote-distributor-eol-${p.synnexSku}`}
                  className="rounded-full border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive"
                >
                  {lifecycle === 'eol'
                    ? t('quotes.distributorLookup.endOfLife')
                    : t('quotes.distributorLookup.toBeDiscontinued')}
                </span>
              )}
              {outOfStock && (
                <span
                  data-testid={`quote-distributor-oos-${p.synnexSku}`}
                  className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-400"
                >
                  {t('quotes.distributorLookup.outOfStock')}
                </span>
              )}
            </div>
            <div className="text-xs text-muted-foreground">
              {t('quotes.distributorLookup.sku', { sku: p.synnexSku })}
              {p.mfgPartNo ? ` · ${t('quotes.distributorLookup.mfgPart', { part: p.mfgPartNo })}` : ''}
              {manufacturer ? ` · ${manufacturer}` : ''}
              {!row && p.status ? ` · ${p.status}` : ''}
              {p.cost != null ? ` · ${t('quotes.distributorLookup.cost', { currency: feedCurrency ?? '?', amount: formatNumber(p.cost, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) })}` : ''}
              {p.msrp != null ? ` · ${t('quotes.distributorLookup.msrp', { amount: formatNumber(p.msrp, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) })}` : ''}
              {p.totalQty != null ? ` · ${t('quotes.distributorLookup.available', { count: p.totalQty })}` : ''}
            </div>
            {warehouses && (
              <div className="text-xs text-muted-foreground" data-testid={`quote-distributor-warehouses-${p.synnexSku}`}>
                {t('quotes.distributorLookup.warehouses', { list: warehouses })}
              </div>
            )}
            {freshness && (
              <div
                className={`text-xs ${freshness.unit !== 'unknown' && freshness.unit !== 'now' && freshness.stale ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}`}
                data-testid={`quote-distributor-freshness-${p.synnexSku}`}
              >
                {freshnessLabel(freshness)}
              </div>
            )}
            <div className="mt-2 flex items-center gap-2">
              <span aria-hidden="true" className="text-xs text-muted-foreground">{t('quotes.distributorLookup.sellPrice')}</span>
              <input
                type="number" min="0" step="0.01"
                value={priceVal}
                onChange={(e) => setPrices((s) => ({ ...s, [p.synnexSku]: e.target.value }))}
                data-testid={`quote-distributor-price-${p.synnexSku}`}
                aria-label={t('quotes.distributorLookup.sellPriceNamed', { item: p.name })}
                aria-invalid={priceProblem ? true : undefined}
                aria-describedby={priceProblem ? priceErrorId : undefined}
                className="h-9 w-28 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
              <button
                type="button"
                onClick={() => { if (!busy && parsed != null) onImportAdd(p, parsed); }}
                aria-disabled={busy}
                disabled={parsed == null}
                aria-label={t('quotes.distributorLookup.importAndAddNamed', { item: p.name })}
                data-testid={`quote-distributor-add-${p.synnexSku}`}
                className="inline-flex h-9 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 aria-disabled:opacity-50"
              >
                {t('quotes.distributorLookup.importAndAdd')}
              </button>
            </div>
            <FieldRefusal id={priceErrorId} text={priceProblem} className="mt-1.5" />
            {!sameCurrency && (
              <p className="mt-1.5 text-xs text-muted-foreground" data-testid={`quote-distributor-currency-note-${p.synnexSku}`}>
                {feedCurrency
                  ? t('quotes.distributorLookup.feedPriceIn', { feedCurrency, currency: currencyCode })
                  : t('quotes.distributorLookup.feedPriceCurrencyUnknown', { currency: currencyCode })}
              </p>
            )}
            {margin && (
              <p
                className={`mt-1.5 text-xs tabular-nums ${margin.profit < 0 ? 'text-destructive' : 'text-muted-foreground'}`}
                data-testid={`quote-distributor-margin-${p.synnexSku}`}
              >
                {formatMarginSummary(margin, currencyCode)}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
