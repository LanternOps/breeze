import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { formatMoney } from '../billing/shared/format';
import { navigateTo } from '@/lib/navigation';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import ReadFailed from '../shared/ReadFailed';
import {
  CATALOG_TYPE_CHIP,
  listCatalog,
  priceFor,
  type CatalogItem,
} from '../../lib/api/catalog';
import { useTranslation } from 'react-i18next';

export interface CatalogItemPickerHandle {
  /** Focus for the search without its list: the person did not ask for it yet. */
  focus(): void;
}

interface Props {
  ref?: Ref<CatalogItemPickerHandle>;
  /** Active catalog items to offer before anything is typed. A typed query is
   *  searched on the server, over the whole catalog, not in these. */
  items: CatalogItem[];
  /** Called when the user picks an item (cleared after). */
  onSelect: (item: CatalogItem) => void;
  /** Document currency (ISO 4217). The price cell shows the item's price-book row
   *  in THIS currency, or a muted "no price" note when the book has no row —
   *  never another currency's number and never a legacy item-level
   *  mirror. Items without a price stay selectable: the server answers the add
   *  with `NO_PRICE_FOR_CURRENCY` and the editor toasts the gap. */
  currencyCode: string;
  /** Include bundles in results (badged). Default true. */
  includeBundles?: boolean;
  placeholder?: string;
  /** While the host saves the pick: the field keeps the focus and takes nothing. */
  disabled?: boolean;
  testId?: string;
}

/** Items offered before anything is typed. */
const MAX_SUGGESTIONS = 8;
/** Matches read per search; the list scrolls, and says when there are more. */
const SEARCH_LIMIT = 50;
/** The route refuses a longer search. */
const SEARCH_MAX_LENGTH = 200;
const SEARCH_DEBOUNCE_MS = 250;
const POPUP_GAP_PX = 4;

interface Search {
  /** The query and bundle choice this state answers; anything else is outdated. */
  key: string;
  status: 'ready' | 'error';
  items: CatalogItem[];
  more: boolean;
}

const NOTE_TEST_ID = { idle: 'noresults', ready: 'noresults', searching: 'searching', error: 'error' } as const;

/**
 * Shared catalog typeahead: search the active catalog by name or SKU, see the
 * type chip + the price-book price in the document currency (+ Bundle badge),
 * pick to add. Reused by the invoice, quote, ticket-parts and contract line
 * builders.
 *
 * The dropdown renders through a portal into `document.body` with `position:
 * fixed`, anchored to the input's rect (same approach as `ActionMenu`). The
 * quote editor's block collapse shell is `overflow-hidden` for its grid-rows
 * animation, and an `absolute` dropdown inside it was clipped to a sliver below
 * the input. It flips above the input when it would overflow the viewport
 * bottom and there is more room above, and follows the input on scroll/resize.
 *
 * ARIA shape as in `OrgCombobox`: the focus stays in the field, and
 * `aria-activedescendant` names the marked product, so Enter takes only what
 * was read out.
 */
export default function CatalogItemPicker({
  ref, items, onSelect, currencyCode, includeBundles = true, placeholder, disabled, testId = 'catalog-picker',
}: Props) {
  const { t } = useTranslation('common');
  const resolvedPlaceholder = placeholder ?? t('longTail.catalog.CatalogItemPicker.placeholder');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLElement | null>(null);
  // Focused by the host: the list waits for a click, a key or a letter.
  const quiet = useRef(false);
  useImperativeHandle(ref, () => ({
    focus: () => { quiet.current = true; inputRef.current?.focus(); },
  }), []);
  const listId = useId();
  const optionId = (id: string) => `${listId}-opt-${id}`;
  const [popupStyle, setPopupStyle] = useState<CSSProperties>({ position: 'fixed', top: 0, left: 0 });

  const term = query.trim();
  const searchKey = `${includeBundles}:${term}`;
  const [search, setSearch] = useState<Search | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!term) { setSearch(null); return; }
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const res = await listCatalog({
          search: term, order: 'relevance', isActive: true, limit: SEARCH_LIMIT, ...(includeBundles ? {} : { isBundle: false }),
        });
        if (!current) return;
        if (res.status === 401) { void navigateTo('/login', { replace: true }); return; }
        const body = res.ok ? ((await res.json()) as { data?: CatalogItem[]; hasMore?: boolean } | null) : null;
        if (!Array.isArray(body?.data)) throw new Error('catalog search failed');
        if (current) setSearch({ key: searchKey, status: 'ready', items: body.data, more: body.hasMore === true });
      } catch {
        if (current) setSearch({ key: searchKey, status: 'error', items: [], more: false });
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [term, includeBundles, searchKey, attempt]);

  // Only an answer to exactly this query counts; until then the search is running.
  const answered = search?.key === searchKey ? search : null;
  const searchState = !term ? 'idle' : answered?.status ?? 'searching';
  const retrySearch = () => { setSearch(null); setAttempt((n) => n + 1); };

  const results = useMemo(() => {
    const usable = (list: CatalogItem[]) => list.filter((i) => i.isActive && (includeBundles || !i.isBundle));
    // The server ranks: an exact match must not be lost among the first page of a common word.
    return term ? usable(answered?.items ?? []) : usable(items).slice(0, MAX_SUGGESTIONS);
  }, [items, term, answered, includeBundles]);

  useEffect(() => { setActive(0); }, [query, open]);
  // The list can get shorter under the mark; keep it on a product.
  useEffect(() => { setActive((a) => Math.min(a, Math.max(results.length - 1, 0))); }, [results.length]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      // The popup is portalled out of `wrapRef`, so it has to be checked too —
      // otherwise a mousedown on an option closes the list before its click lands.
      if (wrapRef.current?.contains(target) || popupRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const showList = open && !disabled && results.length > 0;
  // "No match" is said only once the server has answered.
  const showNote = open && !disabled && term !== '' && results.length === 0;
  const popupVisible = showList || showNote;
  const moreNote = term && answered?.more ? t('longTail.catalog.CatalogItemPicker.more', { count: results.length }) : null;
  const note = searchState === 'searching' ? t('longTail.catalog.CatalogItemPicker.searching') : t('longTail.catalog.CatalogItemPicker.noResults');

  useLayoutEffect(() => {
    if (!popupVisible) return;
    const place = () => {
      const input = inputRef.current;
      if (!input) return;
      const rect = input.getBoundingClientRect();
      const popupHeight = popupRef.current?.offsetHeight ?? 0;
      const below = rect.bottom + POPUP_GAP_PX;
      // Flip above the input when the popup would run off the viewport bottom
      // and there is more room above than below.
      const flip = below + popupHeight > window.innerHeight && rect.top > window.innerHeight - rect.bottom;
      setPopupStyle({
        position: 'fixed',
        top: flip ? Math.max(POPUP_GAP_PX, rect.top - POPUP_GAP_PX - popupHeight) : below,
        left: rect.left,
        width: rect.width,
      });
    };
    place();
    // Capture phase: a scroll inside ANY ancestor moves the input, and scroll
    // events do not bubble.
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [popupVisible, results.length, searchState]);

  // Arrow keys walk past the visible part of a long list.
  const activeRef = useRef<HTMLLIElement>(null);
  useEffect(() => { if (showList && activeRef.current) scrollWithinNearest(activeRef.current); }, [active, showList]);

  const choose = (item: CatalogItem) => {
    onSelect(item);
    setQuery('');
    setOpen(false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (e.key === 'Escape') {
      // Closes only the list, not a dialog around it.
      if (popupVisible) { e.preventDefault(); e.stopPropagation(); }
      setOpen(false);
      return;
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive((a) => Math.max(0, Math.min(a + 1, results.length - 1))); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); return; }
    // The Enter that brought the focus here, still held down, picks nothing.
    if (e.key === 'Enter' && e.repeat) { e.preventDefault(); return; }
    if (e.key === 'Enter' && open && searchState === 'error') { e.preventDefault(); retrySearch(); return; }
    if (e.key === 'Enter' && open && results[active]) { e.preventDefault(); choose(results[active]); }
  };

  const onBlur = (e: FocusEvent<HTMLInputElement>) => {
    if (popupRef.current?.contains(e.relatedTarget)) return;
    // The window lost the focus, not the field.
    if (document.activeElement === e.currentTarget) return;
    quiet.current = false;
    setOpen(false);
  };

  return (
    <div ref={wrapRef} className="relative" data-testid={testId}>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-expanded={showList}
        aria-controls={showList ? listId : undefined}
        aria-activedescendant={showList && results[active] ? optionId(results[active].id) : undefined}
        aria-autocomplete="list"
        value={query}
        // Not `disabled`, which would drop the focus.
        readOnly={disabled}
        aria-disabled={disabled || undefined}
        maxLength={SEARCH_MAX_LENGTH}
        placeholder={resolvedPlaceholder}
        aria-label={resolvedPlaceholder}
        onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
        onFocus={() => { if (!quiet.current) setOpen(true); }}
        // The field keeps the focus after a pick, so no focus event opens it again.
        onClick={() => { if (disabled) return; quiet.current = false; setOpen(true); }}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
        className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring aria-disabled:opacity-50"
        data-testid={`${testId}-input`}
      />
      <span role="status" className="sr-only">
        {showNote && searchState !== 'error' ? note : showList ? moreNote : null}
      </span>
      {showList && createPortal(
        <ul
          ref={(el) => { popupRef.current = el; }}
          id={listId}
          role="listbox"
          aria-label={resolvedPlaceholder}
          style={popupStyle}
          // Keep focus in the input so typing continues and a host dialog's
          // focus handling never sees focus leave for the portalled list.
          onMouseDown={(e) => e.preventDefault()}
          className="z-50 max-h-64 overflow-auto rounded-md border bg-card py-1 shadow-lg"
          data-testid={`${testId}-list`}
        >
          {results.map((item, idx) => {
            const price = priceFor(item, currencyCode);
            return (
            <li key={item.id} ref={idx === active ? activeRef : undefined} id={optionId(item.id)} role="option" aria-selected={idx === active}>
              <button
                type="button"
                tabIndex={-1}
                onMouseEnter={() => setActive(idx)}
                onClick={() => choose(item)}
                className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm ${idx === active ? 'bg-muted' : ''}`}
                data-testid={`${testId}-option-${item.id}`}
              >
                <span className="flex-1 truncate font-medium">{item.name}</span>
                {item.isBundle && (
                  <span className="rounded border border-border bg-muted px-1 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                    {t('longTail.catalog.CatalogItemPicker.bundle')}
                  </span>
                )}
                <span className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${CATALOG_TYPE_CHIP[item.itemType]}`}>
                  {t(/* i18n-dynamic */ `longTail.catalog.CatalogItemPicker.itemTypes.${item.itemType}`)}
                </span>
                {item.sku && <span className="font-mono chart-legend-xs text-muted-foreground">{item.sku}</span>}
                {price != null ? (
                  <span className="tabular-nums text-muted-foreground" data-testid={`${testId}-price-${item.id}`}>
                    {formatMoney(price, currencyCode)}
                  </span>
                ) : currencyCode ? (
                  <span className="text-[11px] italic text-muted-foreground" data-testid={`${testId}-noprice-${item.id}`}>
                    {t('longTail.catalog.CatalogItemPicker.noPriceInCurrency', { currency: currencyCode })}
                  </span>
                ) : null}
              </button>
            </li>
            );
          })}
          {moreNote && (
            <li role="presentation" className="border-t px-3 py-1.5 text-xs text-muted-foreground" data-testid={`${testId}-more`}>
              {moreNote}
            </li>
          )}
        </ul>,
        document.body,
      )}
      {showNote && createPortal(
        <div
          ref={(el) => { popupRef.current = el; }}
          style={popupStyle}
          onMouseDown={(e) => e.preventDefault()}
          className="z-50 rounded-md border bg-card px-3 py-2 text-xs text-muted-foreground shadow-lg"
          data-testid={`${testId}-${NOTE_TEST_ID[searchState]}`}
        >
          {searchState === 'error' ? (
            <ReadFailed message={t('longTail.catalog.CatalogItemPicker.searchFailed')} onRetry={retrySearch} />
          ) : note}
        </div>,
        document.body,
      )}
    </div>
  );
}
