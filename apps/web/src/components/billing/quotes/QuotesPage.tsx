import { useCallback, useEffect, useMemo, useState } from 'react';
import { Copy, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import { fetchAllSites, ListFetchError } from '@/lib/fetchAllSites';
import { fetchAllOrganizationsFrom } from '@/lib/fetchAllOrganizations';
import { useOrgStore } from '../../../stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { runAction, handleActionError, ActionError } from '../../../lib/runAction';
import { useHashState } from '@/lib/useHashState';
import { usePermissions } from '../../../lib/permissions';
import { Dialog } from '../../shared/Dialog';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { listQuotes, createQuote, cloneQuote } from '../../../lib/api/quotes';
import { showToast } from '../../shared/Toast';
import { useLegacyOrgIdHashNotice } from '@/hooks/useLegacyOrgIdHashNotice';
import { useBulkSelection } from '../bulk/useBulkSelection';
import { BulkActionBar } from '../bulk/BulkActionBar';
import { SortableTh } from '../shared/SortableTh';
import { ApproximateMoneyLine } from '../shared/ApproximateMoneyLine';
import {
  type Quote,
  type QuoteStatus,
  STATUS_ROLES,
  formatDate,
  formatMoney,
  amountsByCode,
  formatByCurrency,
} from './quoteTypes';
import { QuoteSourcePicker } from './QuoteSourcePicker';
import { StatusPill } from '../shared/StatusPill';
import { StatCard } from '../shared/StatCard';
import { type BillingTotalsBase, type CurrencyAmount, useBillingTotals } from '../shared/useBillingTotals';
import { TotalsUnavailableCard } from '../shared/TotalsUnavailableCard';
import { StateRegion } from '../../shared/states/StateRegion';
import { ListShownFooter } from '../shared/ListShownFooter';
import { SEARCH_MAX_LENGTH, useDebouncedSearch, usePagedBillingList } from '../shared/usePagedBillingList';
import { type ListSort, useRecordListAddress } from '../shared/useRecordListAddress';
import { ROW_LINK_CLASS, writeHashFilters } from '../shared/listChrome';
import AccessDenied from '../../shared/AccessDenied';
import { EntityLink } from '../../shared/EntityLink';
import { PageHeader } from '../../shared/PageHeader';
import { useCreateIntent } from '../../../lib/keyboard/createIntent';
import { BULK_ID_LIMIT } from '@breeze/shared';
import { useStableT } from '@/lib/i18n/useStableT';

interface Organization {
  id: string;
  name: string;
}
interface Site {
  id: string;
  name: string;
}

// Every QuoteStatus plus '' (all). Deep-linked #status=<v> is validated against
// this list and silently reset to '' when absent, so a status missing here is
// invisible rather than loud — keep it exhaustive.
const STATUS_OPTION_VALUES: ('' | QuoteStatus)[] = ['', 'draft', 'sent', 'viewed', 'accepted', 'declined', 'expired', 'converted', 'superseded'];

const SORT_KEYS = ['created', 'total'] as const;
type SortKey = (typeof SORT_KEYS)[number];

// ---- hash filter state (key=value&key=value) ----------------------------
// Org scoping deliberately absent: the header switcher owns it (fetchWithAuth
// injects the selected org), and a page-local orgId — typed or deep-linked —
// would suppress that injection and silently disagree with the header.
interface Filters {
  status: '' | QuoteStatus;
}
const EMPTY_FILTERS: Filters = { status: '' };

// Pure: takes the raw hash (leading `#` already stripped by useHashState, #2421).
function readFilters(hash: string): Filters {
  const params = new URLSearchParams(hash);
  const status = params.get('status') ?? '';
  return {
    status: (STATUS_OPTION_VALUES.some((value) => value === status) ? status : '') as Filters['status'],
  };
}

function writeFilters(f: Filters): void {
  const params = new URLSearchParams();
  if (f.status) params.set('status', f.status);
  writeHashFilters(params);
}

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });
interface QuoteTotals extends BillingTotalsBase {
  awaitingCount: number;
  draftCount: number;
  outForSignature: CurrencyAmount[];
}
const num = (s: string | null | undefined) => { const n = Number(s); return Number.isFinite(n) ? n : 0; };
const cents = (s: string | null | undefined) => Math.round(num(s) * 100);

// Deposit chip for a quote row. `null` = no chip (no deposit configured). A
// converted quote whose invoice carries a deposit shows the money state
// (paid/unpaid, compared in cents); an unconverted quote with a deposit shows a
// neutral "Deposit" marker.
function quoteDepositBadge(q: Quote, t: ReturnType<typeof useTranslation<'billing'>>['t']): { label: string; className: string } | null {
  if (q.status === 'converted' && q.invoiceDepositDue != null) {
    const paid = cents(q.invoiceAmountPaid) >= cents(q.invoiceDepositDue);
    return paid
      ? { label: t('quotes.page.deposit.paid'), className: 'bg-success/10 text-success' }
      : { label: t('quotes.page.deposit.unpaid'), className: 'bg-warning/10 text-warning' };
  }
  if ((q.depositType ?? 'none') !== 'none') {
    return { label: t('quotes.page.deposit.deposit'), className: 'bg-muted text-muted-foreground' };
  }
  return null;
}

export interface QuotesPageProps {
  /** When set (e.g. embedded in the org record's Contracts & Billing tab), the
   *  list is locked to this org: the org column is hidden, the "New quote"
   *  dialog pre-selects it and disables the org picker, and the
   *  filters are kept under their own names in the address, beside the host
   *  page's tab — follows the same `lockedOrgId` contract as
   *  `ContractsList` (the two dialogs differ in shape: a plain link there vs.
   *  an inline picker here). */
  lockedOrgId?: string;
}

export function QuotesPage({ lockedOrgId }: QuotesPageProps = {}) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const canWrite = can('quotes', 'write');
  const bulk = useBulkSelection();
  const [orgs, setOrgs] = useState<Organization[]>([]);
  // SSR-safe hash adoption + hashchange subscription live in the hook (#2421).
  // An empty hash parses to undefined (not a fresh EMPTY_FILTERS object) so the
  // no-deep-link case keeps the default reference and never refetches.
  // When locked to an org (embedded in a hash-routed host tab) this
  // reads nothing: useRecordListAddress below keeps the filters under their own names.
  const [ownFilters, setOwnFilters] = useHashState<Filters>(
    EMPTY_FILTERS,
    (h) => (lockedOrgId || !h ? undefined : readFilters(h)),
  );
  // Surface (and strip) a leftover `#orgId=` from a pre-header-scoping bookmark
  // so it doesn't silently widen the quote view to every org — but NOT in the
  // locked embed, where `#orgId=` (if present at all) is the host's own pin.
  useLegacyOrgIdHashNotice(t('common:layout.org.legacyFilterNotice'), !lockedOrgId);
  const [ownSearch, setOwnSearch] = useState('');
  const [ownSort, setOwnSort] = useState<ListSort<SortKey> | null>(null);
  // Inside an organization's record these are in the address too, under their own names.
  const kept = useRecordListAddress('quotes', SORT_KEYS);
  const setKeptFilters = kept.setFilters;
  const filters = useMemo(
    () => (lockedOrgId ? readFilters(kept.filters) : ownFilters),
    [lockedOrgId, kept.filters, ownFilters],
  );
  const [search, setSearch] = lockedOrgId ? [kept.search, kept.setSearch] : [ownSearch, setOwnSearch];
  const [sort, setSort] = lockedOrgId ? [kept.sort, kept.setSort] : [ownSort, setOwnSort];
  const searchQuery = useDebouncedSearch(search);
  // Filters, search and sort all run on the server, over every quote.
  const request = useCallback((page: { cursor?: string; includeTotal?: boolean }) => listQuotes({
    status: filters.status || undefined, orgId: lockedOrgId,
    search: searchQuery, sort: sort?.key, dir: sort?.dir, ...page,
  }), [filters.status, lockedOrgId, searchQuery, sort]);
  const list = usePagedBillingList<Quote>({
    request, loadError: t('quotes.page.errors.loadQuotes'), onUnauthorized: UNAUTHORIZED, onReplaced: bulk.clear,
  });
  // A 403 is a permission denial, not a load failure: it renders the
  // access-denied state rather than the retryable error.
  const { rows, loading, error, forbidden, reload } = list;
  const { totals, failed: totalsFailed, loading: totalsLoading, reload: reloadTotals } = useBillingTotals<QuoteTotals>('quotes', lockedOrgId);
  // After a change: the rows and the totals above them.
  const refresh = useCallback(() => { reload(); reloadTotals(); }, [reload, reloadTotals]);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);

  // New-quote dialog state
  const [createOpen, setCreateOpen] = useState(false);
  const [newOrgId, setNewOrgId] = useState('');
  const [newSiteId, setNewSiteId] = useState('');
  const [newTitle, setNewTitle] = useState('');
  // Create-from-existing: cloning is the de-facto template system for MSPs who
  // send the same few proposals repeatedly — surface it at creation instead of
  // making techs discover the header kebab's Clone after the fact.
  const [newSource, setNewSource] = useState<Quote | null>(null);
  const [newSites, setNewSites] = useState<Site[]>([]);
  const [creating, setCreating] = useState(false);

  const orgName = useCallback(
    (id: string) => orgs.find((o) => o.id === id)?.name ?? id.slice(0, 8),
    [orgs],
  );

  const loadOrgs = useCallback(async () => {
    let list: Organization[];
    try {
      list = await fetchAllOrganizationsFrom<Organization>('/orgs/organizations');
    } catch (err) {
      if (err instanceof ListFetchError && err.status === 401) return UNAUTHORIZED();
      handleActionError(err, stableT('quotes.page.errors.loadOrganizations'));
      return;
    }
    // Now pages through every organization the caller can see, but a
    // partner can still lock to an org outside that set (#6412). Without
    // this, the create dialog's org <select> would render its "Select
    // organization…" placeholder (no matching <option>) while still
    // submitting for the correct-but-invisible locked org — silently
    // confusing, not silently wrong. Fetch that one org directly so the
    // picker always has something to show.
    if (lockedOrgId && !list.some((o) => o.id === lockedOrgId)) {
      const lockedRes = await fetchWithAuth(`/orgs/organizations/${lockedOrgId}`);
      const lockedOrg = lockedRes.ok ? ((await lockedRes.json().catch(() => null)) as Organization | null) : null;
      if (lockedOrg?.id) list.unshift(lockedOrg);
    }
    setOrgs(list);
  }, [stableT, lockedOrgId]);

  useEffect(() => { void loadOrgs(); }, [loadOrgs]);

  // Clear bulk selection when the filters or the search change (and when other rows
  // land: onReplaced above), so rows no longer on screen are never acted on.
  useEffect(() => {
    bulk.clear();
  }, [filters.status, search, bulk.clear]);

  const applyFilter = useCallback((patch: Partial<Filters>) => {
    if (lockedOrgId) return setKeptFilters({ ...filters, ...patch });
    setOwnFilters((prev) => {
      const next = { ...prev, ...patch };
      writeFilters(next);
      return next;
    });
  }, [lockedOrgId, filters, setKeptFilters, setOwnFilters]);

  const clearFilters = useCallback(() => {
    applyFilter(EMPTY_FILTERS);
    setSearch('');
  }, [applyFilter, setSearch]);

  // Distinguishes a filtered-empty result (offer "clear filters") from a genuine
  // first-run empty state (offer "create your first quote").
  const hasActiveFilters = !!(filters.status || search.trim());

  // Load sites for the org picker in the dialog.
  const loadNewSites = useCallback(async (orgId: string) => {
    setNewSiteId('');
    setNewSites([]);
    if (!orgId) return;
    try {
      const sites = await fetchAllSites<Site>(`/orgs/sites?organizationId=${orgId}`);
      setNewSites(sites);
    } catch (err) {
      // 401 keeps its dedicated bail (the auth redirect owns it), as before.
      if (err instanceof ListFetchError && err.status === 401) return UNAUTHORIZED();
      handleActionError(err, t('quotes.page.errors.loadSites'));
    }
  }, [t]);

  const openCreate = useCallback(() => {
    // Locked embeds always target their own org; otherwise default to the
    // header's context when one is selected.
    const contextOrgId = lockedOrgId || useOrgStore.getState().currentOrgId || '';
    setNewOrgId(contextOrgId);
    setNewSiteId('');
    setNewSites([]);
    setNewSource(null);
    setNewTitle('');
    setCreateOpen(true);
    if (contextOrgId) void loadNewSites(contextOrgId);
  }, [loadNewSites, lockedOrgId]);

  // "c then q" from anywhere lands here with a create intent. Only the
  // standalone list answers it, not an org-record embed.
  useCreateIntent('quote', openCreate, canWrite && !lockedOrgId);

  const submitCreate = useCallback(async () => {
    if (creating || !newOrgId) return;
    setCreating(true);
    try {
      const result = await runAction<{ data: { id?: string; quote?: { id?: string } } }>({
        // A chosen source turns "create" into a clone: full content (blocks,
        // lines, images, deposit config, cover page) copied, retargeted to the
        // selected org. Site is intentionally not passed — the clone service
        // nulls the site on retarget, matching updateQuote's reassignment.
        request: () => newSource
          ? cloneQuote(newSource.id, { orgId: newOrgId, title: newTitle.trim() || undefined })
          : createQuote({ orgId: newOrgId, siteId: newSiteId || undefined, title: newTitle.trim() || undefined }),
        errorFallback: t('quotes.page.create.error'),
        successMessage: t('quotes.page.create.success'),
        onUnauthorized: UNAUTHORIZED,
      });
      setCreateOpen(false);
      const newId = result?.data?.quote?.id ?? result?.data?.id;
      if (newId) void navigateTo(`/billing/quotes/${newId}`);
      else refresh();
    } catch (err) {
      handleActionError(err, t('quotes.page.create.genericError'));
    } finally {
      setCreating(false);
    }
  }, [creating, newOrgId, newSiteId, newTitle, newSource, refresh, t]);

  // One-click same-org duplicate from the list row — the cheap template flow.
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  const duplicateQuote = useCallback(async (qt: Quote) => {
    if (duplicatingId) return;
    setDuplicatingId(qt.id);
    try {
      const result = await runAction<{ data: { id?: string; quote?: { id?: string } } }>({
        request: () => cloneQuote(qt.id, {}),
        errorFallback: t('quotes.page.duplicateError'),
        onUnauthorized: UNAUTHORIZED,
      });
      const newId = result?.data?.quote?.id ?? result?.data?.id;
      // Land in the new draft — the point of duplicating is to edit it now.
      if (newId) void navigateTo(`/billing/quotes/${newId}`);
      else refresh();
    } catch (err) {
      handleActionError(err, t('quotes.page.duplicateError'));
    } finally {
      setDuplicatingId(null);
    }
  }, [duplicatingId, refresh, t]);

  const toggleSort = (key: SortKey) =>
    setSort(sort?.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' });

  // ---- summary strip: the server's totals of the whole book ---------------
  const outForSignature = useMemo(() => amountsByCode(totals?.outForSignature), [totals]);

  // The quotes staged for a bulk send, resolved from the loaded list so the
  // confirm can show WHAT is about to go out (number, customer, amount) rather
  // than a blind count — bulk send is the page's highest-stakes action and the
  // single-send flow makes its recipient explicit; this is the bulk equivalent.
  const selectedQuotes = useMemo(
    () => rows.filter((q) => bulk.selectedIds.has(q.id)),
    [rows, bulk.selectedIds],
  );

  const runBulkQuotes = useCallback(
    async (path: string, verb: string) => {
      const ids = Array.from(bulk.selectedIds);
      if (ids.length === 0) return;
      if (ids.length > BULK_ID_LIMIT) {
        showToast({ type: 'warning', message: t('quotes.page.bulk.limit', { limit: BULK_ID_LIMIT }) });
        return;
      }
      setBulkBusy(true);
      try {
        const result = await runAction<{ data: { succeeded: number; skipped: number; failed: number; skippedReasons?: Record<string, number> } }>({
          request: () => fetchWithAuth(path, { method: 'POST', body: JSON.stringify({ ids }) }),
          errorFallback: t('quotes.page.bulk.failed', { verb }),
          onUnauthorized: UNAUTHORIZED,
        });
        const { succeeded, skipped, failed } = result.data;
        showToast(
          skipped + failed > 0
            ? { type: 'warning', message: t('quotes.page.bulk.partial', { succeeded, verb, skipped, failedText: failed ? t('quotes.page.bulk.failedSuffix', { failed }) : '' }) }
            : { type: 'success', message: t('quotes.page.bulk.success', { succeeded, verb }) }
        );
        bulk.clear();
        refresh();
      } catch (err) {
        handleActionError(err, t('quotes.page.bulk.failed', { verb }));
      } finally {
        setBulkBusy(false);
      }
    },
    [bulk, refresh, t],
  );

  if (forbidden) {
    return (
      <div className="space-y-5" data-testid="quotes-page">
        <AccessDenied message={t('quotes.page.accessDenied')} />
      </div>
    );
  }

  const headerActions = (
    <>
      {canWrite && (
        <button
          type="button"
          onClick={openCreate}
          data-testid="quotes-create-open"
          className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
        >
          {t('quotes.page.newQuote')}
        </button>
      )}
    </>
  );

  return (
    <div className="space-y-5" data-testid="quotes-page">
      {lockedOrgId ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">{t('quotes.page.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('quotes.page.subtitle')}</p>
          </div>
          <div className="flex items-center gap-2">{headerActions}</div>
        </div>
      ) : (
        <PageHeader title={t('quotes.page.title')} description={t('quotes.page.subtitle')} actions={headerActions} headingTestId="quotes-heading" />
      )}

      {/* Out-for-signature + drafts summary */}
      <StateRegion label={t('quotes.page.stats.outForSignature')} className="empty:hidden">
      {totals !== null && (totals.awaitingCount > 0 || totals.draftCount > 0) && (
        <div className="flex flex-wrap gap-3" data-testid="quotes-outstanding-strip">
          {totals.awaitingCount > 0 && (
            <StatCard
              label={t('quotes.page.stats.outForSignature')}
              value={formatByCurrency(outForSignature, totals.fallbackCurrencyCode)}
              hint={t('quotes.page.stats.awaiting', { count: totals.awaitingCount })}
              detail={<ApproximateMoneyLine byCurrency={outForSignature} testId="quotes-signature-approx" />}
              testId="quotes-signature-card"
            />
          )}
          {totals.draftCount > 0 && (
            <StatCard
              label={t('quotes.page.stats.drafts')}
              value={totals.draftCount}
              hint={t('quotes.page.stats.notYetSent')}
              onClick={() => applyFilter({ status: 'draft' })}
              active={filters.status === 'draft'}
              testId="quotes-drafts-card"
            />
          )}
        </div>
      )}
      {totalsFailed && (
        <TotalsUnavailableCard label={t('quotes.page.stats.outForSignature')} loading={totalsLoading} onRetry={reloadTotals} testIdPrefix="quotes" />
      )}
      </StateRegion>

      {/* Toolbar: search + filters */}
      <div className="flex flex-wrap items-end gap-2" data-testid="quotes-filters">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('quotes.page.filters.searchPlaceholder')}
          aria-label={t('quotes.page.filters.searchAria')}
          className="h-10 min-w-[12rem] flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          maxLength={SEARCH_MAX_LENGTH}
          data-testid="quotes-search"
        />
        <select
          value={filters.status}
          onChange={(e) => applyFilter({ status: e.target.value as Filters['status'] })}
          data-testid="quotes-filter-status"
          aria-label={t('quotes.page.filters.statusAria')}
          className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        >
          {STATUS_OPTION_VALUES.map((status) => (
            <option key={status} value={status}>{status === '' ? t('quotes.page.filters.allStatuses') : t(/* i18n-dynamic */ `quotes.status.${status}`)}</option>
          ))}
        </select>
      </div>

      {/* Table */}
      <div className="rounded-lg border bg-card shadow-xs">
        {loading && rows.length === 0 ? (
          <div className="divide-y" data-testid="quotes-loading">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="flex items-center gap-4 px-4 py-3.5">
                <div className="h-4 w-20 animate-pulse rounded bg-muted" />
                <div className="h-4 w-1/4 animate-pulse rounded bg-muted" />
                <div className="ml-auto h-4 w-24 animate-pulse rounded bg-muted" />
                <div className="h-5 w-16 animate-pulse rounded-full bg-muted" />
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="p-6 text-center text-sm text-destructive" data-testid="quotes-error">
            {error}
            <div>
              <button
                type="button"
                onClick={reload}
                className="mt-3 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted"
              >
                {t('quotes.page.tryAgain')}
              </button>
            </div>
          </div>
        ) : rows.length === 0 ? (
          hasActiveFilters ? (
            <div className="px-4 py-12 text-center" data-testid="quotes-filtered-empty">
              <p className="text-sm text-muted-foreground">{t('quotes.page.empty.filtered')}</p>
              <button
                type="button"
                onClick={clearFilters}
                data-testid="quotes-clear-filters"
                className="mt-3 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted"
              >
                {t('quotes.page.empty.clearFilters')}
              </button>
            </div>
          ) : (
            <div className="px-4 py-14 text-center" data-testid="quotes-empty">
              <h3 className="text-sm font-semibold">{t('quotes.page.empty.title')}</h3>
              <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
                {t('quotes.page.empty.description')}
              </p>
              {canWrite && (
                <button
                  type="button"
                  onClick={openCreate}
                  className="mt-4 inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
                  data-testid="quotes-empty-new"
                >
                  {t('quotes.page.newQuote')}
                </button>
              )}
            </div>
          )
        ) : (
          // The rows stay while a new sort or filter is read: the header that was clicked keeps the focus.
          <div className={`relative ${loading ? 'opacity-60' : ''}`} aria-busy={loading}>
            <div className="overflow-x-auto">
              <table className="w-full text-sm" data-testid="quotes-table">
                <thead>
                  <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <th className="w-8 px-3 py-3">
                      <input
                        type="checkbox"
                        aria-label={t('quotes.page.table.selectAll')}
                        data-testid="quotes-select-all"
                        checked={rows.length > 0 && rows.every((r) => bulk.has(r.id))}
                        onChange={(e) => (e.target.checked ? bulk.selectAll(rows.map((r) => r.id)) : bulk.clear())}
                      />
                    </th>
                    <th className="px-3 py-3 font-medium">{t('quotes.page.table.number')}</th>
                    {!lockedOrgId && <th className="px-3 py-3 font-medium">{t('common:labels.organization')}</th>}
                    <th className="px-3 py-3 font-medium">{t('common:labels.status')}</th>
                    <SortableTh label={t('quotes.page.table.total')} sortKey="total" activeSort={sort?.key} direction={sort?.dir ?? 'desc'} onSort={toggleSort} align="right" testId="quotes-sort-total" />
                    <SortableTh label={t('quotes.page.table.created')} sortKey="created" activeSort={sort?.key} direction={sort?.dir ?? 'desc'} onSort={toggleSort} testId="quotes-sort-created" />
                    <th className="px-1.5 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((qt) => (
                    <tr
                      key={qt.id}
                      onClick={() => void navigateTo(`/billing/quotes/${qt.id}`)}
                      data-testid={`quotes-row-${qt.id}`}
                      className="group/row cursor-pointer border-t transition hover:bg-muted/40"
                    >
                      <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={t('quotes.page.table.selectQuote', { quote: qt.quoteNumber ?? qt.id })}
                          data-testid={`quotes-select-${qt.id}`}
                          checked={bulk.has(qt.id)}
                          onChange={() => bulk.toggle(qt.id)}
                        />
                      </td>
                      <td className="px-3 py-3 font-medium">
                        <a
                          href={`/billing/quotes/${qt.id}`}
                          onClick={(e) => e.stopPropagation()}
                          data-testid={`quotes-row-link-${qt.id}`}
                          // Unnumbered drafts show an em-dash (the Status column
                          // already carries the "Draft" pill, so a DRAFT chip here
                          // was redundant). The dash is decorative — give the link
                          // an accessible name so it doesn't read as just "—".
                          aria-label={qt.quoteNumber ? undefined : t('quotes.page.table.draftQuote')}
                          className={ROW_LINK_CLASS}
                        >
                          {qt.quoteNumber ?? <span aria-hidden="true" className="text-muted-foreground">—</span>}
                        </a>
                        {qt.title?.trim() && (
                          <div className="mt-0.5 max-w-[18rem] truncate text-xs text-muted-foreground" data-testid={`quotes-title-${qt.id}`}>
                            {qt.title}
                          </div>
                        )}
                      </td>
                      {!lockedOrgId && <td className="px-3 py-3"><EntityLink kind="org" id={qt.orgId} name={orgName(qt.orgId)} tone="muted" /></td>}
                      <td className="px-3 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <StatusPill
                            role={STATUS_ROLES[qt.status].role}
                            label={t(/* i18n-dynamic */ `quotes.status.${qt.status}`)}
                            className={STATUS_ROLES[qt.status].className}
                            testId={`quotes-status-${qt.id}`}
                          />
                          {(() => {
                            const badge = quoteDepositBadge(qt, t);
                            if (!badge) return null;
                            return (
                              <span
                                className={`inline-flex rounded-full px-2 py-1 text-xs font-medium ${badge.className}`}
                                data-testid={`quotes-deposit-badge-${qt.id}`}
                              >
                                {badge.label}
                              </span>
                            );
                          })()}
                        </div>
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums">
                        {formatMoney(qt.total, qt.currencyCode)}
                        {/* The list payload carries only the first-period total; on
                            recurring quotes that differs from the due-on-acceptance
                            figure every other surface anchors, so qualify it. */}
                        {(Number(qt.monthlyRecurringTotal) > 0 || Number(qt.annualRecurringTotal) > 0) && (
                          <span className="text-xs text-muted-foreground"> /{t('quotes.page.table.firstPeriodSuffix')}</span>
                        )}
                      </td>
                      <td className="px-3 py-3 text-muted-foreground">{formatDate(qt.createdAt)}</td>
                      {/* Stays in view while a narrow window scrolls the other columns. */}
                      <td className="sticky right-0 bg-card px-1.5 py-3 text-right transition group-hover/row:bg-muted">
                        {canWrite && (
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); void duplicateQuote(qt); }}
                            disabled={duplicatingId === qt.id}
                            aria-label={t('quotes.page.duplicateAria', { quote: qt.quoteNumber ?? '' })}
                            title={t('quotes.page.duplicate')}
                            data-testid={`quotes-duplicate-${qt.id}`}
                            className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:w-11"
                          >
                            {duplicatingId === qt.id
                              ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                              : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ListShownFooter list={list} testIdPrefix="quotes" />
            <BulkActionBar
              count={bulk.size}
              onClear={bulk.clear}
              testIdPrefix="quotes"
              actions={[
                ...(can('quotes', 'send') ? [{ key: 'send', label: t('quotes.page.bulk.send'), disabled: bulkBusy, onClick: () => setSendOpen(true) }] : []),
                ...(can('quotes', 'write') ? [{ key: 'delete', label: t('quotes.page.bulk.deleteDrafts'), variant: 'destructive' as const, disabled: bulkBusy, onClick: () => setDeleteOpen(true) }] : []),
              ]}
            />
          </div>
        )}
      </div>

      <ConfirmDialog
        open={sendOpen}
        onClose={() => setSendOpen(false)}
        onConfirm={() => { setSendOpen(false); void runBulkQuotes('/quotes/bulk-send', t('quotes.page.bulk.sentVerb')); }}
        title={t('quotes.page.bulkSend.title')}
        message={t('quotes.page.bulkSend.message', { count: bulk.size })}
        variant="warning"
        confirmLabel={t('quotes.page.bulk.send')}
        confirmTestId="quotes-bulk-send-confirm"
      >
        {/* Reviewable manifest of what's about to go out — number, customer,
            amount per quote — so bulk send is never a blind count. */}
        <ul
          className="max-h-48 space-y-1 overflow-y-auto rounded-md border bg-muted/30 p-2 text-sm"
          data-testid="quotes-bulk-send-review"
        >
          {selectedQuotes.map((q) => (
            <li key={q.id} className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate">
                <span className="font-medium">{q.quoteNumber ?? t('quotes.page.bulkSend.unnumbered')}</span>
                <span className="text-muted-foreground"> · {orgName(q.orgId)}</span>
              </span>
              <span
                className={`shrink-0 tabular-nums ${Number(q.total) === 0 ? 'font-medium text-warning-foreground dark:text-warning' : 'text-muted-foreground'}`}
                title={Number(q.total) === 0
                  ? t('quotes.actions.sendConfirm.zeroTotalWarning', { zero: formatMoney(0, q.currencyCode) })
                  : undefined}
              >
                {formatMoney(q.total, q.currencyCode)}
                {(Number(q.monthlyRecurringTotal) > 0 || Number(q.annualRecurringTotal) > 0) && (
                  <span className="text-xs"> /{t('quotes.page.table.firstPeriodSuffix')}</span>
                )}
              </span>
            </li>
          ))}
        </ul>
        <p className="mt-2 text-xs text-muted-foreground">{t('quotes.page.bulkSend.recipients')}</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        onConfirm={() => { setDeleteOpen(false); void runBulkQuotes('/quotes/bulk-delete', t('quotes.page.bulk.deletedVerb')); }}
        title={t('quotes.page.bulkDelete.title')}
        message={t('quotes.page.bulkDelete.message', { count: bulk.size })}
        confirmLabel={t('quotes.page.bulk.deleteDrafts')}
        confirmTestId="quotes-bulk-delete-confirm"
      >
        {/* Same reviewable manifest as bulk send — both dialogs are destructive
            and deserve the same rigor. Non-draft rows in the selection are
            skipped server-side; the pill marks which rows will actually delete. */}
        <ul
          className="max-h-48 space-y-1 overflow-y-auto rounded-md border bg-muted/30 p-2 text-sm"
          data-testid="quotes-bulk-delete-review"
        >
          {selectedQuotes.map((q) => (
            <li key={q.id} className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate">
                <span className="font-medium">{q.quoteNumber ?? t('quotes.page.bulkSend.unnumbered')}</span>
                <span className="text-muted-foreground"> · {orgName(q.orgId)}</span>
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {q.status === 'draft'
                  ? <>{formatMoney(q.total, q.currencyCode)}{(Number(q.monthlyRecurringTotal) > 0 || Number(q.annualRecurringTotal) > 0) && <> /{t('quotes.page.table.firstPeriodSuffix')}</>}</>
                  : t('quotes.page.bulkDelete.skippedNotDraft')}
              </span>
            </li>
          ))}
        </ul>
      </ConfirmDialog>

      {/* New-quote dialog */}
      <Dialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title={t('quotes.page.create.title')}
        maxWidth="md"
        className="p-6"
      >
        <div className="space-y-4" data-testid="quotes-create-dialog">
          <div>
            <h2 className="text-lg font-semibold">{t('quotes.page.create.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('quotes.page.create.description')}
            </p>
          </div>

          <label className="flex flex-col gap-1 text-sm">
            {t('common:labels.organization')}
            <select
              value={newOrgId}
              onChange={(e) => { setNewOrgId(e.target.value); void loadNewSites(e.target.value); }}
              data-testid="quotes-create-org"
              disabled={!!lockedOrgId}
              className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
            >
              <option value="">{t('quotes.page.create.selectOrganization')}</option>
              {orgs.map((o) => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
          </label>
          <div className="flex flex-col gap-1 text-sm">
            <span aria-hidden="true">{t('quotes.page.create.startFrom')}</span>
            <QuoteSourcePicker value={newSource} onChange={setNewSource} orgId={lockedOrgId} orgName={orgName} />
          </div>
          <label className="flex flex-col gap-1 text-sm">
            {t('quotes.page.create.titleOptional')}
            <input
              type="text"
              value={newTitle}
              maxLength={200}
              placeholder={t('quotes.page.create.titlePlaceholder')}
              onChange={(e) => setNewTitle(e.target.value)}
              data-testid="quotes-create-title"
              className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t('quotes.page.create.siteOptional')}
            <select
              value={newSiteId}
              onChange={(e) => setNewSiteId(e.target.value)}
              data-testid="quotes-create-site"
              disabled={!newOrgId || newSites.length === 0 || newSource !== null}
              title={newSource ? t('quotes.page.create.siteClearedOnClone') : undefined}
              className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-50"
            >
              <option value="">{t('quotes.page.create.noSpecificSite')}</option>
              {newSites.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="button"
              onClick={() => void submitCreate()}
              disabled={!newOrgId || creating}
              data-testid="quotes-create-submit"
              className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:opacity-50"
            >
              {creating ? t('quotes.page.create.working') : t('quotes.page.create.submit')}
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

// re-exported for tests that need the error type
export { ActionError };

export default QuotesPage;
