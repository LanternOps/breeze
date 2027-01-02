import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Copy, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { fetchAllSites, ListFetchError } from '@/lib/fetchAllSites';
import { organizationName } from '@/lib/organizationName';
import { fetchAllOrganizationsFrom } from '@/lib/fetchAllOrganizations';
import { useOrgStore } from '../../../stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { runAction, handleActionError, ActionError } from '../../../lib/runAction';
import { isUnknownOutcome, requireApiAnswer } from '../../../lib/unknownOutcome';
import { usePermissions } from '../../../lib/permissions';
import { Dialog } from '../../shared/Dialog';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { useDiscardGuard } from '../../settings/useDiscardGuard';
import { listQuotes, createQuote, cloneQuote } from '../../../lib/api/quotes';
import { showToast } from '../../shared/Toast';
import { useLegacyOrgIdHashNotice } from '@/hooks/useLegacyOrgIdHashNotice';
import { ApproximateMoneyLine } from '../shared/ApproximateMoneyLine';
import {
  type Quote,
  type QuoteStatus,
  formatMoney,
  amountsByCode,
  formatByCurrency,
} from './quoteTypes';
import { QuoteSourcePicker } from './QuoteSourcePicker';
import { StatCard } from '../shared/StatCard';
import { type BillingTotalsBase, type CurrencyAmount, useBillingTotals } from '../shared/useBillingTotals';
import { TotalsUnavailableCard } from '../shared/TotalsUnavailableCard';
import { StateRegion } from '../../shared/states/StateRegion';
import { SEARCH_MAX_LENGTH } from '../shared/usePagedBillingList';
import { type CursorRequest, type PagedQuery, useCursorPages } from '../shared/useCursorPages';
import { AskedRecords } from '../shared/AskedRecords';
import { useAskedRows } from '../shared/useAskedRows';
import { useBillingListFilter } from '../shared/useBillingListFilter';
import { legacyStatus, oneStatusOnly, showsStatusAlone, statusAlone, statusChips, statusOf } from '../shared/statusFilter';
import { QUOTE_COLUMNS, QUOTE_FILTER_STATUSES, QUOTE_SORTS, QuoteAmount, quoteColumns, quoteFilterFields, quoteName, quoteStatusLabel } from './quoteColumns';
import { FilterBar } from '../../shared/filter/FilterBar';
import { ObjectList, type ListQueryState, type ObjectAction } from '../../shared/list';
import { EmptyState } from '../../shared/states';
import { useListScope } from '../shared/useListScope';
import { gotNoAnswer, LostDraftNotice, useLostDraft } from '../shared/lostDraft';
import { usePageHistory } from '@/lib/usePageHistory';
import AccessDenied from '../../shared/AccessDenied';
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

const QUICK_STATUSES: readonly QuoteStatus[] = ['draft', 'sent', 'viewed', 'accepted'];

/**
 * What GET /quotes is asked for, apart from the page. Every choice runs on the
 * server, over every quote. Only the locked organization is named: the header's
 * switcher owns every other scope (fetchWithAuth adds it).
 */
interface QuoteQuery { orgId?: string; status?: string; search?: string; sort?: 'created' | 'total'; dir?: 'asc' | 'desc' }
const readQuotes = (request: CursorRequest<QuoteQuery>) => listQuotes(request);

const getRowId = (quote: Quote) => quote.id;
const sortAllowed = (key: string) => QUOTE_SORTS.includes(key);
const filterPart = (part: string) => (part === 'search' ? 'quotes-search' : undefined);

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

interface CreatedQuote { data: { id?: string; quote?: { id?: string } } }
const createdQuote = (data: unknown) => requireApiAnswer(data) as CreatedQuote;

/** The draft that a request made: the customer and title it was asked with, and the contents of its source. */
const isDraftOf = (orgId: string, title: string | null | undefined, source: Quote | null, siteId: string | null = null) => (row: Quote) =>
  row.status === 'draft' && row.orgId === orgId && !row.revisionOfQuoteId
  && (row.title ?? '').trim() === (title ?? '').trim()
  && (source
    ? row.currencyCode === source.currencyCode && (Number(row.subtotal) === 0) === (Number(source.subtotal) === 0)
    : Number(row.subtotal) === 0 && (row.siteId ?? null) === siteId);
const readNewestDrafts = (orgId: string) => listQuotes({ orgId, status: 'draft', limit: 50 });

interface QuoteTotals extends BillingTotalsBase {
  awaitingCount: number;
  draftCount: number;
  outForSignature: CurrencyAmount[];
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
  /** Its name, where the host knows it: then the organizations are not read. */
  lockedOrgName?: string;
}

export function QuotesPage({ lockedOrgId, lockedOrgName }: QuotesPageProps = {}) {
  usePageHistory();
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const canWrite = can('quotes', 'write');
  const [readOrgs, setOrgs] = useState<Organization[]>([]);
  const [orgsSettled, setOrgsSettled] = useState(false);
  // The host that knows its organization spares the read of them all.
  const orgNamed = Boolean(lockedOrgId && lockedOrgName);
  const orgs = useMemo(() => (lockedOrgId && lockedOrgName ? [{ id: lockedOrgId, name: lockedOrgName }] : readOrgs), [lockedOrgId, lockedOrgName, readOrgs]);
  // Surface (and strip) a leftover `#orgId=` from a pre-header-scoping bookmark
  // so it doesn't silently widen the quote view to every org — but NOT in the
  // locked embed, where `#orgId=` (if present at all) is the host's own pin.
  useLegacyOrgIdHashNotice(t('common:layout.org.legacyFilterNotice'), !lockedOrgId);
  const scope = useListScope(lockedOrgId);

  // ---- the list: its filter is held here, for the cards above it ----------
  const hashPrefix = lockedOrgId ? 'quotes' : undefined;
  const legacyKeys = useMemo(() => ({ [hashPrefix ? `${hashPrefix}.status` : 'status']: legacyStatus(QUOTE_FILTER_STATUSES) }), [hashPrefix]);
  const supports = useMemo(() => oneStatusOnly(QUOTE_FILTER_STATUSES, t('billingUi.listFilter.oneStatus')), [t]);
  const filterState = useBillingListFilter({ hashPrefix, legacyKeys, supports });

  const pages = useCursorPages<Quote, QuoteQuery>(readQuotes, scope);
  const toServerQuery = useCallback(({ filter, search, sort, page, pageSize }: ListQueryState): PagedQuery<QuoteQuery> => ({
    params: {
      orgId: lockedOrgId,
      status: statusOf(filter),
      search: search.trim().slice(0, SEARCH_MAX_LENGTH) || undefined,
      sort: sort?.key as QuoteQuery['sort'],
      dir: sort?.dir,
    },
    page,
    pageSize,
  }), [lockedOrgId]);

  // A 403 is a permission denial, not a load failure: the page then shows only that.
  const [forbidden, setForbidden] = useState(false);
  const { totals, failed: totalsFailed, loading: totalsLoading, reload: reloadTotals } = useBillingTotals<QuoteTotals>('quotes', lockedOrgId, scope);
  const [refreshToken, setRefreshToken] = useState(0);
  // After a change: the rows and the totals above them.
  const refresh = useCallback(() => {
    pages.forget();
    setRefreshToken((n) => n + 1);
    reloadTotals();
  }, [pages, reloadTotals]);
  /** A figure opens its rows: both are read again, so that they are of the same moment. */
  const showStatus = (status: string) => { filterState.replace(statusAlone(status)); refresh(); };

  const { asked, ask, close, settled, untick } = useAskedRows<'send' | 'delete', Quote>(scope, pages.rowsOf);
  const bulkRunning = useRef(false);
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
  const userId = useAuthStore((s) => s.user?.id);
  const lostNew = useLostDraft<Quote>(userId, createOpen);
  // What the dialog shows now: a draft that is found late is only opened from the form that asked for it.
  const formNow = useRef('');
  formNow.current = createOpen ? [newOrgId, newSiteId, newSource?.id, newTitle].join('|') : '';
  // The organization the dialog chose itself when it opened.
  const [openedOrgId, setOpenedOrgId] = useState('');
  const { requestClose: requestCloseCreate, discardDialog: discardCreateDialog, release: releaseCreate } = useDiscardGuard({
    dirty: createOpen && (newTitle !== '' || newOrgId !== openedOrgId || newSiteId !== '' || newSource !== null),
    busy: creating,
    onClose: () => setCreateOpen(false),
  });

  const orgName = useCallback(
    (id: string) => organizationName(orgs, id, orgsSettled),
    [orgs, orgsSettled],
  );

  const loadOrgs = useCallback(async () => {
    let list: Organization[];
    try {
      list = await fetchAllOrganizationsFrom<Organization>('/orgs/organizations');
    } catch (err) {
      if (err instanceof ListFetchError && err.status === 401) return UNAUTHORIZED();
      const messageNow = () => stableT('quotes.page.errors.loadOrganizations');
      showToast({ type: 'error', message: messageNow(), messageNow });
      setOrgsSettled(true);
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
    setOrgsSettled(true);
  }, [stableT, lockedOrgId]);

  useEffect(() => { if (!orgNamed) void loadOrgs(); }, [loadOrgs, orgNamed]);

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
    setOpenedOrgId(contextOrgId);
    setNewSiteId('');
    setNewSites([]);
    setNewSource(null);
    setNewTitle('');
    if (!lostNew.waiting) lostNew.clear();
    setCreateOpen(true);
    if (contextOrgId) void loadNewSites(contextOrgId);
  }, [loadNewSites, lockedOrgId, lostNew]);

  // "c then q" from anywhere lands here with a create intent. Only the
  // standalone list answers it, not an org-record embed.
  useCreateIntent('quote', openCreate, canWrite && !lockedOrgId);

  // Goes up when the organization is switched or the page is left.
  const visit = useRef(0);
  useEffect(() => () => { visit.current += 1; }, [scope]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  // The page was left: nothing found later opens over the next one.
  useEffect(() => () => { refreshRef.current = () => undefined; formNow.current = ''; }, []);

  const submitCreate = useCallback(async () => {
    if (creating || lostNew.waiting || !newOrgId) return;
    setCreating(true);
    lostNew.clear();
    const pressedAt = Date.now();
    const asked = formNow.current;
    const open = (newId: string | undefined) => {
      releaseCreate();
      setCreateOpen(false);
      if (newId) void navigateTo(`/billing/quotes/${newId}`);
      else refresh();
    };
    try {
      const result = await runAction<CreatedQuote>({
        // A chosen source turns "create" into a clone: full content (blocks,
        // lines, images, deposit config, cover page) copied, retargeted to the
        // selected org. Site is intentionally not passed — the clone service
        // nulls the site on retarget, matching updateQuote's reassignment.
        request: () => newSource
          ? cloneQuote(newSource.id, { orgId: newOrgId, title: newTitle.trim() || undefined })
          : createQuote({ orgId: newOrgId, siteId: newSiteId || undefined, title: newTitle.trim() || undefined }),
        errorFallback: t('quotes.page.create.error'),
        successMessage: t('quotes.page.create.success'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: createdQuote,
        onUnauthorized: UNAUTHORIZED,
      });
      open(result?.data?.quote?.id ?? result?.data?.id);
    } catch (err) {
      if (gotNoAnswer(err)) {
        await lostNew.look({
          pressedAt,
          read: () => readNewestDrafts(newOrgId),
          matches: isDraftOf(newOrgId, newTitle.trim() || newSource?.title, newSource, newSiteId || null),
          onMissing: () => refreshRef.current(),
          onFound: (quote) => {
            showToast({ type: 'success', message: t('quotes.page.create.success') });
            // Closed, or another quote is being written in it: the draft is in the list, and the person stays.
            if (formNow.current === asked) open(quote.id);
            else refreshRef.current();
          },
        });
        return;
      }
      handleActionError(err, t('quotes.page.create.genericError'));
    } finally {
      setCreating(false);
    }
  }, [creating, lostNew, newOrgId, newSiteId, newTitle, newSource, refresh, releaseCreate, t]);

  // One-click same-org duplicate from the list row — the cheap template flow.
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  const lostCopy = useLostDraft<Quote>(userId);
  const duplicateQuote = useCallback(async (qt: Quote) => {
    if (duplicatingId || lostCopy.waiting) return;
    const asOf = visit.current;
    setDuplicatingId(qt.id);
    lostCopy.clear();
    const pressedAt = Date.now();
    const open = (newId: string | undefined) => {
      if (visit.current !== asOf) {
        // The person went elsewhere meanwhile: the draft is there, and they stay where they are.
        showToast({ type: 'success', message: t('quotes.page.create.success') });
        refreshRef.current();
        return;
      }
      // Land in the new draft — the point of duplicating is to edit it now.
      if (newId) void navigateTo(`/billing/quotes/${newId}`);
      else refresh();
    };
    try {
      const result = await runAction<CreatedQuote>({
        request: () => cloneQuote(qt.id, {}),
        errorFallback: t('quotes.page.duplicateError'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: createdQuote,
        onUnauthorized: UNAUTHORIZED,
      });
      open(result?.data?.quote?.id ?? result?.data?.id);
    } catch (err) {
      if (gotNoAnswer(err)) {
        await lostCopy.look({
          pressedAt,
          read: () => readNewestDrafts(qt.orgId),
          matches: isDraftOf(qt.orgId, qt.title, qt),
          onMissing: () => refreshRef.current(),
          onFound: (quote) => open(quote.id),
        });
        return;
      }
      handleActionError(err, t('quotes.page.duplicateError'));
    } finally {
      setDuplicatingId(null);
    }
  }, [duplicatingId, lostCopy, refresh, t]);

  // ---- summary strip: the server's totals of the whole book ---------------
  const outForSignature = useMemo(() => amountsByCode(totals?.outForSignature), [totals]);

  const runBulkQuotes = useCallback(
    async (path: string, verb: string, ids: string[]) => {
      if (ids.length === 0 || bulkRunning.current) return;
      bulkRunning.current = true;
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
        untick(ids);
        refresh();
      } catch (err) {
        handleActionError(err, t('quotes.page.bulk.failed', { verb }));
      } finally {
        bulkRunning.current = false;
        setBulkBusy(false);
      }
    },
    [untick, refresh, t],
  );

  const columns = useMemo(() => quoteColumns(t, orgName, !lockedOrgId), [t, orgName, lockedOrgId]);
  const fields = useMemo(() => quoteFilterFields(t), [t]);
  const quickFilters = useMemo(() => statusChips(QUICK_STATUSES, (status) => quoteStatusLabel(t, status)), [t]);

  // Every ticked quote is sent: the server decides which ones it can act on, and the answer counts the others.
  const bulkAction = (kind: 'send' | 'delete', label: string, destructive: boolean): ObjectAction<Quote, PagedQuery<QuoteQuery>> => ({
    id: kind,
    label,
    appliesTo: () => true,
    maxTargets: BULK_ID_LIMIT,
    overCapReason: t('quotes.page.bulk.limit', { limit: BULK_ID_LIMIT }),
    blockedReason: bulkBusy ? t('quotes.page.create.working') : undefined,
    confirm: destructive ? 'destructive' : 'none',
    surfaces: ['bulk'],
    run: async (targets) => { if (targets.mode === 'ids') ask(kind, targets.ids); },
  });
  const actions = [
    ...(can('quotes', 'send') ? [bulkAction('send', t('quotes.page.bulk.send'), false)] : []),
    ...(canWrite ? [bulkAction('delete', t('quotes.page.bulk.deleteDrafts'), true)] : []),
  ];
  // What the open question is about, by number, customer and amount: bulk send is never a blind count.
  const askedRecords = (testId: string, detail: (quote: Quote) => ReactNode) => asked && (
    <AskedRecords
      testId={testId}
      records={asked.rows.map((quote) => ({
        id: quote.id,
        name: quoteName(t, quote),
        org: orgName(quote.orgId),
        detail: detail(quote),
      }))}
    />
  );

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
      {!forbidden && (lockedOrgId ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">{t('quotes.page.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('quotes.page.subtitle')}</p>
          </div>
          <div className="flex items-center gap-2">{headerActions}</div>
        </div>
      ) : (
        <PageHeader title={t('quotes.page.title')} description={t('quotes.page.subtitle')} actions={headerActions} headingTestId="quotes-heading" />
      ))}

      {/* Out-for-signature + drafts summary */}
      {!forbidden && (
      <StateRegion label={t('quotes.page.stats.outForSignature')} className="empty:hidden">
      {totals !== null && (totals.awaitingCount > 0 || totals.draftCount > 0) && (
        <div className="flex flex-wrap gap-3" data-testid="quotes-outstanding-strip">
          {totals.awaitingCount > 0 && (
            <StatCard
              label={t('quotes.page.stats.outForSignature')}
              value={formatByCurrency(outForSignature, totals.fallbackCurrencyCode)}
              hint={t('quotes.page.stats.awaiting', { count: totals.awaitingCount })}
              detail={<ApproximateMoneyLine byCurrency={outForSignature} testId="quotes-signature-approx" />}
              onClick={() => showStatus('awaiting')}
              active={showsStatusAlone(filterState, 'awaiting')}
              testId="quotes-signature-card"
            />
          )}
          {totals.draftCount > 0 && (
            <StatCard
              label={t('quotes.page.stats.drafts')}
              value={totals.draftCount}
              hint={t('quotes.page.stats.notYetSent')}
              onClick={() => showStatus('draft')}
              active={showsStatusAlone(filterState, 'draft')}
              testId="quotes-drafts-card"
            />
          )}
        </div>
      )}
      {totalsFailed && (
        <TotalsUnavailableCard label={t('quotes.page.stats.outForSignature')} loading={totalsLoading} onRetry={reloadTotals} testIdPrefix="quotes" />
      )}
      </StateRegion>
      )}

      <LostDraftNotice lost={lostCopy} id="quotes-duplicate-lost" />
      <ObjectList<Quote, PagedQuery<QuoteQuery>>
        listId="billing.quotes"
        hashPrefix={hashPrefix}
        label={t('quotes.page.title')}
        object={t('billingUi.listObject.quotes')}
        columns={columns}
        defaultColumns={QUOTE_COLUMNS}
        source={{ kind: 'server', toServerQuery, load: pages.load, supports }}
        sourceKey={lockedOrgId}
        filterState={filterState}
        refreshToken={refreshToken}
        settledRows={settled}
        sortAllowed={sortAllowed}
        getRowId={getRowId}
        getRowLabel={(quote) => quoteName(t, quote)}
        openRowOnEnter
        allMatching={false}
        actions={actions}
        bulkBarInList={!!lockedOrgId}
        renderRowActions={canWrite ? (quote) => (
          <button
            type="button"
            onClick={() => void duplicateQuote(quote)}
            disabled={duplicatingId === quote.id}
            aria-disabled={lostCopy.waiting || undefined}
            aria-describedby={lostCopy.waiting ? 'quotes-duplicate-lost' : undefined}
            aria-label={t('quotes.page.duplicateAria', { quote: quote.quoteNumber ?? '' })}
            title={t('quotes.page.duplicate')}
            data-testid={`quotes-duplicate-${quote.id}`}
            className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:w-11"
          >
            {duplicatingId === quote.id
              ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
          </button>
        ) : undefined}
        onForbiddenChange={setForbidden}
        toolbar={(api) => (
          <FilterBar
            state={api}
            fields={fields}
            quickFilters={quickFilters}
            supports={supports}
            advanced={false}
            search={{ scope: t('quotes.page.filters.searchPlaceholder'), wait: false, maxLength: SEARCH_MAX_LENGTH }}
            testId="quotes-filter"
            testIds={filterPart}
          />
        )}
        states={{
          forbidden: <AccessDenied message={t('quotes.page.accessDenied')} />,
          empty: (
            <EmptyState
              title={t('quotes.page.empty.title')}
              description={t('quotes.page.empty.description')}
              testId="quotes-empty"
              action={canWrite ? (
                <button
                  type="button"
                  onClick={openCreate}
                  className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
                  data-testid="quotes-empty-new"
                >
                  {t('quotes.page.newQuote')}
                </button>
              ) : undefined}
            />
          ),
        }}
        testId="quotes"
      />

      <ConfirmDialog
        open={asked?.kind === 'send'}
        onClose={close}
        onConfirm={() => { close(); void runBulkQuotes('/quotes/bulk-send', t('quotes.page.bulk.sentVerb'), asked?.ids ?? []); }}
        title={t('quotes.page.bulkSend.title')}
        message={t('quotes.page.bulkSend.message', { count: asked?.ids.length ?? 0 })}
        variant="warning"
        confirmLabel={t('quotes.page.bulk.send')}
        confirmTestId="quotes-bulk-send-confirm"
      >
        {askedRecords('quotes-bulk-send-review', (quote) => (
          <span
            className={Number(quote.total) === 0 ? 'font-medium text-warning-foreground dark:text-warning' : undefined}
            title={Number(quote.total) === 0
              ? t('quotes.actions.sendConfirm.zeroTotalWarning', { zero: formatMoney(0, quote.currencyCode) })
              : undefined}
          >
            <QuoteAmount quote={quote} t={t} />
          </span>
        ))}
        <p className="mt-2 text-xs text-muted-foreground">{t('quotes.page.bulkSend.recipients')}</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={asked?.kind === 'delete'}
        onClose={close}
        onConfirm={() => { close(); void runBulkQuotes('/quotes/bulk-delete', t('quotes.page.bulk.deletedVerb'), asked?.ids ?? []); }}
        title={t('quotes.page.bulkDelete.title')}
        message={t('quotes.page.bulkDelete.message', { count: asked?.ids.length ?? 0 })}
        confirmLabel={t('quotes.page.bulk.deleteDrafts')}
        confirmTestId="quotes-bulk-delete-confirm"
      >
        {/* Quotes that are no drafts are skipped by the server: the line says which. */}
        {askedRecords('quotes-bulk-delete-review', (quote) => (
          quote.status === 'draft' ? <QuoteAmount quote={quote} t={t} /> : t('quotes.page.bulkDelete.skippedNotDraft')
        ))}
      </ConfirmDialog>

      {/* New-quote dialog */}
      <Dialog
        open={createOpen}
        onClose={requestCloseCreate}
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

          <LostDraftNotice lost={lostNew} id="quotes-create-lost" />
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={requestCloseCreate}
              disabled={creating}
              className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="button"
              onClick={() => void submitCreate()}
              disabled={!newOrgId}
              // Not `disabled`: the keyboard stays on it, and it says why it waits.
              aria-disabled={creating || lostNew.waiting || undefined}
              aria-describedby={lostNew.waiting ? 'quotes-create-lost' : undefined}
              data-testid="quotes-create-submit"
              className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {creating ? t('quotes.page.create.working') : t('quotes.page.create.submit')}
            </button>
          </div>
        </div>
      </Dialog>
      {discardCreateDialog}
    </div>
  );
}

// re-exported for tests that need the error type
export { ActionError };

export default QuotesPage;
