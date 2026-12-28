import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllSites, ListFetchError } from '@/lib/fetchAllSites';
import { fetchAllOrganizationsFrom } from '@/lib/fetchAllOrganizations';
import { useOrgStore } from '../../stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { runAction, handleActionError, ActionError } from '../../lib/runAction';
import { reportActionError } from '../../lib/reportActionError';
import { isUnknownOutcome, requireApiAnswer } from '../../lib/unknownOutcome';
import { useHashState } from '@/lib/useHashState';
import { usePermissions } from '../../lib/permissions';
import { useJwtClaims } from '../../lib/authScope';
import { Dialog } from '../shared/Dialog';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { useLegacyOrgIdHashNotice } from '@/hooks/useLegacyOrgIdHashNotice';
import { useBulkSelection } from './bulk/useBulkSelection';
import BillablesExportCard from './BillablesExportCard';
import { BulkActionBar } from './bulk/BulkActionBar';
import { SortableTh } from './shared/SortableTh';
import { ApproximateMoneyLine } from './shared/ApproximateMoneyLine';
import { DataCard, CardField } from '../shared/ResponsiveTable';
import AccessDenied from '../shared/AccessDenied';
import { EntityLink } from '../shared/EntityLink';
import { PageHeader } from '../shared/PageHeader';
import {
  type InvoiceStatus,
  type InvoiceSummary,
  STATUS_ROLES,
  formatDate,
  formatMoney,
  amountsByCode,
  formatByCurrency,
} from './invoiceTypes';
import { StatusPill } from './shared/StatusPill';
import { StatCard } from './shared/StatCard';
import { type BillingTotalsBase, type CurrencyAmount, useBillingTotals } from './shared/useBillingTotals';
import { TotalsUnavailableCard } from './shared/TotalsUnavailableCard';
import { StateRegion } from '../shared/states/StateRegion';
import { ListShownFooter } from './shared/ListShownFooter';
import { SEARCH_MAX_LENGTH, useDebouncedSearch, usePagedBillingList } from './shared/usePagedBillingList';
import { type ListSort, useRecordListAddress } from './shared/useRecordListAddress';
import { appendBillingListParams } from '../../lib/api/billingList';
import { ROW_LINK_CLASS, writeHashFilters } from './shared/listChrome';
import { INVOICE_STATUSES, BULK_ID_LIMIT } from '@breeze/shared';
import { currencyLabel, currencyOptions } from '../../lib/currencies';
import { useStableT } from '@/lib/i18n/useStableT';
import { ACCOUNTING_PROVIDER_NAMES, accountingPath, useActivePushProvider } from '../../lib/accountingProviders';
import { useCreateIntent } from '../../lib/keyboard/createIntent';
import { localDateInputValue } from '../../lib/localDate';
import { MissingValue } from '../shared/states/MissingValue';

interface Organization {
  id: string;
  name: string;
}
interface Site {
  id: string;
  name: string;
}

const STATUS_OPTION_VALUES: ('' | InvoiceStatus)[] = ['', ...INVOICE_STATUSES];

/** Mirrors the API's BlockedCurrencySummary (invoiceService.ts, #3776). */
interface BlockedCurrencyGroup { currencyCode: string; count: number; amount: string }
interface HeldForHourBlock { count: number; hours: number }
interface AssembleResult {
  data: { id?: string; invoice?: { id?: string }; blockedByCurrency?: BlockedCurrencyGroup[]; heldForHourBlock?: HeldForHourBlock };
}

const SORT_KEYS = ['issued', 'due', 'total', 'balance'] as const;
type SortKey = (typeof SORT_KEYS)[number];

// ---- hash filter state (key=value&key=value) ----------------------------
// Org scoping deliberately absent: the header switcher owns it (fetchWithAuth
// injects the selected org), and a page-local orgId — typed or deep-linked —
// would suppress that injection and silently disagree with the header.
interface Filters {
  status: '' | InvoiceStatus;
  from: string;
  to: string;
}
const EMPTY_FILTERS: Filters = { status: '', from: '', to: '' };

// Pure: takes the raw hash (leading `#` already stripped by useHashState, #2421).
function readFilters(hash: string): Filters {
  const params = new URLSearchParams(hash);
  const status = params.get('status') ?? '';
  return {
    status: (STATUS_OPTION_VALUES.some((value) => value === status) ? status : '') as Filters['status'],
    from: params.get('from') ?? '',
    to: params.get('to') ?? '',
  };
}

function writeFilters(f: Filters): void {
  const params = new URLSearchParams();
  if (f.status) params.set('status', f.status);
  if (f.from) params.set('from', f.from);
  if (f.to) params.set('to', f.to);
  writeHashFilters(params);
}

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });
interface InvoiceTotals extends BillingTotalsBase {
  openCount: number;
  overdueCount: number;
  draftCount: number;
  outstanding: CurrencyAmount[];
}

const num = (s: string | null | undefined) => { const n = Number(s); return Number.isFinite(n) ? n : 0; };
const cents = (s: string | null | undefined) => Math.round(num(s) * 100);

// Deposit list-badge state (mirrors the portal invoice list): 'unpaid' while
// amountPaid < depositDue, 'paid' once met, null when the invoice carries no
// deposit (no badge, zero visual change). Compared in cents.
function invoiceDepositBadge(inv: InvoiceSummary): 'unpaid' | 'paid' | null {
  if (inv.depositDue == null) return null;
  return cents(inv.amountPaid) < cents(inv.depositDue) ? 'unpaid' : 'paid';
}

export interface InvoicesPageProps {
  /** When set (e.g. embedded in the org record's Contracts & Billing tab), the
   *  list is locked to this org: the org column is hidden, the "New invoice"
   *  dialog pre-selects it and disables the org picker, and the
   *  filters are kept under their own names in the address, beside the host
   *  page's tab — follows the same `lockedOrgId` contract as
   *  `ContractsList` (the two dialogs differ in shape: a plain link there vs.
   *  an inline picker here). */
  lockedOrgId?: string;
}

export function InvoicesPage({ lockedOrgId }: InvoicesPageProps = {}) {
  const { t, i18n } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  // POST /accounting/:provider/invoices/push-bulk is `requireScope('partner',
  // 'system')`, so an organization-scoped session can only ever get a 403 —
  // hide the action rather than offer a guaranteed failure. The reactive hook
  // (not the one-shot `getJwtClaims()`) because this decision is rendered:
  // captured at mount, a cold load would freeze the empty-store answer (#4010).
  // While the scope is `unresolved` the action stays visible — unknown is not
  // denied, and falling through to the server is the correct default there.
  const claims = useJwtClaims();
  const isOrgScoped = claims.status === 'resolved' && claims.claims.scope === 'organization';
  // The bulk push also needs somewhere to go: the partner's active accounting
  // connection, iff its provider can push invoices (Xero W01). With none the
  // action used to enqueue jobs the worker then dropped, so it is hidden. The
  // route requires accounting:manage too, so without it there is no point asking.
  const canOfferBulkPush = can('invoices', 'write') && can('accounting', 'manage') && !isOrgScoped;
  const pushProvider = useActivePushProvider(canOfferBulkPush);
  const bulk = useBulkSelection();
  const [orgs, setOrgs] = useState<Organization[]>([]);
  // SSR-safe hash adoption + hashchange subscription live in the hook (#2421).
  // An empty hash parses to undefined (not a fresh EMPTY_FILTERS object) so the
  // no-deep-link case keeps the default reference and never refetches. When
  // locked to an org (embedded in a hash-routed host tab) this reads
  // nothing: useRecordListAddress below keeps the filters under their own names.
  const [ownFilters, setOwnFilters] = useHashState<Filters>(
    EMPTY_FILTERS,
    (h) => (lockedOrgId || !h ? undefined : readFilters(h)),
  );
  // Surface (and strip) a leftover `#orgId=` from a pre-header-scoping bookmark
  // so it doesn't silently widen the invoice view to every org — but NOT in the
  // locked embed, where `#orgId=` (if present at all) is the host's own pin.
  useLegacyOrgIdHashNotice(t('common:layout.org.legacyFilterNotice'), !lockedOrgId);
  const [ownSearch, setOwnSearch] = useState('');
  const [ownSort, setOwnSort] = useState<ListSort<SortKey> | null>(null);
  // Inside an organization's record these are in the address too, under their own names.
  const kept = useRecordListAddress('invoices', SORT_KEYS);
  const setKeptFilters = kept.setFilters;
  const filters = useMemo(
    () => (lockedOrgId ? readFilters(kept.filters) : ownFilters),
    [lockedOrgId, kept.filters, ownFilters],
  );
  const [search, setSearch] = lockedOrgId ? [kept.search, kept.setSearch] : [ownSearch, setOwnSearch];
  const [sort, setSort] = lockedOrgId ? [kept.sort, kept.setSort] : [ownSort, setOwnSort];
  const searchQuery = useDebouncedSearch(search);
  // Filters, search and sort all run on the server, over every invoice.
  const request = useCallback((page: { cursor?: string; includeTotal?: boolean }) => {
    const params = new URLSearchParams();
    if (filters.status) params.set('status', filters.status);
    if (filters.from) params.set('from', filters.from);
    if (filters.to) params.set('to', filters.to);
    if (lockedOrgId) params.set('orgId', lockedOrgId);
    appendBillingListParams(params, { search: searchQuery, sort: sort?.key, dir: sort?.dir, ...page });
    return fetchWithAuth(`/invoices?${params.toString()}`);
  }, [filters.status, filters.from, filters.to, lockedOrgId, searchQuery, sort]);
  const list = usePagedBillingList<InvoiceSummary>({
    request, loadError: t('invoicesPage.errors.loadInvoices'), onUnauthorized: UNAUTHORIZED, onReplaced: bulk.clear,
  });
  // A 403 is a permission denial, not a load failure: it renders the
  // access-denied state rather than the retryable error.
  const { rows, loading, error, forbidden, reload } = list;
  const { totals, failed: totalsFailed, loading: totalsLoading, reload: reloadTotals } = useBillingTotals<InvoiceTotals>('invoices', lockedOrgId);
  // After a change: the rows and the totals above them.
  const refresh = useCallback(() => { reload(); reloadTotals(); }, [reload, reloadTotals]);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  // The invoices that the Issue question counts; the request takes these.
  const [issueAskedFor, setIssueAskedFor] = useState<string[] | null>(null);

  // Bulk void dialog state
  const [voidOpen, setVoidOpen] = useState(false);
  const [voidReason, setVoidReason] = useState('');

  // New-invoice dialog state
  const [assembleOpen, setAssembleOpen] = useState(false);
  // Billables export dialog state (M5) — moved here from Ticketing settings.
  const [exportOpen, setExportOpen] = useState(false);
  const [mode, setMode] = useState<'assemble' | 'blank'>('assemble');
  const [assembleOrgId, setAssembleOrgId] = useState('');
  const [assembleSiteId, setAssembleSiteId] = useState('');
  const [assembleFrom, setAssembleFrom] = useState('');
  const [assembleTo, setAssembleTo] = useState('');
  const [assembleSites, setAssembleSites] = useState<Site[]>([]);
  const [assembling, setAssembling] = useState(false);
  // Multi-currency (#3776): '' = the organization's current currency. Set
  // explicitly to assemble a draft in an OLD currency — the only way rows
  // stamped before an org currency change can ever be billed (no conversion).
  const [assembleCurrency, setAssembleCurrency] = useState('');
  // Groups the API refused to assemble (409 ALL_BLOCKED_BY_CURRENCY); each
  // becomes an "assemble in <code>" shortcut. Cleared on every submit.
  const [blockedGroups, setBlockedGroups] = useState<BlockedCurrencyGroup[]>([]);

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
      handleActionError(err, stableT('invoicesPage.errors.loadOrganizations'));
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
  }, [filters.status, filters.from, filters.to, search, bulk.clear]);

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

  // Load sites for the org picker in the dialog.
  const loadAssembleSites = useCallback(async (orgId: string) => {
    setAssembleSiteId('');
    setAssembleSites([]);
    if (!orgId) return;
    try {
      const sites = await fetchAllSites<Site>(`/orgs/sites?organizationId=${orgId}`);
      setAssembleSites(sites);
    } catch (err) {
      // 401 keeps its dedicated bail (the auth redirect owns it), as before.
      if (err instanceof ListFetchError && err.status === 401) return UNAUTHORIZED();
      handleActionError(err, t('invoicesPage.errors.loadSites'));
    }
  }, [t]);

  const openAssemble = useCallback(() => {
    setMode('assemble');
    // Locked embeds always target their own org; otherwise default to the
    // header's context when one is selected.
    const contextOrgId = lockedOrgId || useOrgStore.getState().currentOrgId || '';
    setAssembleOrgId(contextOrgId);
    setAssembleSiteId('');
    setAssembleSites([]);
    const today = new Date();
    const monthAgo = new Date(today.getTime() - 30 * 86400000);
    setAssembleFrom(localDateInputValue(monthAgo));
    setAssembleTo(localDateInputValue(today));
    setAssembleCurrency('');
    setBlockedGroups([]);
    setAssembleOpen(true);
    if (contextOrgId) void loadAssembleSites(contextOrgId);
  }, [loadAssembleSites, lockedOrgId]);

  // "c then i" from anywhere lands here with a create intent. Only the
  // standalone list answers it, not an org-record embed.
  useCreateIntent('invoice', openAssemble, can('invoices', 'write') && !lockedOrgId);

  // `currencyOverride` lets the blocked-group shortcut re-submit in the same
  // tick it sets the select — the state write alone would not be visible to
  // this closure yet.
  const submitDialog = useCallback(async (currencyOverride?: string) => {
    if (assembling || !assembleOrgId) return;
    if (mode === 'assemble' && (!assembleFrom || !assembleTo)) return;
    const currencyCode = (currencyOverride ?? assembleCurrency) || undefined;
    setAssembling(true);
    setBlockedGroups([]);
    try {
      const result = await runAction<AssembleResult>({
        request: () =>
          mode === 'assemble'
            ? fetchWithAuth(`/orgs/${assembleOrgId}/invoices/assemble`, {
                method: 'POST',
                body: JSON.stringify({ siteId: assembleSiteId || undefined, from: assembleFrom, to: assembleTo, currencyCode }),
              })
            : fetchWithAuth('/invoices', {
                method: 'POST',
                body: JSON.stringify({ orgId: assembleOrgId, siteId: assembleSiteId || undefined }),
              }),
        errorFallback: mode === 'assemble'
          ? t('invoicesPage.dialog.assembleError')
          : t('invoicesPage.dialog.createError'),
        successMessage: mode === 'assemble' ? t('invoicesPage.dialog.assembleSuccess') : t('invoicesPage.dialog.createSuccess'),
        onUnauthorized: UNAUTHORIZED,
      });
      setAssembleOpen(false);
      // Work in another currency was left out of this draft — say so before
      // leaving the page, since the draft itself gives no hint.
      for (const g of result?.data?.blockedByCurrency ?? []) {
        showToast({ type: 'warning', message: t('invoicesPage.dialog.blockedByCurrency', { count: g.count, code: g.currencyCode }) });
      }
      // Entries inside a block-hours window are held until the block period closes (#4547).
      const held = result?.data?.heldForHourBlock;
      if (held && held.count > 0) {
        showToast({ type: 'warning', message: t('invoicesPage.dialog.heldForHourBlock', { count: held.count, hours: Number(Number(held.hours).toFixed(2)) }) });
      }
      // assemble nests under data.invoice.id; blank create returns the row at data.id.
      const newId = result?.data?.invoice?.id ?? result?.data?.id;
      if (newId) void navigateTo(`/billing/invoices/${newId}`);
      else refresh();
    } catch (err) {
      if (err instanceof ActionError && err.code === 'ALL_BLOCKED_BY_CURRENCY') {
        // runAction already toasted the server's explanation; keep the dialog
        // open and surface the per-currency shortcuts.
        const groups = (err.body as { details?: { blockedByCurrency?: BlockedCurrencyGroup[] } } | undefined)
          ?.details?.blockedByCurrency ?? [];
        setBlockedGroups(groups);
        return;
      }
      if (err instanceof ActionError && err.code === 'NOTHING_TO_INVOICE') {
        // runAction already toasted the server's message; say WHY when the work is merely held for a block.
        const held = (err.body as { details?: { heldForHourBlock?: HeldForHourBlock } } | undefined)?.details?.heldForHourBlock;
        if (held && held.count > 0) {
          showToast({ type: 'warning', message: t('invoicesPage.dialog.heldForHourBlock', { count: held.count, hours: Number(Number(held.hours).toFixed(2)) }) });
          return;
        }
      }
      handleActionError(err, t('invoicesPage.dialog.createGenericError'));
    } finally {
      setAssembling(false);
    }
  }, [assembling, mode, assembleOrgId, assembleSiteId, assembleFrom, assembleTo, assembleCurrency, refresh, t]);

  const toggleSort = (key: SortKey) =>
    setSort(sort?.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' });

  const runBulkInvoices = useCallback(
    async (path: string, verb: string, extraBody?: Record<string, unknown>, ids: string[] = Array.from(bulk.selectedIds)): Promise<boolean> => {
      if (ids.length === 0) return false;
      if (ids.length > BULK_ID_LIMIT) {
        showToast({ type: 'warning', message: t('invoicesPage.bulk.limit', { limit: BULK_ID_LIMIT }) });
        return false;
      }
      setBulkBusy(true);
      try {
        const result = await runAction<{ data: { succeeded: number; skipped: number; failed: number } }>({
          request: () => fetchWithAuth(path, { method: 'POST', body: JSON.stringify({ ids, ...extraBody }) }),
          errorFallback: t('invoicesPage.bulk.failed', { verb }),
          suppressErrorToast: isUnknownOutcome,
          parseSuccess: (data) => requireApiAnswer(data) as { data: { succeeded: number; skipped: number; failed: number } },
          onUnauthorized: UNAUTHORIZED,
        });
        const { succeeded, skipped, failed } = result.data;
        showToast(
          skipped + failed > 0
            ? { type: 'warning', message: t('invoicesPage.bulk.partial', { succeeded, verb, skipped, failedText: failed ? t('invoicesPage.bulk.failedSuffix', { failed }) : '' }) }
            : { type: 'success', message: t('invoicesPage.bulk.success', { succeeded, verb }) },
        );
        bulk.clear();
        refresh();
        return true;
      } catch (err) {
        if (reportActionError(err, t('invoicesPage.bulk.failed', { verb }))) refresh();
        return false;
      } finally {
        setBulkBusy(false);
      }
    },
    [bulk, refresh, t],
  );

  // Bulk accounting push (Phase C, Task 7). Deliberately NOT routed through
  // `runBulkInvoices`: the accounting route answers a bare
  // `{ enqueued, skipped, failed }` (no `data` envelope, no `succeeded`) and
  // only enqueues — the push itself happens later on the accounting-sync
  // worker, so the toast must say "queued", never "pushed".
  //
  // `failed` counts invoices whose enqueue threw (a Redis outage, say). Those
  // will never reach the worker, so folding them into `enqueued` would promise
  // a push that never happens — the failure branch therefore takes precedence
  // over the skipped-only one. It defaults to 0 so an older or unexpected body
  // degrades to the previous two-number wording instead of printing `undefined`.
  const pushSelectedToAccounting = useCallback(async () => {
    const invoiceIds = Array.from(bulk.selectedIds);
    if (invoiceIds.length === 0 || !pushProvider) return;
    const providerName = ACCOUNTING_PROVIDER_NAMES[pushProvider];
    if (invoiceIds.length > BULK_ID_LIMIT) {
      showToast({ type: 'warning', message: t('invoicesPage.bulk.limit', { limit: BULK_ID_LIMIT }) });
      return;
    }
    setBulkBusy(true);
    try {
      const { enqueued, skipped, failed = 0 } = await runAction<{
        enqueued: number;
        skipped: number;
        failed?: number;
      }>({
        request: () =>
          fetchWithAuth(accountingPath(pushProvider, '/invoices/push-bulk'), {
            method: 'POST',
            body: JSON.stringify({ invoiceIds }),
          }),
        errorFallback: t('invoicesPage.bulk.providerFailed', { provider: providerName }),
        onUnauthorized: UNAUTHORIZED,
      });
      if (failed > 0) {
        showToast({
          type: 'warning',
          message: t('invoicesPage.bulk.providerQueuedFailed', { enqueued, skipped, failed, provider: providerName }),
        });
      } else {
        showToast(
          skipped > 0
            ? { type: 'warning', message: t('invoicesPage.bulk.providerQueuedPartial', { enqueued, skipped, provider: providerName }) }
            : { type: 'success', message: t('invoicesPage.bulk.providerQueued', { enqueued, provider: providerName }) },
        );
      }
      bulk.clear();
    } catch (err) {
      handleActionError(err, t('invoicesPage.bulk.providerFailed', { provider: providerName }));
    } finally {
      setBulkBusy(false);
    }
  }, [bulk, t, pushProvider]);

  // ---- outstanding summary: the server's totals of the whole book ---------
  const outstanding = useMemo(() => amountsByCode(totals?.outstanding), [totals]);

  // Any server- or client-side filter narrowing the list. Drives both the Clear
  // affordance and whether the toolbar shows on an otherwise-empty list.
  const filtersActive = !!(filters.status || filters.from || filters.to || search.trim());

  // Hidden on a genuinely empty list (no invoices and nothing filtered): controls
  // with nothing to act on are just noise. It stays while a cleared search is
  // read again, or the search box would lose the focus.
  const toolbarShown = useRef(false);
  toolbarShown.current = rows.length > 0 || filtersActive || (loading && toolbarShown.current);

  if (forbidden) {
    return (
      <div className="space-y-5" data-testid="invoices-page">
        <AccessDenied message={t('invoicesPage.accessDenied')} />
      </div>
    );
  }

  const headerActions = (
    <>
      {!lockedOrgId && !isOrgScoped && can('tickets', 'read') && can('time_entries', 'read') && (
        <button
          type="button"
          onClick={() => setExportOpen(true)}
          data-testid="invoices-export-billables-open"
          className="inline-flex h-10 items-center justify-center rounded-md border px-4 text-sm font-medium hover:bg-muted/40"
        >
          {t('invoicesPage.exportBillables')}
        </button>
      )}
      {can('invoices', 'write') && (
        <button
          type="button"
          onClick={openAssemble}
          data-testid="invoices-assemble-open"
          className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          {t('invoicesPage.newInvoice')}
        </button>
      )}
    </>
  );

  return (
    <div className="space-y-5" data-testid="invoices-page">
      {lockedOrgId ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">{t('invoicesPage.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('invoicesPage.subtitle')}</p>
          </div>
          <div className="flex items-center gap-2">{headerActions}</div>
        </div>
      ) : (
        <PageHeader title={t('invoicesPage.title')} description={t('invoicesPage.subtitle')} actions={headerActions} headingTestId="invoices-heading" />
      )}

      {/* Outstanding summary */}
      <StateRegion label={t('invoicesPage.stats.outstanding')} className="empty:hidden">
      {totals !== null && totals.totalCount > 0 && (
        <div className="flex flex-wrap gap-3" data-testid="invoices-outstanding-strip">
          <StatCard
            label={t('invoicesPage.stats.outstanding')}
            value={formatByCurrency(outstanding, totals.fallbackCurrencyCode)}
            hint={t('invoicesPage.stats.open', { count: totals.openCount })}
            detail={<ApproximateMoneyLine byCurrency={outstanding} testId="invoices-outstanding-approx" />}
            testId="invoices-outstanding-card"
          />
          {totals.draftCount > 0 && (
            <StatCard
              label={t('invoicesPage.stats.drafts')}
              value={totals.draftCount}
              hint={t('invoicesPage.stats.notYetIssued')}
              onClick={() => applyFilter({ status: 'draft' })}
              active={filters.status === 'draft'}
              testId="invoices-drafts-card"
            />
          )}
          {totals.overdueCount > 0 && (
            <StatCard
              label={t('invoicesPage.stats.overdue')}
              value={totals.overdueCount}
              hint={t('invoicesPage.stats.needsFollowUp')}
              tone="destructive"
              onClick={() => applyFilter({ status: 'overdue' })}
              active={filters.status === 'overdue'}
              testId="invoices-overdue-card"
            />
          )}
        </div>
      )}
      {totalsFailed && (
        <TotalsUnavailableCard label={t('invoicesPage.stats.outstanding')} loading={totalsLoading} onRetry={reloadTotals} testIdPrefix="invoices" />
      )}
      </StateRegion>

      {/* Toolbar: search + filters */}
      {toolbarShown.current && (
      <div className="flex flex-wrap items-end gap-2" data-testid="invoices-filters">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('invoicesPage.filters.searchPlaceholder')}
          aria-label={t('invoicesPage.filters.searchAria')}
          className="h-10 min-w-[12rem] flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          maxLength={SEARCH_MAX_LENGTH}
          data-testid="invoices-search"
        />
        <select
          value={filters.status}
          onChange={(e) => applyFilter({ status: e.target.value as Filters['status'] })}
          data-testid="invoices-filter-status"
          aria-label={t('invoicesPage.filters.statusAria')}
          className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        >
          {STATUS_OPTION_VALUES.map((status) => (
            <option key={status} value={status}>{status === '' ? t('invoicesPage.filters.allStatuses') : t(/* i18n-dynamic */ `invoice.status.${status}`)}</option>
          ))}
        </select>
        <input
          type="date"
          value={filters.from}
          onChange={(e) => applyFilter({ from: e.target.value })}
          data-testid="invoices-filter-from"
          aria-label={t('invoicesPage.filters.issuedFrom')}
          className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
        <input
          type="date"
          value={filters.to}
          onChange={(e) => applyFilter({ to: e.target.value })}
          data-testid="invoices-filter-to"
          aria-label={t('invoicesPage.filters.issuedTo')}
          className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
        {filtersActive && (
          <button
            type="button"
            onClick={clearFilters}
            data-testid="invoices-filters-clear"
            className="inline-flex h-10 items-center rounded-md px-3 text-sm font-medium text-muted-foreground transition hover:bg-muted hover:text-foreground"
          >
            {t('common:actions.clear')}
          </button>
        )}
      </div>
      )}

      {/* Table. The card chrome is desktop-only: on mobile the stacked DataCards
          carry their own borders, so a wrapping card here would nest borders. */}
      <div className="sm:rounded-lg sm:border sm:bg-card sm:shadow-xs">
        {loading && rows.length === 0 ? (
          <div className="divide-y" data-testid="invoices-loading">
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
          <div className="p-6 text-center text-sm text-destructive" data-testid="invoices-error">
            {error}
            <div>
              <button
                type="button"
                onClick={reload}
                className="mt-3 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted"
              >
                {t('invoicesPage.tryAgain')}
              </button>
            </div>
          </div>
        ) : rows.length === 0 ? (
          filtersActive ? (
            // Filtered to nothing. The toolbar above stays mounted (it renders
            // whenever a filter is active) so its existing Clear control is the
            // recovery affordance — no redundant button here.
            <div className="px-4 py-12 text-center text-sm text-muted-foreground" data-testid="invoices-filtered-empty">
              {t('invoicesPage.empty.filtered')}
            </div>
          ) : (
            <div className="px-4 py-14 text-center" data-testid="invoices-empty">
              <h3 className="text-sm font-semibold">{t('invoicesPage.empty.title')}</h3>
              <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
                {t('invoicesPage.empty.description')}
              </p>
              {can('invoices', 'write') && (
                <button
                  type="button"
                  onClick={openAssemble}
                  className="mt-4 inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
                  data-testid="invoices-empty-new"
                >
                  {t('invoicesPage.newInvoice')}
                </button>
              )}
            </div>
          )
        ) : (
          // The rows stay while a new sort or filter is read: the header that was clicked keeps the focus.
          <div className={`relative ${loading ? 'opacity-60' : ''}`} aria-busy={loading}>
            {/* Desktop: scrollable table from `sm` up. Below `sm` a 8-column table
                pushes Balance + Status into horizontal overflow, so the phone gets
                a stacked card list instead (same rows, same data, same actions). */}
            <div className="hidden overflow-x-auto sm:block" data-testid="invoices-table-desktop">
              <table className="w-full text-sm" data-testid="invoices-table">
                <thead>
                  <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <th className="w-8 px-3 py-3">
                      <input
                        type="checkbox"
                        aria-label={t('invoicesPage.table.selectAll')}
                        data-testid="invoices-select-all"
                        checked={rows.length > 0 && rows.every((r) => bulk.has(r.id))}
                        onChange={(e) => (e.target.checked ? bulk.selectAll(rows.map((r) => r.id)) : bulk.clear())}
                      />
                    </th>
                    <th className="px-3 py-3 font-medium">{t('invoicesPage.table.number')}</th>
                    {!lockedOrgId && <th className="px-3 py-3 font-medium">{t('common:labels.organization')}</th>}
                    <SortableTh label={t('invoicesPage.table.issued')} sortKey="issued" activeSort={sort?.key} direction={sort?.dir ?? 'desc'} onSort={toggleSort} testId="invoices-sort-issued" />
                    <SortableTh label={t('invoicesPage.table.due')} sortKey="due" activeSort={sort?.key} direction={sort?.dir ?? 'desc'} onSort={toggleSort} testId="invoices-sort-due" />
                    <SortableTh label={t('invoicesPage.table.total')} sortKey="total" activeSort={sort?.key} direction={sort?.dir ?? 'desc'} onSort={toggleSort} align="right" testId="invoices-sort-total" />
                    <SortableTh label={t('invoicesPage.table.balance')} sortKey="balance" activeSort={sort?.key} direction={sort?.dir ?? 'desc'} onSort={toggleSort} align="right" testId="invoices-sort-balance" />
                    <th className="px-3 py-3 font-medium">{t('common:labels.status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((inv) => {
                    const overdue = inv.status === 'overdue';
                    const hasBalance = num(inv.balance) > 0 && inv.status !== 'void' && inv.status !== 'refunded';
                    return (
                      <tr
                        key={inv.id}
                        onClick={() => void navigateTo(`/billing/invoices/${inv.id}`)}
                        data-testid={`invoices-row-${inv.id}`}
                        className="cursor-pointer border-t transition hover:bg-muted/40"
                      >
                        <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            aria-label={t('invoicesPage.table.selectInvoice', { invoice: inv.invoiceNumber ?? inv.id })}
                            data-testid={`invoices-select-${inv.id}`}
                            checked={bulk.has(inv.id)}
                            onChange={() => bulk.toggle(inv.id)}
                          />
                        </td>
                        <td className="px-3 py-3 font-medium">
                          <span className="flex items-center gap-2">
                            <span className={`h-1.5 w-1.5 rounded-full ${overdue ? 'bg-destructive' : 'bg-transparent'}`} aria-hidden="true" />
                            <a
                              href={`/billing/invoices/${inv.id}`}
                              onClick={(e) => e.stopPropagation()}
                              data-testid={`invoices-row-link-${inv.id}`}
                              // Unnumbered drafts show an em-dash (the Status column
                              // already carries the "Draft" pill, so a DRAFT chip here
                              // was redundant). The dash is decorative — give the link
                              // an accessible name so it doesn't read as just "—".
                              aria-label={inv.invoiceNumber ? undefined : t('invoicesPage.table.draftInvoice')}
                              className={ROW_LINK_CLASS}
                            >
                              {inv.invoiceNumber ?? <span aria-hidden="true" className="text-muted-foreground">—</span>}
                            </a>
                          </span>
                        </td>
                        {!lockedOrgId && <td className="px-3 py-3"><EntityLink kind="org" id={inv.orgId} name={orgName(inv.orgId)} tone="muted" /></td>}
                        <td className="px-3 py-3 text-muted-foreground">{formatDate(inv.issueDate)}</td>
                        <td className={`px-3 py-3 ${overdue ? 'font-medium text-destructive' : 'text-muted-foreground'}`}>
                          {formatDate(inv.dueDate)}
                        </td>
                        <td className="px-3 py-3 text-right tabular-nums">{formatMoney(inv.total, inv.currencyCode)}</td>
                        <td className={`px-3 py-3 text-right tabular-nums ${hasBalance ? 'font-medium' : 'text-muted-foreground'}`}>
                          {inv.status === 'void' ? <MissingValue reason="notApplicable" /> : formatMoney(inv.balance, inv.currencyCode)}
                        </td>
                        <td className="px-3 py-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <StatusPill
                              role={STATUS_ROLES[inv.status].role}
                              label={inv.status === 'sent' && !inv.sentAt ? t('invoice.status.issued') : t(/* i18n-dynamic */ `invoice.status.${inv.status}`)}
                              className={STATUS_ROLES[inv.status].className}
                              testId={`invoices-status-${inv.id}`}
                            />
                            {(() => {
                              const deposit = invoiceDepositBadge(inv);
                              if (!deposit) return null;
                              return deposit === 'unpaid' ? (
                                <span className="inline-flex rounded-full px-2 py-1 text-xs font-medium bg-warning/10 text-warning" data-testid={`invoices-deposit-unpaid-${inv.id}`}>
                                  {t('invoicesPage.deposit.unpaid')}
                                </span>
                              ) : (
                                <span className="inline-flex rounded-full px-2 py-1 text-xs font-medium bg-success/10 text-success" data-testid={`invoices-deposit-paid-${inv.id}`}>
                                  {t('invoicesPage.deposit.paid')}
                                </span>
                              );
                            })()}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile: stacked cards (the table hides below `sm`). */}
            <div className="space-y-2 sm:hidden" data-testid="invoices-table-cards">
              {rows.map((inv) => {
                const overdue = inv.status === 'overdue';
                const hasBalance = num(inv.balance) > 0 && inv.status !== 'void' && inv.status !== 'refunded';
                return (
                  <DataCard
                    key={inv.id}
                    onClick={() => void navigateTo(`/billing/invoices/${inv.id}`)}
                    className={overdue ? 'border-destructive/30' : undefined}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-2 font-medium">
                        <label onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            aria-label={t('invoicesPage.table.selectInvoice', { invoice: inv.invoiceNumber ?? inv.id })}
                            data-testid={`invoices-card-select-${inv.id}`}
                            checked={bulk.has(inv.id)}
                            onChange={() => bulk.toggle(inv.id)}
                          />
                        </label>
                        <a
                          href={`/billing/invoices/${inv.id}`}
                          onClick={(e) => e.stopPropagation()}
                          data-testid={`invoices-card-link-${inv.id}`}
                          aria-label={inv.invoiceNumber ? undefined : t('invoicesPage.table.draftInvoice')}
                          className={ROW_LINK_CLASS}
                        >
                          {inv.invoiceNumber ?? <span aria-hidden="true" className="text-muted-foreground">—</span>}
                        </a>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                        <StatusPill
                          role={STATUS_ROLES[inv.status].role}
                          label={inv.status === 'sent' && !inv.sentAt ? t('invoice.status.issued') : t(/* i18n-dynamic */ `invoice.status.${inv.status}`)}
                          className={['shrink-0', STATUS_ROLES[inv.status].className].filter(Boolean).join(' ')}
                          testId={`invoices-card-status-${inv.id}`}
                        />
                        {(() => {
                          const deposit = invoiceDepositBadge(inv);
                          if (!deposit) return null;
                          return (
                            <span
                              className={`inline-flex rounded-full px-2 py-1 text-xs font-medium ${deposit === 'unpaid' ? 'bg-warning/10 text-warning' : 'bg-success/10 text-success'}`}
                              data-testid={`invoices-card-deposit-${inv.id}`}
                            >
                              {deposit === 'unpaid' ? t('invoicesPage.deposit.unpaid') : t('invoicesPage.deposit.paid')}
                            </span>
                          );
                        })()}
                      </div>
                    </div>
                    <div className="mt-3 space-y-1.5">
                      {!lockedOrgId && <CardField label={t('common:labels.organization')}><EntityLink kind="org" id={inv.orgId} name={orgName(inv.orgId)} tone="muted" /></CardField>}
                      <CardField label={t('invoicesPage.table.issued')}>{formatDate(inv.issueDate)}</CardField>
                      <CardField label={t('invoicesPage.table.due')}>
                        <span className={overdue ? 'font-medium text-destructive' : undefined}>{formatDate(inv.dueDate)}</span>
                      </CardField>
                      <CardField label={t('invoicesPage.table.total')}><span className="tabular-nums">{formatMoney(inv.total, inv.currencyCode)}</span></CardField>
                      <CardField label={t('invoicesPage.table.balance')}>
                        <span className={`tabular-nums ${hasBalance ? 'font-medium' : 'text-muted-foreground'}`}>
                          {inv.status === 'void' ? <MissingValue reason="notApplicable" /> : formatMoney(inv.balance, inv.currencyCode)}
                        </span>
                      </CardField>
                    </div>
                  </DataCard>
                );
              })}
            </div>

            <ListShownFooter list={list} testIdPrefix="invoices" />

            <BulkActionBar
              count={bulk.size}
              onClear={bulk.clear}
              testIdPrefix="invoices"
              actions={[
                ...(can('invoices', 'send') ? [{ key: 'issue', label: t('invoicesPage.bulk.issue'), disabled: bulkBusy, onClick: () => setIssueAskedFor(Array.from(bulk.selectedIds)) }] : []),
                ...(can('invoices', 'send') ? [{ key: 'void', label: t('invoicesPage.bulk.void'), variant: 'destructive' as const, disabled: bulkBusy, onClick: () => { setVoidReason(''); setVoidOpen(true); } }] : []),
                ...(canOfferBulkPush && pushProvider ? [{ key: pushProvider, label: t('invoicesPage.bulk.pushToProvider', { provider: ACCOUNTING_PROVIDER_NAMES[pushProvider] }), disabled: bulkBusy, onClick: () => void pushSelectedToAccounting() }] : []),
                ...(can('invoices', 'write') ? [{ key: 'delete', label: t('invoicesPage.bulk.deleteDrafts'), variant: 'destructive' as const, disabled: bulkBusy, onClick: () => setDeleteOpen(true) }] : []),
              ]}
            />
          </div>
        )}
      </div>

      {/* Bulk void dialog */}
      <Dialog open={voidOpen} onClose={() => setVoidOpen(false)} title={t('invoicesPage.bulkVoid.title')} labelledBy="invoices-bulk-void-title" maxWidth="md" className="p-6">
        <div className="space-y-4" data-testid="invoices-bulk-void-dialog">
          <div>
            <h2 id="invoices-bulk-void-title" className="text-lg font-semibold">{t('invoicesPage.bulkVoid.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('invoicesPage.bulkVoid.description')}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('invoicesPage.bulkVoid.contractNote', { reissue: t('invoiceDetail.void.reissue') })}
            </p>
          </div>
          <label className="flex flex-col gap-1 text-sm">
            {t('invoicesPage.bulkVoid.reason')}
            <textarea
              value={voidReason}
              onChange={(e) => setVoidReason(e.target.value)}
              rows={3}
              data-testid="invoices-bulk-void-reason"
              className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </label>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setVoidOpen(false)}
              className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="button"
              onClick={async () => { const ok = await runBulkInvoices('/invoices/bulk-void', t('invoicesPage.bulk.voidedVerb'), { reason: voidReason.trim() }); if (ok) setVoidOpen(false); }}
              disabled={!voidReason.trim() || bulkBusy}
              data-testid="invoices-bulk-void-submit"
              className="inline-flex items-center justify-center rounded-md border border-destructive/40 px-4 py-2 text-sm font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
            >
              {t('invoicesPage.bulkVoid.submit')}
            </button>
          </div>
        </div>
      </Dialog>

      <ConfirmDialog
        open={issueAskedFor !== null}
        onClose={() => setIssueAskedFor(null)}
        onConfirm={() => {
          const ids = issueAskedFor ?? [];
          setIssueAskedFor(null);
          void runBulkInvoices('/invoices/bulk-issue', t('invoicesPage.bulk.issuedVerb'), undefined, ids);
        }}
        variant="warning"
        title={t('invoicesPage.bulkIssue.title')}
        message={t('invoicesPage.bulkIssue.message', { count: issueAskedFor?.length ?? 0 })}
        confirmLabel={t('invoicesPage.bulkIssue.confirm')}
        confirmTestId="invoices-bulk-issue-confirm"
        dialogTestId="invoices-bulk-issue-question"
      />

      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        onConfirm={() => { setDeleteOpen(false); void runBulkInvoices('/invoices/bulk-delete', t('invoicesPage.bulk.deletedVerb')); }}
        title={t('invoicesPage.bulkDelete.title')}
        message={t('invoicesPage.bulkDelete.message', { count: bulk.size })}
        confirmLabel={t('invoicesPage.bulk.deleteDrafts')}
        confirmTestId="invoices-bulk-delete-confirm"
      />

      {/* Export billables dialog (M5) */}
      <Dialog
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        title={t('invoicesPage.exportBillablesDialogTitle')}
        labelledBy="invoices-export-billables-title"
        maxWidth="lg"
        className="p-6"
      >
        <h2 id="invoices-export-billables-title" className="sr-only">{t('invoicesPage.exportBillablesDialogTitle')}</h2>
        <BillablesExportCard />
      </Dialog>

      {/* New-invoice dialog (assemble | blank) */}
      <Dialog
        open={assembleOpen}
        onClose={() => setAssembleOpen(false)}
        title={t('invoicesPage.dialog.title')}
        labelledBy="invoices-assemble-title"
        maxWidth="lg"
        className="p-6"
      >
        <div className="space-y-4" data-testid="invoices-assemble-dialog">
          <div>
            <h2 id="invoices-assemble-title" className="text-lg font-semibold">{t('invoicesPage.dialog.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('invoicesPage.dialog.description')}
            </p>
          </div>

          {/* Mode toggle */}
          <div className="flex gap-1 rounded-md border bg-muted/40 p-1" role="group" aria-label={t('invoicesPage.dialog.sourceAria')}>
            {(['assemble', 'blank'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                aria-pressed={mode === m}
                className={`flex-1 rounded px-3 py-1.5 text-sm font-medium transition ${
                  mode === m ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
                }`}
                data-testid={`invoices-mode-${m}`}
              >
                {m === 'assemble' ? t('invoicesPage.dialog.assembleFromWork') : t('invoicesPage.dialog.blankInvoice')}
              </button>
            ))}
          </div>

          <label className="flex flex-col gap-1 text-sm">
            {t('common:labels.organization')}
            <select
              value={assembleOrgId}
              onChange={(e) => { setAssembleOrgId(e.target.value); void loadAssembleSites(e.target.value); }}
              data-testid="invoices-assemble-org"
              disabled={!!lockedOrgId}
              className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
            >
              <option value="">{t('invoicesPage.dialog.selectOrganization')}</option>
              {orgs.map((o) => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t('invoicesPage.dialog.siteOptional')}
            <select
              value={assembleSiteId}
              onChange={(e) => setAssembleSiteId(e.target.value)}
              data-testid="invoices-assemble-site"
              disabled={!assembleOrgId || assembleSites.length === 0}
              className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-50"
            >
              <option value="">{t('invoicesPage.dialog.allSites')}</option>
              {assembleSites.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          </label>

          {mode === 'assemble' && (
            <div className="grid grid-cols-2 gap-3">
              <label className="flex flex-col gap-1 text-sm">
                {t('invoicesPage.dialog.from')}
                <input
                  type="date"
                  value={assembleFrom}
                  onChange={(e) => setAssembleFrom(e.target.value)}
                  data-testid="invoices-assemble-from"
                  className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                {t('invoicesPage.dialog.to')}
                <input
                  type="date"
                  value={assembleTo}
                  onChange={(e) => setAssembleTo(e.target.value)}
                  data-testid="invoices-assemble-to"
                  className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
              </label>
            </div>
          )}

          {mode === 'assemble' && (
            <label className="flex flex-col gap-1 text-sm">
              {t('invoicesPage.dialog.currency')}
              <select
                value={assembleCurrency}
                onChange={(e) => setAssembleCurrency(e.target.value)}
                data-testid="invoices-assemble-currency"
                className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="">{t('invoicesPage.dialog.currencyOrgDefault')}</option>
                {currencyOptions(assembleCurrency).map((code) => (
                  <option key={code} value={code}>{currencyLabel(code, i18n.language)}</option>
                ))}
              </select>
            </label>
          )}

          {mode === 'assemble' && blockedGroups.length > 0 && (
            <div
              className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
              data-testid="invoices-assemble-blocked"
              role="status"
            >
              <p>{t('invoicesPage.dialog.allBlockedByCurrency')}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {blockedGroups.map((g) => (
                  <button
                    key={g.currencyCode}
                    type="button"
                    onClick={() => { setAssembleCurrency(g.currencyCode); void submitDialog(g.currencyCode); }}
                    disabled={assembling}
                    data-testid={`invoices-assemble-in-${g.currencyCode}`}
                    className="rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50"
                  >
                    {t('invoicesPage.dialog.assembleIn', {
                      code: g.currencyCode, count: g.count, amount: formatMoney(g.amount, g.currencyCode),
                    })}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setAssembleOpen(false)}
              className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              {t('common:actions.cancel')}
            </button>
            {can('invoices', 'write') && (
              <button
                type="button"
                onClick={() => void submitDialog()}
                disabled={!assembleOrgId || (mode === 'assemble' && (!assembleFrom || !assembleTo)) || assembling}
                data-testid="invoices-assemble-submit"
                className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
              >
                {assembling ? t('invoicesPage.dialog.working') : mode === 'assemble' ? t('invoicesPage.dialog.assemble') : t('invoicesPage.dialog.createDraft')}
              </button>
            )}
          </div>
        </div>
      </Dialog>
    </div>
  );
}


// re-exported for tests that need the error type
export { ActionError };

export default InvoicesPage;
