import { i18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ListPageSize } from '@breeze/shared';
import { createPortal } from 'react-dom';
import { runAction, handleActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { useJwtClaims, loginPathWithNext } from '../../lib/authScope';
import { usePermissions } from '../../lib/permissions';
import { formatMoney } from '../billing/shared/format';
import { normalizePartnerCurrency } from '../../lib/usePartnerCurrency';
import { partnerCurrencyCache } from '../../lib/partnerCurrencyCache';
import CatalogItemEditorDrawer from './CatalogItemEditorDrawer';
import CatalogDistributorDrawer from './CatalogDistributorDrawer';
import Pax8CatalogDrawer from './Pax8CatalogDrawer';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { SearchBox } from '../shared/filter/SearchBox';
import { ListPager, lastPage } from '../shared/list/ListPager';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { NoMatchState } from '../shared/states/NoMatchState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { ecExpressStatus, pax8Status } from '../../lib/api/distributors';
import {
  listCatalog, getCatalogItem, getBundleEconomics, archiveCatalogItem, updateCatalogItem,
  computeMargin, formatMargin, marginTone,
  CATALOG_TYPE_CHIP, CATALOG_TYPE_ORDER,
  type CatalogItem, type CatalogItemType, type CatalogSortKey, type CatalogItemDetail,
  type BundleComponentRow, type BundleEconomics,
} from '../../lib/api/catalog';

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

type View = 'active' | 'archived';
type TypeFilter = 'all' | CatalogItemType;
interface Sort { key: CatalogSortKey; dir: 'asc' | 'desc' }

const SEARCH_DELAY_MS = 300;

interface ExpandState {
  loading: boolean;
  failed: boolean;
  components: BundleComponentRow[];
  economics: BundleEconomics | null;
}

export default function CatalogItemsTab({ reloadKey = 0 }: { reloadKey?: number }) {
  const { t } = useTranslation('settings');
  // INTERIM (#3777): replaced by wave-3 price books (per-item, per-currency).
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<ListPageSize>(50);
  const [view, setView] = useState<View>('active');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [search, setSearch] = useState('');
  // The term the server is asked for; it follows the input after a short pause.
  const [term, setTerm] = useState('');
  const [sort, setSort] = useState<Sort>({ key: 'name', dir: 'asc' });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [distributorOpen, setDistributorOpen] = useState(false);
  // TD SYNNEX EC Express import is only offered when the integration is set up;
  // mirrors the quote editor's ecActive gate (configured && enabled).
  const [ecActive, setEcActive] = useState(false);
  const [pax8Open, setPax8Open] = useState(false);
  const [pax8Active, setPax8Active] = useState(false);
  const [editItem, setEditItem] = useState<CatalogItem | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  // Archive is a soft-delete that pulls the item from active pickers — guard it
  // behind a confirm step (#1368) instead of acting on a single menu click.
  const [pendingArchive, setPendingArchive] = useState<CatalogItem | null>(null);
  const [expanded, setExpanded] = useState<Record<string, ExpandState>>({});

  // Catalog routes enforce requireScope('partner','system') server-side. Mirror
  // that here so org-scope users get a clear message instead of a misleading
  // load error; only a confirmed 'organization' scope is blocked (a missing or
  // undecodable token falls through and the server re-checks).
  const jwt = useJwtClaims();
  const isOrgScoped = jwt.status === 'resolved' && jwt.claims.scope === 'organization';

  const { can } = usePermissions();
  const canWrite = can('catalog', 'write');

  // Price / margin columns read the price book in the partner's currency, which
  // the list names itself: a billing role reads the catalog and not the partner.
  // Without it the cells render '—' — never a USD assumption.
  const [partnerCurrency, setPartnerCurrency] = useState<string | null>(null);
  const partnerPrice = useCallback(
    (it: CatalogItem): string | null =>
      partnerCurrency ? it.prices?.find((p) => p.currencyCode === partnerCurrency)?.unitPrice ?? null : null,
    [partnerCurrency],
  );
  const rowMargin = useCallback(
    (it: CatalogItem) => computeMargin(partnerPrice(it), it.costBasis, partnerCurrency, it.costCurrency),
    [partnerPrice, partnerCurrency],
  );

  useEffect(() => {
    const next = search.trim();
    if (next === term) return;
    const timer = setTimeout(() => { setTerm(next); setPage(1); }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [search, term]);

  // Search, filter, order and pages are the server's: they cover the whole
  // catalog, not the rows on screen. Only the newest request may answer.
  const requestSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++requestSeq.current;
    const generation = partnerCurrencyCache.generation;
    const current = () => seq === requestSeq.current;
    setLoading(true);
    const fail = (next: LoadError | null) => {
      // Rows of an earlier question must not stand under this one.
      setItems([]);
      setTotal(0);
      setError(next);
      setLoading(false);
    };
    try {
      const res = await listCatalog({
        isActive: view === 'active',
        itemType: typeFilter === 'all' ? undefined : typeFilter,
        search: term || undefined,
        sort: sort.key,
        dir: sort.dir,
        page,
        limit: pageSize,
      });
      if (!current()) return;
      if (res.status === 401) return UNAUTHORIZED();
      const body = (await res.json().catch(() => null)) as
        { data?: CatalogItem[]; pagination?: { total: number }; partnerCurrencyCode?: unknown } | null;
      if (!current()) return;
      if (!res.ok || !body?.data) return fail(loadErrorFromStatus(res.ok ? 500 : res.status, body));
      const currency = normalizePartnerCurrency(body.partnerCurrencyCode);
      setPartnerCurrency(currency);
      // The drawers opened from here need it too; spare them a read, unless the partner changed meanwhile.
      if (currency && partnerCurrencyCache.generation === generation) partnerCurrencyCache.value = currency;
      const count = body.pagination?.total ?? body.data.length;
      // The last row of the last page was archived: show the page before it.
      if (body.data.length === 0 && count > 0 && page > 1) {
        setPage(lastPage(count, pageSize));
        return;
      }
      setItems(body.data);
      setTotal(count);
      setError(null);
      setExpanded({});
      setLoading(false);
    } catch (err) {
      if (current()) fail(loadErrorFromThrown(err));
    }
  }, [view, typeFilter, term, sort, page, pageSize]);

  // For a request that ends later than the render it was sent from: the search,
  // type, page and view are those of now.
  const latestLoad = useRef(load);
  useEffect(() => { latestLoad.current = load; }, [load]);

  useEffect(() => { void load(); }, [load, reloadKey]);

  const changeView = (next: View) => {
    if (next === view) return;
    // The row actions follow the view, so its rows go with it.
    setItems([]);
    setPage(1);
    setView(next);
  };
  const changeType = (next: TypeFilter) => { setPage(1); setTypeFilter(next); };
  const clearFilters = () => { setSearch(''); setTerm(''); setTypeFilter('all'); setPage(1); };

  // Surface the distributor-import entry only when EC Express is connected.
  // Best-effort: any failure leaves it hidden (optional capability, not core).
  useEffect(() => {
    if (!canWrite) return;
    void (async () => {
      try {
        const res = await ecExpressStatus();
        if (!res.ok) return;
        const body = (await res.json().catch(() => null)) as { data?: { configured?: boolean; enabled?: boolean } } | null;
        setEcActive(Boolean(body?.data?.configured && body?.data?.enabled));
      } catch { /* leave hidden */ }
    })();
  }, [canWrite]);

  // Surface the Pax8 import entry only when the Pax8 integration is connected.
  useEffect(() => {
    if (!canWrite) return;
    void (async () => {
      try {
        const res = await pax8Status();
        if (!res.ok) return;
        const body = (await res.json().catch(() => null)) as { data?: { configured?: boolean; enabled?: boolean } } | null;
        setPax8Active(Boolean(body?.data?.configured && body?.data?.enabled));
      } catch { /* leave hidden */ }
    })();
  }, [canWrite]);

  const openCreate = () => { setEditItem(null); setDrawerOpen(true); };
  const openEdit = (it: CatalogItem) => { setEditItem(it); setDrawerOpen(true); };

  const archive = useCallback(async (id: string) => {
    if (archivingId) return;
    setArchivingId(id);
    try {
      await runAction({
        request: () => archiveCatalogItem(id),
        errorFallback: t('catalogItemsTab.archiveFailedRetry'),
        successMessage: t('catalogItemsTab.itemArchived'),
        onUnauthorized: UNAUTHORIZED,
      });
      void latestLoad.current();
    } catch (err) {
      handleActionError(err, t('catalogItemsTab.archiveFailedRetry'));
    } finally {
      setArchivingId(null);
    }
  }, [archivingId, t]);

  const restore = useCallback(async (id: string) => {
    if (archivingId) return;
    setArchivingId(id);
    try {
      await runAction({
        request: () => updateCatalogItem(id, { isActive: true }),
        errorFallback: t('catalogItemsTab.restoreFailedRetry'),
        successMessage: t('catalogItemsTab.itemRestored'),
        onUnauthorized: UNAUTHORIZED,
      });
      void latestLoad.current();
    } catch (err) {
      handleActionError(err, t('catalogItemsTab.restoreFailedRetry'));
    } finally {
      setArchivingId(null);
    }
  }, [archivingId, t]);

  const toggleExpand = useCallback((it: CatalogItem) => {
    setExpanded((prev) => {
      if (prev[it.id]) {
        const next = { ...prev };
        delete next[it.id];
        return next;
      }
      // Lazily fetch this bundle's components + rolled-up economics (in the
      // partner currency; the server defaults to it when none is given).
      void Promise.all([getCatalogItem(it.id), getBundleEconomics(it.id, { currencyCode: partnerCurrency ?? undefined })])
        .then(async ([detailRes, econRes]) => {
          if (detailRes.status === 401 || econRes.status === 401) return UNAUTHORIZED();
          // The component list is the load-bearing read; a failure must NOT render
          // as "empty bundle" (that misrepresents contents). Economics is optional.
          if (!detailRes.ok) {
            setExpanded((p) => (p[it.id] ? { ...p, [it.id]: { loading: false, failed: true, components: [], economics: null } } : p));
            return;
          }
          const detail = ((await detailRes.json().catch(() => null)) as { data?: CatalogItemDetail } | null)?.data ?? null;
          const econ = econRes.ok
            ? ((await econRes.json().catch(() => null)) as { data?: BundleEconomics } | null)?.data ?? null
            : null;
          setExpanded((p) => (p[it.id]
            ? { ...p, [it.id]: { loading: false, failed: false, components: detail?.components ?? [], economics: econ } }
            : p));
        })
        .catch(() => setExpanded((p) => (p[it.id] ? { ...p, [it.id]: { loading: false, failed: true, components: [], economics: null } } : p)));
      return { ...prev, [it.id]: { loading: true, failed: false, components: [], economics: null } };
    });
  }, [partnerCurrency]);

  const componentName = (c: BundleComponentRow) =>
    c.componentName ?? items.find((i) => i.id === c.componentItemId)?.name ?? t('catalogItemsTab.unknownItem');

  const toggleSort = (key: CatalogSortKey) => {
    setPage(1);
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));
  };

  const filtered = term !== '' || typeFilter !== 'all';

  // ---- gated / empty-of-everything states ---------------------------------
  if (isOrgScoped) {
    return (
      <p className="rounded-lg border bg-card px-4 py-12 text-center text-sm text-muted-foreground" data-testid="catalog-items-org-scope">
        {t('catalogItemsTab.theProductCatalogIsAvailableToPartnerAccountsOnly')}</p>
    );
  }

  const SortHeader = ({ label, sortKey, align = 'left' }: { label: string; sortKey: CatalogSortKey; align?: 'left' | 'right' }) => (
    <th className={`px-3 py-3 font-medium ${align === 'right' ? 'text-right' : ''}`}>
      <button
        type="button"
        onClick={() => toggleSort(sortKey)}
        className={`inline-flex items-center gap-1 hover:text-foreground ${align === 'right' ? 'flex-row-reverse' : ''}`}
        data-testid={`catalog-sort-${sortKey}`}
      >
        {label}
        <span className="text-[10px] leading-none">{sort.key === sortKey ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}</span>
      </button>
    </th>
  );

  return (
    <div className="space-y-4" data-testid="catalog-items-tab">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2" data-testid="catalog-toolbar">
        <div className="flex h-10 min-w-48 flex-1 items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring [&>div]:w-full [&>div]:max-w-none sm:h-9">
          {/* The pause after the last key is this list's own (SEARCH_DELAY_MS). */}
          <SearchBox
            value={search}
            onChange={setSearch}
            scope={t('catalogItemsTab.searchNameOrSKU')}
            wait={false}
            testId="catalog-search"
          />
        </div>

        {/* Type filter — segmented */}
        <div className="flex items-center gap-1 rounded-md border bg-muted/40 p-1" role="group" aria-label={t('catalogItemsTab.filterByType')}>
          {(['all', ...CATALOG_TYPE_ORDER] as TypeFilter[]).map((catalogType) => (
            <button
              key={catalogType}
              type="button"
              onClick={() => changeType(catalogType)}
              aria-pressed={typeFilter === catalogType}
              className={`rounded px-2.5 py-1 text-xs font-medium transition ${
                typeFilter === catalogType ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
              }`}
              data-testid={`catalog-filter-type-${catalogType}`}
            >
              {catalogType === 'all' ? t('catalogItemsTab.all') : t(/* i18n-dynamic */ `catalogItemsTab.typeLabel.${catalogType}`)}
            </button>
          ))}
        </div>

        {/* Active / archived */}
        <div className="flex items-center gap-1 rounded-md border bg-muted/40 p-1" role="group" aria-label={t('catalogItemsTab.activeOrArchived')}>
          {(['active', 'archived'] as View[]).map((v) => (
            <button
              key={v}
              type="button"
              onClick={() => changeView(v)}
              aria-pressed={view === v}
              className={`rounded px-2.5 py-1 text-xs font-medium transition ${
                view === v ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
              }`}
              data-testid={`catalog-view-${v}`}
            >
              {v === 'active' ? t('catalogItemsTab.viewActive') : t('catalogItemsTab.viewArchived')}
            </button>
          ))}
        </div>

        {canWrite && ecActive && (
          <button
            type="button"
            onClick={() => setDistributorOpen(true)}
            className="inline-flex h-9 items-center justify-center rounded-md border px-4 text-sm font-medium transition hover:bg-muted"
            data-testid="catalog-import-distributor"
          >
            {t('catalogItemsTab.importFromTDSYNNEX')}</button>
        )}

        {canWrite && pax8Active && (
          <button
            type="button"
            onClick={() => setPax8Open(true)}
            className="inline-flex h-9 items-center justify-center rounded-md border px-4 text-sm font-medium transition hover:bg-muted"
            data-testid="catalog-import-pax8"
          >
            {t('catalogItemsTab.importFromPax8')}</button>
        )}

        {canWrite && (
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
            data-testid="catalog-add-item"
          >
            {t('catalogItemsTab.addItem')}</button>
        )}
      </div>

      {/* Table card */}
      <StateRegion className="rounded-lg border bg-card shadow-xs" label={t('catalogItemsTab.listLabel')}>
        {error ? (
          <ErrorState
            title={t('catalogItemsTab.catalogFailedToLoad')}
            message={error.message}
            onRetry={error.retryable ? () => void load() : undefined}
            busy={loading}
            testId="catalog-items-error"
          />
        ) : loading && items.length === 0 ? (
          <LoadingState layout="rows" columns={7} testId="catalog-items-loading" />
        ) : items.length === 0 && filtered ? (
          <NoMatchState object={t('common:stateParts.objects.catalogItems')} onClearFilters={clearFilters} testId="catalog-items-no-match" />
        ) : items.length === 0 ? (
          <div className="px-4 py-14 text-center" data-testid="catalog-items-empty">
            {view === 'archived' ? (
              <p className="text-sm text-muted-foreground">{t('catalogItemsTab.noArchivedItems')}</p>
            ) : (
              <>
                <h3 className="text-sm font-semibold">{t('catalogItemsTab.buildYourCatalog')}</h3>
                <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
                  {t('catalogItemsTab.addTheHardwareSoftwareAndServiceItemsYouSellCatalogItems')}</p>
                {canWrite && (
                  <button
                    type="button"
                    onClick={openCreate}
                    className="mt-4 inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
                    data-testid="catalog-empty-add"
                  >
                    {t('catalogItemsTab.addYourFirstItem')}</button>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto" aria-busy={loading}>
            <table className="w-full text-sm" data-testid="catalog-items-table">
              <thead>
                <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <SortHeader label={t('catalogItemsTab.name')} sortKey="name" />
                  <th className="px-3 py-3 font-medium">{t('catalogItemsTab.type')}</th>
                  <th className="px-3 py-3 font-medium">{t('catalogItemsTab.sKU')}</th>
                  <SortHeader label={t('catalogItemsTab.unitPrice')} sortKey="unitPrice" align="right" />
                  <th className="px-3 py-3 text-right font-medium">{t('catalogItemsTab.cost')}</th>
                  <SortHeader label={t('catalogItemsTab.margin')} sortKey="margin" align="right" />
                  <th className="px-3 py-3" />
                </tr>
              </thead>
              <tbody>
                {items.map((it) => {
                  const price = partnerPrice(it);
                  const margin = rowMargin(it);
                  const extraCurrencies = (it.prices?.length ?? 0) - (price == null ? 0 : 1);
                  const marginUnavailable = margin == null && !!it.costBasis && !!partnerCurrency && it.costCurrency !== partnerCurrency;
                  const exp = expanded[it.id];
                  const isOpen = !!exp;
                  return (
                    <FragmentRow key={it.id}>
                      <tr
                        className="cursor-pointer border-t transition hover:bg-muted/40"
                        data-testid={`catalog-item-row-${it.id}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => openEdit(it)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openEdit(it); }
                        }}
                      >
                        <td className="px-3 py-3 font-medium">
                          <span className="flex items-center gap-1.5">
                            {it.isBundle ? (
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); toggleExpand(it); }}
                                aria-expanded={isOpen}
                                aria-label={isOpen ? t('catalogItemsTab.collapseBundle') : t('catalogItemsTab.expandBundle')}
                                className="-ml-1 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                                data-testid={`catalog-bundle-toggle-${it.id}`}
                              >
                                <svg className={`h-3.5 w-3.5 transition-transform ${isOpen ? 'rotate-90' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                                  <path d="m9 18 6-6-6-6" strokeLinecap="round" strokeLinejoin="round" />
                                </svg>
                              </button>
                            ) : (
                              <span className="inline-block w-[18px]" />
                            )}
                            {it.name}
                            {it.isBundle && (
                              <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                                {t('catalogItemsTab.bundle')}</span>
                            )}
                            {!it.taxable && (
                              <span
                                className="rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground"
                                data-testid={`catalog-not-taxable-${it.id}`}
                              >
                                {t('catalogItemsTab.notTaxable')}</span>
                            )}
                          </span>
                        </td>
                        <td className="px-3 py-3">
                          <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${CATALOG_TYPE_CHIP[it.itemType]}`}>
                            {t(/* i18n-dynamic */ `catalogItemsTab.typeLabel.${it.itemType}`)}
                          </span>
                        </td>
                        <td className="px-3 py-3 font-mono text-xs text-muted-foreground">{it.sku ?? '—'}</td>
                        <td className="px-3 py-3 text-right tabular-nums" data-testid={`catalog-price-${it.id}`}>
                          {price != null && partnerCurrency ? formatMoney(price, partnerCurrency) : '—'}
                          {extraCurrencies > 0 && (
                            <span
                              className="ml-1.5 rounded border border-border bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground"
                              title={it.prices.map((p) => p.currencyCode).join(', ')}
                              data-testid={`catalog-price-more-${it.id}`}
                            >
                              {t('catalogItemsTab.nMoreCurrencies', { count: extraCurrencies })}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-3 text-right tabular-nums text-muted-foreground">{it.costBasis ? formatMoney(it.costBasis, it.costCurrency) : '—'}</td>
                        <td
                          className={`px-3 py-3 text-right tabular-nums ${marginTone(margin)}`}
                          title={marginUnavailable ? t('catalogItemsTab.marginUnavailableCostIn', { currency: it.costCurrency }) : undefined}
                          data-testid={`catalog-margin-${it.id}`}
                        >
                          {formatMargin(margin)}
                        </td>
                        <td className="px-3 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                          <RowActions
                            item={it}
                            view={view}
                            busy={archivingId === it.id}
                            disabled={archivingId !== null}
                            onEdit={() => openEdit(it)}
                            onArchive={() => setPendingArchive(it)}
                            onRestore={() => void restore(it.id)}
                          />
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className="border-t bg-muted/20" data-testid={`catalog-bundle-detail-${it.id}`}>
                          <td colSpan={7} className="px-3 py-3">
                            {exp.loading ? (
                              <p className="pl-6 text-xs text-muted-foreground">{t('catalogItemsTab.loadingComponents')}</p>
                            ) : exp.failed ? (
                              <p className="pl-6 text-xs text-destructive">
                                {t('catalogItemsTab.couldnRsquoTLoadComponents')}{' '}
                                <button type="button" onClick={() => { toggleExpand(it); toggleExpand(it); }} className="underline hover:text-foreground">{t('catalogItemsTab.retry')}</button>
                              </p>
                            ) : exp.components.length === 0 ? (
                              <p className="pl-6 text-xs text-muted-foreground">{t('catalogItemsTab.thisBundleHasNoComponentsYet')}</p>
                            ) : (
                              <div className="pl-6">
                                <ul className="space-y-1">
                                  {exp.components.map((c) => (
                                    <li key={c.id} className="flex items-center gap-2 text-xs">
                                      <span className="tabular-nums text-muted-foreground">{Number(c.quantity)}×</span>
                                      <span>{componentName(c)}</span>
                                      {c.showOnInvoice && (
                                        <span className="rounded border border-border bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                          {t('catalogItemsTab.onInvoice')}</span>
                                      )}
                                    </li>
                                  ))}
                                </ul>
                                {exp.economics && (
                                  <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 border-t pt-2 text-xs text-muted-foreground" data-testid={`catalog-bundle-economics-${it.id}`}>
                                    {!exp.economics.priceBookComplete ? (
                                      // A component (or the bundle) has no price in this
                                      // currency — totals are withheld, never partially summed.
                                      <span>{t('catalogItemsTab.incompletePriceBook')} ({exp.economics.currencyCode})</span>
                                    ) : (exp.economics.missingCostComponentIds?.length ?? 0) > 0 ? (
                                      // A component has no cost: the margin is UNKNOWN,
                                      // never computed as if that cost were 0 (#9223). `?.`
                                      // tolerates a pre-#9223 API during a deploy skew.
                                      <span>{t('catalogItemsTab.marginUnknownMissingCost', { count: exp.economics.missingCostComponentIds?.length ?? 0 })}</span>
                                    ) : !exp.economics.marginAvailable ? (
                                      <span>{t('catalogItemsTab.marginUnavailable')} ({exp.economics.currencyCode})</span>
                                    ) : (
                                      <>
                                        <span>{t('catalogItemsTab.componentCost')}<span className="tabular-nums text-foreground">{formatMoney(exp.economics.totalCost, exp.economics.currencyCode)}</span></span>
                                        <span>{t('catalogItemsTab.bundleMargin')}<span className={`tabular-nums ${marginTone(exp.economics.marginPct)}`}>{formatMoney(exp.economics.margin, exp.economics.currencyCode)} ({formatMargin(exp.economics.marginPct)})</span></span>
                                      </>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </FragmentRow>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </StateRegion>

      {!error && total > 0 && (
        <ListPager
          page={page}
          pageSize={pageSize}
          total={total}
          pageRowCount={items.length}
          onPageChange={setPage}
          onPageSizeChange={(size) => { setPage(1); setPageSize(size); }}
          testId="catalog-pager"
        />
      )}

      <CatalogItemEditorDrawer
        open={drawerOpen}
        item={editItem}
        onClose={() => setDrawerOpen(false)}
        onSaved={() => void load()}
      />

      <CatalogDistributorDrawer
        open={distributorOpen}
        onClose={() => setDistributorOpen(false)}
        onImported={() => void load()}
      />

      <Pax8CatalogDrawer
        open={pax8Open}
        onClose={() => setPax8Open(false)}
        onImported={() => void load()}
      />

      <ConfirmDialog
        open={pendingArchive !== null}
        onClose={() => setPendingArchive(null)}
        onConfirm={() => {
          const target = pendingArchive;
          setPendingArchive(null);
          if (target) void archive(target.id);
        }}
        title={t('catalogItemsTab.archiveItem')}
        message={pendingArchive
          ? t('catalogItemsTab.archiveConfirm', { name: pendingArchive.name })
          : ''}
        confirmLabel={t('catalogItemsTab.archive')}
        variant="destructive"
        isLoading={archivingId !== null && archivingId === pendingArchive?.id}
        confirmTestId="catalog-archive-confirm"
      />
    </div>
  );
}

// Tiny helper so a row + its expanded detail row share one key without a wrapper
// element (which would be invalid inside <tbody>).
function FragmentRow({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

// Per-row overflow ("⋯") menu. The table scrolls horizontally (overflow-x-auto),
// which would clip an absolutely-positioned dropdown, so the menu is portalled to
// <body> and positioned with fixed coordinates from the trigger's rect.
function RowActions({
  item, view, busy, disabled, onEdit, onArchive, onRestore,
}: {
  item: CatalogItem;
  view: View;
  busy: boolean;
  disabled: boolean;
  onEdit: () => void;
  onArchive: () => void;
  onRestore: () => void;
}) {
  const { can } = usePermissions();
  const canWrite = can('catalog', 'write');
  const canDelete = can('catalog', 'delete');
  // Edit/Restore need write; Archive needs delete. View determines which of
  // archive/restore is even offered.
  const showEdit = canWrite;
  const showArchive = view === 'active' && canDelete;
  const showRestore = view === 'archived' && canWrite;

  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; right: number }>({ top: 0, right: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const place = useCallback(() => {
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setCoords({ top: r.bottom + 4, right: window.innerWidth - r.right });
  }, []);

  const openMenu = () => { place(); setOpen(true); };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node) || btnRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const close = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    // Any scroll/resize invalidates the fixed coords — just close.
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  const itemCls = 'flex w-full items-center px-3 py-1.5 text-left text-sm hover:bg-muted disabled:opacity-50';

  // Nothing actionable for this user → don't render an empty popover trigger.
  if (!showEdit && !showArchive && !showRestore) return null;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => (open ? setOpen(false) : openMenu())}
        disabled={disabled && !busy}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={i18n.t('settings:catalogItemsTab.rowActions')}
        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
        data-testid={`catalog-actions-${item.id}`}
      >
        {busy ? (
          <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
        ) : (
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="12" r="1.6" />
            <circle cx="12" cy="12" r="1.6" />
            <circle cx="19" cy="12" r="1.6" />
          </svg>
        )}
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          role="menu"
          className="fixed z-50 w-36 overflow-hidden rounded-md border bg-card py-1 shadow-lg"
          style={{ top: coords.top, right: coords.right }}
          data-testid={`catalog-actions-menu-${item.id}`}
        >
          {showEdit && (
            <button
              type="button"
              role="menuitem"
              onClick={() => { setOpen(false); onEdit(); }}
              className={itemCls}
              data-testid={`catalog-edit-${item.id}`}
            >
              {i18n.t('settings:catalogItemsTab.edit')}</button>
          )}
          {showArchive && (
            <button
              type="button"
              role="menuitem"
              onClick={() => { setOpen(false); onArchive(); }}
              className={`${itemCls} text-destructive`}
              data-testid={`catalog-archive-${item.id}`}
            >
              {i18n.t('settings:catalogItemsTab.archive')}</button>
          )}
          {showRestore && (
            <button
              type="button"
              role="menuitem"
              onClick={() => { setOpen(false); onRestore(); }}
              className={`${itemCls} text-primary`}
              data-testid={`catalog-restore-${item.id}`}
            >
              {i18n.t('settings:catalogItemsTab.restore')}</button>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
