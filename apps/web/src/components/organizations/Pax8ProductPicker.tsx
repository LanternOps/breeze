import '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listPax8Products, readListPage, type Pax8ProductOption } from '../../lib/api/pax8Orders';
import { OrgCombobox } from '../billing/shared/OrgCombobox';

const LIMIT = 50;
const DEBOUNCE_MS = 300;

interface Found {
  products: Pax8ProductOption[];
  total: number;
  /** The last page that was read; 0 before the first. */
  page: number;
  state: 'ready' | 'reading' | 'failed';
}

const NOTHING_READ: Found = { products: [], total: 0, page: 0, state: 'reading' };

const label = (product: Pax8ProductOption) =>
  `${product.catalogName}${product.catalogSku ? ` · ${product.catalogSku}` : ''}`;

/** A product for a Pax8 order, found on the server by name or SKU: the list can be longer than one page. */
export default function Pax8ProductPicker({ value, onChange }: {
  value: Pax8ProductOption | null;
  onChange: (product: Pax8ProductOption | null) => void;
}) {
  const { t } = useTranslation('settings');
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<Found>(NOTHING_READ);
  // Counts the searches: an answer to an earlier one is dropped.
  const current = useRef(0);
  const search = query.trim();

  const readPage = useCallback(async (page: number) => {
    const mine = current.current;
    setFound((prev) => ({ ...prev, state: 'reading' }));
    try {
      const read = await readListPage<Pax8ProductOption>(
        await listPax8Products({ ...(search ? { search } : {}), page, limit: LIMIT }),
        'Pax8 products: the answer holds no list',
      );
      if (mine !== current.current) return;
      setFound((prev) => ({
        // The list can move between two pages, so a row can come twice.
        products: [...prev.products, ...read.rows.filter((row) => !prev.products.some((known) => known.pax8ProductId === row.pax8ProductId))],
        total: read.total,
        // A page without a row is the end, whatever the count says.
        page: read.rows.length === 0 ? Math.ceil(read.total / LIMIT) : page,
        state: 'ready',
      }));
    } catch {
      // Said in the list, with Retry.
      if (mine === current.current) setFound((prev) => ({ ...prev, state: 'failed' }));
    }
  }, [search]);

  useEffect(() => {
    // What an older text found is dropped at once, so Enter can never pick it.
    current.current += 1;
    setFound(NOTHING_READ);
    const timer = setTimeout(() => void readPage(1), search ? DEBOUNCE_MS : 0);
    return () => { current.current += 1; clearTimeout(timer); };
  }, [readPage, search]);

  const { products, total, page, state } = found;
  const hasMore = page * LIMIT < total;
  const blank = { id: '', name: t('pax8.order.chooseProduct') };
  const chosen = value ? [{ id: value.pax8ProductId, name: label(value) }] : [];
  const matches = products.map((product) => ({ id: product.pax8ProductId, name: label(product) }));
  const without = (id: string | undefined) => (option: { id: string }) => option.id !== id;
  // While searching the matches lead; else, and without a match, the present
  // choice does: Enter takes the best match or changes nothing.
  const options = search
    ? [...matches, ...chosen.filter((option) => matches.every(without(option.id))), blank]
    : [...chosen, blank, ...matches.filter(without(value?.pax8ProductId))];

  let note: string | undefined;
  if (state === 'reading') note = t('common:longTail.catalog.CatalogItemPicker.searching');
  else if (state === 'failed') note = page === 0 ? t('common:longTail.catalog.CatalogItemPicker.searchFailed') : t('pax8.products.moreFailed');
  else if (products.length === 0) note = t('common:longTail.catalog.CatalogItemPicker.noResults');
  else if (hasMore) note = t('common:longTail.catalog.CatalogItemPicker.more', { count: products.length });

  return (
    <OrgCombobox
      options={options}
      value={value?.pax8ProductId ?? ''}
      onSelect={(id) => {
        // The same choice again keeps what was filled in for it.
        if (id !== (value?.pax8ProductId ?? '')) onChange(products.find((product) => product.pax8ProductId === id) ?? null);
      }}
      label={`${t('pax8.order.product')}: ${value ? label(value) : blank.name}`}
      testId="pax8-product-picker"
      onQueryChange={setQuery}
      searchPlaceholder={t('common:longTail.catalog.CatalogItemPicker.placeholder')}
      note={note}
      onRetry={state === 'failed' ? () => void readPage(page + 1) : undefined}
      onMore={state === 'ready' && hasMore ? () => void readPage(page + 1) : undefined}
    />
  );
}
