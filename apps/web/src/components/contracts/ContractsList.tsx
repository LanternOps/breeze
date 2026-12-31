import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BULK_ID_LIMIT } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { ListFetchError } from '../../lib/fetchAllSites';
import { navigateTo } from '@/lib/navigation';
import '@/lib/i18n';
import { runAction, handleActionError } from '../../lib/runAction';
import { useHashState } from '@/lib/useHashState';
import {
  listContracts,
  listContractCurrencyMismatches,
  CONTRACT_STATUS_ROLES,
  type ContractStatus,
  type ContractSummary,
  type ContractCurrencyMismatchReport,
} from '../../lib/api/contracts';
import { formatMoney, formatDate, amountsByCode, formatByCurrency } from '../billing/invoiceTypes';
import { StatusPill } from '../billing/shared/StatusPill';
import { StatCard } from '../billing/shared/StatCard';
import { type BillingTotalsBase, type CurrencyAmount, useBillingTotals } from '../billing/shared/useBillingTotals';
import { TotalsUnavailableCard } from '../billing/shared/TotalsUnavailableCard';
import { StateRegion } from '../shared/states/StateRegion';
import { ListShownFooter } from '../billing/shared/ListShownFooter';
import { SEARCH_MAX_LENGTH, useDebouncedSearch, usePagedBillingList } from '../billing/shared/usePagedBillingList';
import { type ListSort, useRecordListAddress } from '../billing/shared/useRecordListAddress';
import { ApproximateMoneyLine } from '../billing/shared/ApproximateMoneyLine';
import { SortableTh } from '../billing/shared/SortableTh';
import { TableSkeleton } from '../billing/shared/TableSkeleton';
import { ROW_LINK_CLASS, writeHashFilters } from '../billing/shared/listChrome';
import { usePermissions } from '../../lib/permissions';
import { showToast } from '../shared/Toast';
import { useLegacyOrgIdHashNotice } from '@/hooks/useLegacyOrgIdHashNotice';
import { useBulkSelection } from '../billing/bulk/useBulkSelection';
import { BulkActionBar } from '../billing/bulk/BulkActionBar';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import AccessDenied from '../shared/AccessDenied';
import { EntityLink } from '../shared/EntityLink';
import { PageHeader } from '../shared/PageHeader';
import { ActionMenu } from '../shared/ActionMenu';
import { useStableT } from '@/lib/i18n/useStableT';
import HashLink from '@/components/shared/HashLink';

interface ContractTotals extends BillingTotalsBase {
  activeCount: number;
  excludedCount: number;
  monthlyRecurring: CurrencyAmount[];
}

interface Organization {
  id: string;
  name: string;
}

const STATUS_OPTIONS: { value: '' | ContractStatus; label: string }[] = [
  { value: '', label: 'contracts.contractsList.filters.allStatuses' },
  { value: 'draft', label: 'contracts.shared.status.draft' },
  { value: 'active', label: 'contracts.shared.status.active' },
  { value: 'paused', label: 'contracts.shared.status.paused' },
  { value: 'cancelled', label: 'contracts.shared.status.cancelled' },
  { value: 'expired', label: 'contracts.shared.status.expired' },
];

// ---- hash filter state (key=value&key=value) ----------------------------
// `orgId` exists solely for the lockedOrgId embed (an org detail page pinning
// its own contracts). The free-standing org filter is gone: the header
// switcher owns org scoping (fetchWithAuth injects the selected org), so the
// hash never reads or writes orgId — a deep-linked orgId would suppress that
// injection and silently disagree with the header.
interface Filters {
  orgId: string;
  status: '' | ContractStatus;
}
const EMPTY_FILTERS: Filters = { orgId: '', status: '' };

// Pure: takes the raw hash (leading `#` already stripped by useHashState, #2421).
function readFilters(hash: string): Filters {
  const params = new URLSearchParams(hash);
  const status = params.get('status') ?? '';
  return {
    orgId: '',
    status: (STATUS_OPTIONS.some((o) => o.value === status) ? status : '') as Filters['status'],
  };
}

function writeFilters(f: Filters): void {
  const params = new URLSearchParams();
  if (f.status) params.set('status', f.status);
  // Shared writer: clearing strips the fragment via replaceState so no bare '#'
  // is left dangling (quotes/invoices carried this fix; contracts now shares it).
  writeHashFilters(params);
}

// ---- sort (server-side) ----------------------------------------------------
const SORT_KEYS = ['name', 'org', 'status', 'estimate', 'start'] as const;
type SortKey = (typeof SORT_KEYS)[number];


const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

interface Props {
  /** When set (e.g. embedded in the org Contracts tab), the list is locked to
   *  this org: the org filter is hidden and the "New contract" CTA pre-selects
   *  it. Its filters are kept under their own names in the address, beside the
   *  host page's tab. */
  lockedOrgId?: string;
}

export function ContractsList({ lockedOrgId }: Props = {}) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const bulk = useBulkSelection();
  const [orgs, setOrgs] = useState<Organization[]>([]);
  // SSR-safe hash adoption + hashchange subscription live in the hook (#2421).
  // When locked to an org (embedded in a hash-routed tab) this reads
  // nothing: useRecordListAddress below keeps the filters under their own names.
  // An empty hash parses to undefined (not a fresh EMPTY_FILTERS object) so the
  // no-deep-link case keeps the default reference and never refetches.
  const [ownFilters, setOwnFilters] = useHashState<Filters>(
    EMPTY_FILTERS,
    (h) => (lockedOrgId || !h ? undefined : readFilters(h)),
  );
  // Surface (and strip) a leftover `#orgId=` from a pre-header-scoping bookmark
  // — but NOT in the locked embed, where `#orgId=` is the host's own pin.
  useLegacyOrgIdHashNotice(t('common:layout.org.legacyFilterNotice'), !lockedOrgId);
  const [ownSearch, setOwnSearch] = useState('');
  const [ownSort, setOwnSort] = useState<ListSort<SortKey> | null>(null);
  // Inside an organization's record these are in the address too, under their own names.
  const kept = useRecordListAddress('contracts', SORT_KEYS);
  const setKeptFilters = kept.setFilters;
  const filters = useMemo(
    () => (lockedOrgId ? { ...readFilters(kept.filters), orgId: lockedOrgId } : ownFilters),
    [lockedOrgId, kept.filters, ownFilters],
  );
  const [search, setSearch] = lockedOrgId ? [kept.search, kept.setSearch] : [ownSearch, setOwnSearch];
  const [sort, setSort] = lockedOrgId ? [kept.sort, kept.setSort] : [ownSort, setOwnSort];
  const searchQuery = useDebouncedSearch(search);
  // Filters, search and sort all run on the server, over every contract.
  const request = useCallback((page: { cursor?: string; includeTotal?: boolean }) => listContracts({
    orgId: filters.orgId || undefined, status: filters.status || undefined,
    search: searchQuery, sort: sort?.key, dir: sort?.dir, ...page,
  }), [filters.orgId, filters.status, searchQuery, sort]);
  const list = usePagedBillingList<ContractSummary>({
    request, loadError: t('contracts.contractsList.errors.loadContracts'), onUnauthorized: UNAUTHORIZED, onReplaced: bulk.clear,
  });
  // A 403 is a permission denial, not a load failure: it renders the
  // access-denied state rather than the retryable error.
  const { rows, loading, error, forbidden, reload } = list;
  const { totals, failed: totalsFailed, loading: totalsLoading, reload: reloadTotals } = useBillingTotals<ContractTotals>('contracts', filters.orgId || undefined);
  // After a change: the rows and the totals above them.
  const refresh = useCallback(() => { reload(); reloadTotals(); }, [reload, reloadTotals]);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);

  const orgName = useCallback(
    (id: string) => orgs.find((o) => o.id === id)?.name ?? id.slice(0, 8),
    [orgs],
  );

  const loadOrgs = useCallback(async () => {
    try {
      setOrgs(await fetchAllOrganizationsFrom<Organization>('/orgs/organizations'));
    } catch (err) {
      if (err instanceof ListFetchError && err.status === 401) return UNAUTHORIZED();
      handleActionError(err, stableT('contracts.contractsList.errors.loadOrganizations'));
    }
  }, [stableT]);

  useEffect(() => { void loadOrgs(); }, [loadOrgs]);

  // Clear bulk selection when the filters or the search change (and when other rows
  // land: onReplaced above), so rows no longer on screen are never acted on.
  useEffect(() => {
    bulk.clear();
  }, [filters.orgId, filters.status, search, bulk.clear]);

  const applyFilter = useCallback((patch: Partial<Filters>) => {
    if (lockedOrgId) return setKeptFilters({ ...filters, ...patch });
    setOwnFilters((prev) => {
      const next = { ...prev, ...patch };
      writeFilters(next);
      return next;
    });
  }, [lockedOrgId, filters, setKeptFilters, setOwnFilters]);

  const newContractHref = lockedOrgId ? `/contracts/new#orgId=${lockedOrgId}` : '/contracts/new';

  // A fresh column sorts ASCending first (A→Z / oldest / smallest), then toggles.
  // This is intentionally the opposite of the quotes/invoices lists (which open
  // DESC-first): those lead with money/recency where "biggest/newest first" is
  // the useful default, whereas contracts lead with a name column where A→Z reads
  // more naturally.
  const toggleSort = (key: SortKey) =>
    setSort(sort?.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' });

  // Only DRAFT contracts can be bulk-deleted, so the action is offered only when
  // the selection actually contains one — otherwise it's a confusing no-op.
  const selectedDraftCount = useMemo(
    () => rows.filter((c) => c.status === 'draft' && bulk.selectedIds.has(c.id)).length,
    [rows, bulk.selectedIds],
  );

  // Distinguishes a filtered-empty result (offer "clear filters") from a genuine
  // first-run empty state (offer "create your first contract").
  const hasActiveFilters = Boolean(search.trim()) || Boolean(filters.status);

  // ---- monthly recurring: the server's totals of the whole book -----------
  const monthlyRecurring = useMemo(() => amountsByCode(totals?.monthlyRecurring), [totals]);

  const runBulkContracts = useCallback(
    async (path: string, verb: string) => {
      const ids = Array.from(bulk.selectedIds);
      if (ids.length === 0) return;
      if (ids.length > BULK_ID_LIMIT) {
        showToast({ type: 'warning', message: t('contracts.contractsList.toast.bulkLimit', { limit: BULK_ID_LIMIT }) });
        return;
      }
      setBulkBusy(true);
      try {
        const result = await runAction<{ data: { succeeded: number; skipped: number; failed: number; skippedReasons?: Record<string, number> } }>({
          request: () => fetchWithAuth(path, { method: 'POST', body: JSON.stringify({ ids }) }),
          errorFallback: t('contracts.contractsList.toast.bulkFailed', { verb }),
          onUnauthorized: UNAUTHORIZED,
        });
        const { succeeded, skipped, failed } = result.data;
        showToast(
          skipped + failed > 0
            ? {
                type: 'warning',
                message: t('contracts.contractsList.toast.bulkPartial', {
                  succeeded,
                  verb,
                  skipped,
                  failedText: failed ? t('contracts.contractsList.toast.failedSuffix', { failed }) : '',
                }),
              }
            : { type: 'success', message: t('contracts.contractsList.toast.bulkSuccess', { succeeded, verb }) }
        );
        bulk.clear();
        refresh();
      } catch (err) {
        handleActionError(err, t('contracts.contractsList.toast.bulkFailed', { verb }));
      } finally {
        setBulkBusy(false);
      }
    },
    [bulk, refresh, t],
  );

  // Spec §6: the currency-mismatch report stops being a tab and becomes a banner
  // here. The report endpoint is cursor-paged with no total, so the banner asks
  // for one page and says "50+" when there is a next cursor rather than
  // inventing a number. A failed probe renders nothing — this is an affordance,
  // not data. Skipped inside the org-record embed, where `#tab=…` means nothing.
  const [mismatches, setMismatches] = useState<{ count: number; more: boolean } | null>(null);
  useEffect(() => {
    if (lockedOrgId) return;
    let cancelled = false;
    // try/catch around the whole body: a synchronously-throwing (or stubbed)
    // client must not produce an unhandled rejection from a decorative probe.
    void (async () => {
      try {
        const res = await listContractCurrencyMismatches({ limit: 50 });
        if (!res?.ok) return;
        const body = (await res.json().catch(() => null)) as { data?: ContractCurrencyMismatchReport } | null;
        // `items` is optional-chained too: a partial payload must not throw.
        const items = body?.data?.items;
        if (!cancelled && items?.length) {
          setMismatches({ count: items.length, more: body?.data?.nextCursor != null });
        }
      } catch {
        // no banner; this is an affordance, not data
      }
    })();
    return () => { cancelled = true; };
  }, [lockedOrgId]);

  if (forbidden) {
    return (
      <div className="space-y-6" data-testid="contracts-page">
        <AccessDenied message={t('contracts.contractsList.accessDenied')} />
      </div>
    );
  }

  const headerActions = (
    <>
      {can('contracts', 'write') && (
        <a
          href={newContractHref}
          data-testid="new-contract-btn"
          className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          {t('contracts.contractsList.newContract')}
        </a>
      )}
      {/* Inside an organization's record the host owns the hash that opens the report. */}
      {!lockedOrgId && (
        <ActionMenu
          label={t('common:recordPage.moreActions')}
          testId="contracts-menu"
          items={[{
            id: 'currency-mismatches',
            label: t('contracts.currencyMismatches.title'),
            testId: 'contracts-menu-currency-mismatches',
            onSelect: () => { window.location.hash = 'tab=currency-mismatches'; },
          }]}
        />
      )}
    </>
  );

  return (
    <div className="space-y-6" data-testid="contracts-page">
      {lockedOrgId ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">{t('contracts.contractsList.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('contracts.contractsList.description')}</p>
          </div>
          <div className="flex items-center gap-2">{headerActions}</div>
        </div>
      ) : (
        <PageHeader title={t('contracts.contractsList.title')} description={t('contracts.contractsList.description')} actions={headerActions} headingTestId="contracts-heading" />
      )}

      {mismatches && (
        <div className="flex items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
             data-testid="contracts-currency-mismatch-banner">
          <span>
            {mismatches.more
              ? t('contracts.contractsList.currencyBanner.countPlus', { count: mismatches.count })
              : t('contracts.contractsList.currencyBanner.count', { count: mismatches.count })}
          </span>
          {/* A plain hash link is enough: ContractsTabs' useHashState already
              subscribes to hashchange, so this swaps the view with no navigation. */}
          <HashLink hash="tab=currency-mismatches" data-testid="contracts-currency-mismatch-open"
             className="font-medium text-primary hover:underline">
            {t('contracts.contractsList.currencyBanner.review')}
          </HashLink>
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-end gap-3" data-testid="contracts-filters">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('contracts.contractsList.filters.searchPlaceholder')}
          aria-label={t('contracts.contractsList.filters.searchAria')}
          maxLength={SEARCH_MAX_LENGTH}
          data-testid="contracts-search"
          className="h-10 min-w-[12rem] flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t('common:labels.status')}
          <select
            value={filters.status}
            onChange={(e) => applyFilter({ status: e.target.value as Filters['status'] })}
            data-testid="contracts-filter-status"
            className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            {STATUS_OPTIONS.map((s) => (
              <option key={s.value} value={s.value}>{t(/* i18n-dynamic */ s.label)}</option>
            ))}
          </select>
        </label>
      </div>

      {/* Estimated monthly recurring */}
      <StateRegion label={t('contracts.contractsList.stats.estimatedMonthlyRecurring')} className="empty:hidden">
      {totals !== null && totals.totalCount > 0 && (
        <StatCard
          label={t('contracts.contractsList.stats.estimatedMonthlyRecurring')}
          value={(
            <span className="flex flex-wrap items-baseline gap-x-2">
              <span>{formatByCurrency(monthlyRecurring, totals.fallbackCurrencyCode)}</span>
              {totals.excludedCount > 0 && (
                <span className="text-xs font-normal text-muted-foreground" data-testid="contracts-summary-excluded">
                  {t('contracts.list.estimateExcluded', { count: totals.excludedCount })}
                </span>
              )}
            </span>
          )}
          hint={t('contracts.contractsList.stats.activeContractCount', { count: totals.activeCount })}
          detail={<ApproximateMoneyLine byCurrency={monthlyRecurring} testId="contracts-mrr-approx" />}
          className="inline-flex flex-col"
          testId="contracts-mrr-strip"
        />
      )}
      {totalsFailed && (
        <TotalsUnavailableCard label={t('contracts.contractsList.stats.estimatedMonthlyRecurring')} loading={totalsLoading} onRetry={reloadTotals} testIdPrefix="contracts" />
      )}
      </StateRegion>

      {/* Table */}
      <div className="rounded-lg border bg-card shadow-xs">
        {loading && rows.length === 0 ? (
          <TableSkeleton cols={lockedOrgId ? 6 : 7} />
        ) : error ? (
          <div className="p-6 text-center text-sm text-destructive" data-testid="contracts-error">
            {error}
            <div>
              <button
                type="button"
                onClick={reload}
                className="mt-3 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted"
              >
                {t('contracts.contractsList.actions.tryAgain')}
              </button>
            </div>
          </div>
        ) : rows.length === 0 ? (
          hasActiveFilters ? (
            <div className="px-4 py-12 text-center" data-testid="contracts-empty">
              <p className="text-sm text-muted-foreground">{t('contracts.contractsList.empty.noMatches')}</p>
              <button
                type="button"
                onClick={() => { setSearch(''); applyFilter({ status: '' }); }}
                data-testid="contracts-clear-filters"
                className="mt-3 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted"
              >
                {t('contracts.contractsList.actions.clearFilters')}
              </button>
            </div>
          ) : (
            <div className="px-6 py-14 text-center" data-testid="contracts-empty">
              <h3 className="text-sm font-semibold">{t('contracts.contractsList.empty.title')}</h3>
              <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
                {t('contracts.contractsList.empty.description')}
              </p>
              {can('contracts', 'write') && (
                <a
                  href={newContractHref}
                  data-testid="contracts-empty-cta"
                  className="mt-4 inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
                >
                  {t('contracts.contractsList.empty.createFirst')}
                </a>
              )}
            </div>
          )
        ) : (
          // The rows stay while a new sort or filter is read: the header that was clicked keeps the focus.
          <div className={`relative ${loading ? 'opacity-60' : ''}`} aria-busy={loading}>
            {/* BulkActionBar is an in-flow `sticky bottom-0` element (last child),
                so it reserves its own layout space and never occludes the last
                row — no bottom-padding hack is needed here. */}
            <div className="overflow-x-auto">
              <table className="w-full text-sm" data-testid="contracts-list">
                <thead>
                  <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <th className="w-8 px-3 py-3">
                      <input
                        type="checkbox"
                        aria-label={t('contracts.contractsList.table.selectAllAria')}
                        data-testid="contracts-select-all"
                        checked={rows.length > 0 && rows.every((r) => bulk.has(r.id))}
                        onChange={(e) => (e.target.checked ? bulk.selectAll(rows.map((r) => r.id)) : bulk.clear())}
                      />
                    </th>
                    <SortableTh label={t('common:labels.name')} sortKey="name" activeSort={sort?.key} direction={sort?.dir ?? 'asc'} onSort={toggleSort} testId="contracts-sort-name" />
                    {!lockedOrgId && (
                      <SortableTh label={t('common:labels.organization')} sortKey="org" activeSort={sort?.key} direction={sort?.dir ?? 'asc'} onSort={toggleSort} testId="contracts-sort-org" />
                    )}
                    <SortableTh label={t('common:labels.status')} sortKey="status" activeSort={sort?.key} direction={sort?.dir ?? 'asc'} onSort={toggleSort} testId="contracts-sort-status" />
                    <SortableTh label={t('contracts.contractsList.table.startDate')} sortKey="start" activeSort={sort?.key} direction={sort?.dir ?? 'asc'} onSort={toggleSort} testId="contracts-sort-start" />
                    <th className="px-3 py-3 font-medium">{t('contracts.contractsList.table.cadence')}</th>
                    <th className="px-3 py-3 font-medium">{t('contracts.contractsList.table.nextBill')}</th>
                    <SortableTh label={t('contracts.contractsList.table.estimatedPerPeriod')} sortKey="estimate" activeSort={sort?.key} direction={sort?.dir ?? 'asc'} onSort={toggleSort} align="right" testId="contracts-sort-estimate" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((ctr) => (
                    <tr
                      key={ctr.id}
                      onClick={() => void navigateTo(`/contracts/${ctr.id}`)}
                      data-testid={`contract-row-${ctr.id}`}
                      className="cursor-pointer border-t transition hover:bg-muted/40"
                    >
                      <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={t('contracts.contractsList.table.selectContractAria', { name: ctr.name })}
                          data-testid={`contract-select-${ctr.id}`}
                          checked={bulk.has(ctr.id)}
                          onChange={() => bulk.toggle(ctr.id)}
                        />
                      </td>
                      <td className="px-3 py-3 font-medium">
                        <a
                          href={`/contracts/${ctr.id}`}
                          onClick={(e) => e.stopPropagation()}
                          data-testid={`contract-row-link-${ctr.id}`}
                          className={ROW_LINK_CLASS}
                        >
                          {ctr.name}
                        </a>
                        {/* #10361: a draft a quote accept created bills nothing until
                            someone activates it — mark it so it cannot pass for a
                            hand-started draft. Only drafts: once live, it is no
                            longer pending. */}
                        {ctr.status === 'draft' && ctr.sourceQuote && (
                          <a
                            href={`/billing/quotes/${ctr.sourceQuote.id}`}
                            onClick={(e) => e.stopPropagation()}
                            data-testid={`contract-from-quote-${ctr.id}`}
                            className="ml-2 inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 align-middle text-xs font-normal text-primary hover:bg-primary/20"
                          >
                            {ctr.sourceQuote.quoteNumber
                              ? t('contracts.contractsList.fromQuoteReady', { number: ctr.sourceQuote.quoteNumber })
                              : t('contracts.contractsList.fromQuoteReadyUnnumbered')}
                          </a>
                        )}
                      </td>
                      {!lockedOrgId && <td className="px-3 py-3"><EntityLink kind="org" id={ctr.orgId} name={orgName(ctr.orgId)} tone="muted" /></td>}
                      <td className="px-3 py-3">
                        <StatusPill
                          role={CONTRACT_STATUS_ROLES[ctr.status].role}
                          label={t(/* i18n-dynamic */ `contracts.shared.status.${ctr.status}`)}
                          className={CONTRACT_STATUS_ROLES[ctr.status].className}
                          testId={`contract-status-${ctr.id}`}
                        />
                      </td>
                      <td className="px-3 py-3">{formatDate(ctr.startDate)}</td>
                      <td className="px-3 py-3">
                        {ctr.intervalMonths === 1
                          ? t('contracts.shared.cadence.monthly')
                          : ctr.intervalMonths === 3
                            ? t('contracts.shared.cadence.quarterly')
                            : ctr.intervalMonths === 12
                              ? t('contracts.shared.cadence.annual')
                              : t('contracts.shared.cadence.custom', { count: ctr.intervalMonths })}
                      </td>
                      <td className="px-3 py-3">{formatDate(ctr.nextBillingAt)}</td>
                      <td
                        className="px-3 py-3 text-right tabular-nums"
                        data-testid={`contract-estimate-${ctr.id}`}
                        title={ctr.estimateError ? t('contracts.list.estimateUnavailable') : undefined}
                      >
                        {ctr.estimatedPeriodValue != null ? formatMoney(ctr.estimatedPeriodValue, ctr.currencyCode) : '—'}
                        {ctr.estimateError && (
                          <span className="sr-only">{t('contracts.list.estimateUnavailable')}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ListShownFooter list={list} testIdPrefix="contracts" />
            <BulkActionBar
              count={bulk.size}
              onClear={bulk.clear}
              testIdPrefix="contracts"
              actions={[
                ...(can('contracts', 'manage') ? [{ key: 'cancel', label: t('contracts.contractsList.cancelConfirm.confirm'), variant: 'destructive' as const, disabled: bulkBusy, onClick: () => setCancelOpen(true) }] : []),
                ...(can('contracts', 'write') && selectedDraftCount > 0 ? [{ key: 'delete', label: t('contracts.contractsList.bulk.deleteDrafts', { count: selectedDraftCount }), variant: 'destructive' as const, disabled: bulkBusy, onClick: () => setDeleteOpen(true) }] : []),
              ]}
            />
          </div>
        )}
      </div>

      <ConfirmDialog
        open={cancelOpen}
        onClose={() => setCancelOpen(false)}
        onConfirm={() => { setCancelOpen(false); void runBulkContracts('/contracts/bulk-cancel', t('contracts.contractsList.toast.cancelledVerb')); }}
        title={t('contracts.contractsList.cancelConfirm.title')}
        message={t('contracts.contractsList.cancelConfirm.message', { count: bulk.size })}
        confirmLabel={t('contracts.contractsList.cancelConfirm.confirm')}
        confirmTestId="contracts-bulk-cancel-confirm"
      />

      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        onConfirm={() => { setDeleteOpen(false); void runBulkContracts('/contracts/bulk-delete', t('contracts.contractsList.toast.deletedVerb')); }}
        title={t('contracts.contractsList.deleteConfirm.title')}
        message={t('contracts.contractsList.deleteConfirm.message', {
          count: selectedDraftCount,
          untouched: bulk.size > selectedDraftCount ? t('contracts.contractsList.deleteConfirm.untouchedSuffix') : '',
        })}
        confirmLabel={t('contracts.contractsList.deleteConfirm.confirm')}
        confirmTestId="contracts-bulk-delete-confirm"
      />
    </div>
  );
}

export default ContractsList;
