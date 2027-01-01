import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import '@/lib/i18n';
import { runAction, handleActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { useJwtClaims, loginPathWithNext } from '../../lib/authScope';
import { usePermissions } from '../../lib/permissions';
import { formatMoney } from '../billing/shared/format';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import { normalizePartnerCurrency } from '../../lib/usePartnerCurrency';
import { partnerCurrencyCache } from '../../lib/partnerCurrencyCache';
import CatalogBundleContents from './CatalogBundleContents';
import CatalogItemEditorDrawer from './CatalogItemEditorDrawer';
import CatalogDistributorDrawer from './CatalogDistributorDrawer';
import Pax8CatalogDrawer from './Pax8CatalogDrawer';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { FilterBar } from '../shared/filter';
import { ObjectList, type ListColumn, type ListLoadError, type ListQueryState, type ObjectAction, type Page } from '../shared/list';
import { lastPage } from '../shared/list/ListPager';
import { EmptyState, MissingValue } from '../shared/states';
import { loadErrorFromStatus, loadErrorFromThrown } from '../shared/states/loadError';
import { ecExpressStatus, pax8Status } from '../../lib/api/distributors';
import {
  listCatalog, archiveCatalogItem, updateCatalogItem, computeMargin, formatMargin, marginTone,
  CATALOG_TYPE_CHIP, CATALOG_TYPE_ORDER,
  type CatalogItem, type CatalogItemType, type CatalogSortKey, type ListCatalogQuery,
} from '../../lib/api/catalog';

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

/** The most characters the server searches by. */
const SEARCH_MAX_LENGTH = 200;
const DEFAULT_COLUMNS = ['name', 'type', 'sku', 'unitPrice', 'cost', 'margin'];
/** The orders an older server refuses with 400. */
const NEWER_SORTS: readonly string[] = ['type', 'sku', 'cost'];
const BY_NAME = { key: 'name', dir: 'asc' as const };
// Without the filter the list is of the active items, which is what quotes and contracts offer.
const FILTER_VALUES = { type: CATALOG_TYPE_ORDER, state: ['archived'] } as const;
const TAG = 'rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground';
const ACTION = 'inline-flex h-9 items-center justify-center rounded-md border px-4 text-sm font-medium transition hover:bg-muted';
const PRIMARY = 'inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90';

/** One type, and the archived items in place of the active ones. */
export function catalogItemFilterFields(t: TFunction): FilterFieldDefinition[] {
  const shared = { category: 'catalog', categoryLabel: t('catalogItemsTab.listLabel'), type: 'enum' as const, operators: ['equals' as const] };
  return [
    {
      key: 'type', label: t('catalogItemsTab.type'), ...shared, enumValues: [...CATALOG_TYPE_ORDER],
      enumLabels: Object.fromEntries(CATALOG_TYPE_ORDER.map((type) => [type, t(/* i18n-dynamic */ `catalogItemsTab.typeLabel.${type}`)])),
    },
    { key: 'state', label: t('common:labels.status'), ...shared, enumValues: ['archived'], enumLabels: { archived: t('catalogItemsTab.viewArchived') } },
  ];
}

type CatalogQuery = ListCatalogQuery & { page: number; limit: number };

const getRowId = (item: CatalogItem) => item.id;

// Search, filter, order and pages are the server's: they cover the whole catalog, not the rows on screen.
const toServerQuery = ({ filter, search, sort, page, pageSize }: ListQueryState): CatalogQuery => ({
  isActive: valueOfField(filter, 'state') !== 'archived',
  itemType: (valueOfField(filter, 'type') as CatalogItemType | null) ?? undefined,
  search: search.trim().slice(0, SEARCH_MAX_LENGTH) || undefined,
  sort: (sort ?? BY_NAME).key as CatalogSortKey,
  dir: (sort ?? BY_NAME).dir,
  page,
  limit: pageSize,
});

/** A page of the catalog, and the partner's currency, which the answer names itself: a billing role reads the catalog and not the partner. */
async function readCatalog(query: CatalogQuery, signal: AbortSignal): Promise<Page<CatalogItem> & { total: number; currency: string | null }> {
  const res = await listCatalog(query, signal);
  if (res.status === 401 && !signal.aborted) UNAUTHORIZED();
  const body = (await res.json().catch(() => null)) as
    { data?: CatalogItem[]; pagination?: { total: number }; partnerCurrencyCode?: unknown } | null;
  if (!res.ok || !body?.data) {
    const error = loadErrorFromStatus(res.ok ? 500 : res.status, body);
    if (res.status !== 400 || !query.sort || !NEWER_SORTS.includes(query.sort)) throw error;
    throw { kind: 'invalid', refused: 'sort', message: error?.message ?? '' } satisfies ListLoadError;
  }
  return { rows: body.data, total: body.pagination?.total ?? body.data.length, currency: normalizePartnerCurrency(body.partnerCurrencyCode) };
}

interface ColumnOptions {
  t: TFunction;
  /** The price and margin columns read the price book in it, and the order by cost compares in it. Without it they say so, and never assume USD. */
  currency: string | null;
  refreshToken: number;
  sortAllowed: (key: string) => boolean;
  nameOf: (id: string) => string | undefined;
  onOpen: (item: CatalogItem) => void;
}

function catalogColumns({ t, currency, refreshToken, sortAllowed, nameOf, onOpen }: ColumnOptions): ListColumn<CatalogItem>[] {
  const priceOf = (item: CatalogItem) => (currency ? item.prices?.find((p) => p.currencyCode === currency)?.unitPrice ?? null : null);
  const newer = (key: string) => (sortAllowed(key) ? key : undefined);
  return [
    {
      id: 'name', label: t('catalogItemsTab.name'), sortKey: 'name', locked: true, card: 'title',
      cell: (item) => (
        <div className="min-w-0">
          <span className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={(event) => { event.stopPropagation(); onOpen(item); }}
              className="break-words text-left font-medium hover:underline"
              data-testid={`catalog-open-${item.id}`}
            >
              {item.name}
            </button>
            {!item.taxable && <span className={TAG} data-testid={`catalog-not-taxable-${item.id}`}>{t('catalogItemsTab.notTaxable')}</span>}
          </span>
          {item.isBundle && <CatalogBundleContents itemId={item.id} itemName={item.name} currency={currency} refreshToken={refreshToken} nameOf={nameOf} />}
        </div>
      ),
    },
    {
      id: 'type', label: t('catalogItemsTab.type'), sortKey: newer('type'),
      cell: (item) => (
        <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${CATALOG_TYPE_CHIP[item.itemType]}`}>
          {t(/* i18n-dynamic */ `catalogItemsTab.typeLabel.${item.itemType}`)}
        </span>
      ),
    },
    {
      id: 'sku', label: t('catalogItemsTab.sKU'), sortKey: newer('sku'),
      cell: (item) => (item.sku ? <span className="break-all font-mono text-xs text-muted-foreground">{item.sku}</span> : <MissingValue reason="none" />),
    },
    {
      id: 'unitPrice', label: t('catalogItemsTab.unitPrice'), sortKey: 'unitPrice', align: 'right',
      cell: (item) => {
        const price = priceOf(item);
        const more = (item.prices?.length ?? 0) - (price == null ? 0 : 1);
        return (
          <span className="tabular-nums" data-testid={`catalog-price-${item.id}`}>
            {price != null && currency ? formatMoney(price, currency) : <MissingValue reason="none" />}
            {more > 0 && (
              <span
                className="ml-1.5 rounded border border-border bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground"
                title={item.prices.map((p) => p.currencyCode).join(', ')}
                data-testid={`catalog-price-more-${item.id}`}
              >
                {t('catalogItemsTab.nMoreCurrencies', { count: more })}
              </span>
            )}
          </span>
        );
      },
    },
    {
      id: 'cost', label: t('catalogItemsTab.cost'), sortKey: newer('cost'), align: 'right',
      cell: (item) => (item.costBasis
        ? <span className="tabular-nums text-muted-foreground">{formatMoney(item.costBasis, item.costCurrency)}</span>
        : <MissingValue reason="none" />),
    },
    {
      id: 'margin', label: t('catalogItemsTab.margin'), sortKey: 'margin', align: 'right',
      cell: (item) => {
        const margin = computeMargin(priceOf(item), item.costBasis, currency, item.costCurrency);
        const otherCurrency = margin == null && !!item.costBasis && !!currency && item.costCurrency !== currency;
        return (
          <span
            className={`tabular-nums ${marginTone(margin)}`}
            title={otherCurrency ? t('catalogItemsTab.marginUnavailableCostIn', { currency: item.costCurrency }) : undefined}
            data-testid={`catalog-margin-${item.id}`}
          >
            {margin == null ? <MissingValue reason="unknown" /> : formatMargin(margin)}
          </span>
        );
      },
    },
  ];
}

export default function CatalogItemsTab() {
  const { t } = useTranslation('settings');
  // INTERIM (#3777): replaced by wave-3 price books (per-item, per-currency).
  const [partnerCurrency, setPartnerCurrency] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const refresh = useCallback(() => setRefreshToken((n) => n + 1), []);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [distributorOpen, setDistributorOpen] = useState(false);
  // TD SYNNEX EC Express import is only offered when the integration is set up;
  // mirrors the quote editor's ecActive gate (configured && enabled).
  const [ecActive, setEcActive] = useState(false);
  const [pax8Open, setPax8Open] = useState(false);
  const [pax8Active, setPax8Active] = useState(false);
  const [editItem, setEditItem] = useState<CatalogItem | null>(null);
  const [changingId, setChangingId] = useState<string | null>(null);
  // Archive is a soft-delete that pulls the item from active pickers — guard it
  // behind a confirm step (#1368) instead of acting on a single menu click.
  const [pendingArchive, setPendingArchive] = useState<CatalogItem | null>(null);

  // Catalog routes enforce requireScope('partner','system') server-side. Mirror
  // that here so org-scope users get a clear message instead of a misleading
  // load error; only a confirmed 'organization' scope is blocked (a missing or
  // undecodable token falls through and the server re-checks).
  const jwt = useJwtClaims();
  const isOrgScoped = jwt.status === 'resolved' && jwt.claims.scope === 'organization';

  const { can } = usePermissions();
  const canWrite = can('catalog', 'write');
  const canDelete = can('catalog', 'delete');

  // Set after the list has said that the order was refused, and fallen back to the one by name.
  const [olderServer, setOlderServer] = useState(false);
  const orderRefused = useRef(false);
  const sortAllowed = useCallback((key: string) => !olderServer || !NEWER_SORTS.includes(key), [olderServer]);

  // The rows as they were read, for the action of a row: the list hands it an id.
  const byId = useRef(new Map<string, CatalogItem>());
  const nameOf = useCallback((id: string) => byId.current.get(id)?.name, []);
  const load = useCallback(async (query: CatalogQuery, signal: AbortSignal): Promise<Page<CatalogItem>> => {
    const generation = partnerCurrencyCache.generation;
    try {
      let answer = await readCatalog(query, signal);
      if (answer.rows.length === 0 && answer.total > 0 && query.page > 1) {
        // The last row of the last page was archived: the page before it.
        signal.throwIfAborted();
        answer = await readCatalog({ ...query, page: lastPage(answer.total, query.limit) }, signal);
      }
      if (!signal.aborted) {
        byId.current = new Map(answer.rows.map((item) => [item.id, item]));
        setPartnerCurrency(answer.currency);
        if (orderRefused.current) setOlderServer(true);
        // The drawers opened from here need it too; spare them a read, unless the partner changed meanwhile.
        if (answer.currency && partnerCurrencyCache.generation === generation) partnerCurrencyCache.value = answer.currency;
      }
      return { rows: answer.rows, total: answer.total };
    } catch (err) {
      if ((err as Partial<ListLoadError> | null)?.refused !== 'sort') throw loadErrorFromThrown(err);
      if (!signal.aborted) orderRefused.current = true;
      throw err;
    }
  }, []);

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
  const openEdit = useCallback((item: CatalogItem) => { setEditItem(item); setDrawerOpen(true); }, []);

  const change = async (id: string, kind: 'archive' | 'restore') => {
    if (changingId) return;
    setChangingId(id);
    const failed = kind === 'archive' ? t('catalogItemsTab.archiveFailedRetry') : t('catalogItemsTab.restoreFailedRetry');
    try {
      await runAction({
        request: () => (kind === 'archive' ? archiveCatalogItem(id) : updateCatalogItem(id, { isActive: true })),
        errorFallback: failed,
        successMessage: kind === 'archive' ? t('catalogItemsTab.itemArchived') : t('catalogItemsTab.itemRestored'),
        onUnauthorized: UNAUTHORIZED,
      });
      refresh();
    } catch (err) {
      handleActionError(err, failed);
    } finally {
      setChangingId(null);
    }
  };

  const columns = useMemo(
    () => catalogColumns({ t, currency: partnerCurrency, refreshToken, sortAllowed, nameOf, onOpen: openEdit }),
    [t, partnerCurrency, refreshToken, sortAllowed, nameOf, openEdit],
  );
  const fields = useMemo(() => catalogItemFilterFields(t), [t]);
  // Each value is one press away.
  const quickFilters = useMemo(() => fields.flatMap((field) => (field.enumValues ?? []).map((value) => ({
    id: value, label: field.enumLabels?.[value] ?? value, condition: { field: field.key, operator: 'equals' as const, value },
  }))), [fields]);
  const supports = useMemo(() => oneValuePerField(FILTER_VALUES, t('catalogItemsTab.oneValue')), [t]);

  // ---- gated state --------------------------------------------------------
  if (isOrgScoped) {
    return (
      <p className="rounded-lg border bg-card px-4 py-12 text-center text-sm text-muted-foreground" data-testid="catalog-items-org-scope">
        {t('catalogItemsTab.theProductCatalogIsAvailableToPartnerAccountsOnly')}</p>
    );
  }

  const rowAction = (id: string, label: string, run: (item: CatalogItem) => void, more: Partial<ObjectAction<CatalogItem, CatalogQuery>> = {}): ObjectAction<CatalogItem, CatalogQuery> => ({
    id, label, surfaces: ['row'],
    appliesTo: () => (changingId !== null ? { reason: t('common:states.processing') } : true),
    run: async (targets) => {
      const item = targets.mode === 'ids' ? byId.current.get(targets.ids[0]!) : undefined;
      if (item) run(item);
    },
    ...more,
  });
  // Edit and Restore need write, Archive needs delete.
  const actions = [
    ...(canWrite ? [rowAction('edit', t('catalogItemsTab.edit'), openEdit)] : []),
    ...(canDelete ? [rowAction('archive', t('catalogItemsTab.archive'), setPendingArchive, { confirm: 'destructive', visibleFor: (item) => item.isActive })] : []),
    ...(canWrite ? [rowAction('restore', t('catalogItemsTab.restore'), (item) => void change(item.id, 'restore'), { visibleFor: (item) => !item.isActive })] : []),
  ];

  return (
    <div className="space-y-4" data-testid="catalog-items-tab">
      {canWrite && (
        <div className="flex flex-wrap items-center justify-end gap-2" data-testid="catalog-toolbar">
          {ecActive && (
            <button type="button" onClick={() => setDistributorOpen(true)} className={ACTION} data-testid="catalog-import-distributor">
              {t('catalogItemsTab.importFromTDSYNNEX')}</button>
          )}
          {pax8Active && (
            <button type="button" onClick={() => setPax8Open(true)} className={ACTION} data-testid="catalog-import-pax8">
              {t('catalogItemsTab.importFromPax8')}</button>
          )}
          <button type="button" onClick={openCreate} className={PRIMARY} data-testid="catalog-add-item">
            {t('catalogItemsTab.addItem')}</button>
        </div>
      )}

      <ObjectList<CatalogItem, CatalogQuery>
        listId="settings.catalog"
        label={t('catalogItemsTab.listLabel')}
        object={t('common:stateParts.objects.catalogItems')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        defaultSort={BY_NAME}
        sortAllowed={sortAllowed}
        source={{ kind: 'server', toServerQuery, load, supports }}
        refreshToken={refreshToken}
        getRowId={getRowId}
        getRowLabel={(item) => item.name}
        rowSelection={false}
        actions={actions}
        toolbar={(list) => (
          <FilterBar
            state={list}
            fields={fields}
            quickFilters={quickFilters}
            supports={supports}
            advanced={false}
            search={{ scope: t('catalogItemsTab.searchNameOrSKU'), wait: false, maxLength: SEARCH_MAX_LENGTH }}
            testId="catalog-filter"
          />
        )}
        states={{
          empty: (
            <EmptyState
              title={t('catalogItemsTab.buildYourCatalog')}
              description={t('catalogItemsTab.addTheHardwareSoftwareAndServiceItemsYouSellCatalogItems')}
              action={canWrite ? (
                <button type="button" onClick={openCreate} className={PRIMARY} data-testid="catalog-empty-add">{t('catalogItemsTab.addYourFirstItem')}</button>
              ) : undefined}
              testId="catalog-items-empty"
            />
          ),
        }}
        testId="catalog"
      />

      <CatalogItemEditorDrawer
        open={drawerOpen}
        item={editItem}
        onClose={() => setDrawerOpen(false)}
        onSaved={refresh}
      />

      <CatalogDistributorDrawer
        open={distributorOpen}
        onClose={() => setDistributorOpen(false)}
        onImported={refresh}
      />

      <Pax8CatalogDrawer
        open={pax8Open}
        onClose={() => setPax8Open(false)}
        onImported={refresh}
      />

      <ConfirmDialog
        open={pendingArchive !== null}
        onClose={() => setPendingArchive(null)}
        onConfirm={() => {
          const target = pendingArchive;
          setPendingArchive(null);
          if (target) void change(target.id, 'archive');
        }}
        title={t('catalogItemsTab.archiveItem')}
        message={pendingArchive
          ? t('catalogItemsTab.archiveConfirm', { name: pendingArchive.name })
          : ''}
        confirmLabel={t('catalogItemsTab.archive')}
        variant="destructive"
        isLoading={changingId !== null && changingId === pendingArchive?.id}
        confirmTestId="catalog-archive-confirm"
      />
    </div>
  );
}
