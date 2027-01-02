import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { formatNumber } from '../../lib/i18n/format';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { fetchAllSites, ListFetchError } from '@/lib/fetchAllSites';
import { organizationName } from '@/lib/organizationName';
import { fetchAllOrganizationsFrom } from '@/lib/fetchAllOrganizations';
import { useOrgStore } from '../../stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { runAction, handleActionError, ActionError } from '../../lib/runAction';
import { reportActionError } from '../../lib/reportActionError';
import { isUnknownOutcome, requireApiAnswer } from '../../lib/unknownOutcome';
import { usePermissions } from '../../lib/permissions';
import { useJwtClaims } from '../../lib/authScope';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { showToast } from '../shared/Toast';
import { useLegacyOrgIdHashNotice } from '@/hooks/useLegacyOrgIdHashNotice';
import BillablesExportCard from './BillablesExportCard';
import { BulkDeleteQuestion } from './BulkDeleteQuestion';
import { BulkIssueQuestion, type TimeChangesAnswer } from './BulkIssueQuestion';
import { ApproximateMoneyLine } from './shared/ApproximateMoneyLine';
import AccessDenied from '../shared/AccessDenied';
import { PageHeader } from '../shared/PageHeader';
import {
  type InvoiceSummary,
  formatMoney,
  amountsByCode,
  formatByCurrency,
} from './invoiceTypes';
import { gotNoAnswer, LostDraftNotice, useLostDraft } from './shared/lostDraft';
import { StatCard } from './shared/StatCard';
import { type BillingTotalsBase, type CurrencyAmount, useBillingTotals } from './shared/useBillingTotals';
import { TotalsUnavailableCard } from './shared/TotalsUnavailableCard';
import { StateRegion } from '../shared/states/StateRegion';
import { type CursorRequest, type PagedQuery, useCursorPages } from './shared/useCursorPages';
import { AskedRecords } from './shared/AskedRecords';
import { LeftOutWorkList, MissingRateList } from './shared/MissingRateList';
import { WorkOnDraftQuestion } from './shared/WorkOnDraftQuestion';
import { useBillingListFilter } from './shared/useBillingListFilter';
import { useAskedRows } from './shared/useAskedRows';
import { SEARCH_MAX_LENGTH } from './shared/usePagedBillingList';
import { showsStatusAlone, statusAlone, statusChips } from './shared/statusFilter';
import { INVOICE_COLUMNS, INVOICE_SORTS, invoiceColumns } from './invoiceColumns';
import { type InvoiceFilterParams, invoiceFilterFields, invoiceFilterParams, invoiceName, invoiceStateLabel, invoiceStatusLabel, invoiceFilterSupports, invoiceLegacyKeys } from './invoiceListFilter';
import { appendBillingListParams } from '../../lib/api/billingList';
import { NO_DRAFTS_SEEN, WORK_ON_DRAFT, countLeftOut, leftOutOf, workOnDraftsOf, type LeftOutWork, type WorkOnDrafts } from '../../lib/api/invoices';
import { FilterBar } from '../shared/filter/FilterBar';
import { ObjectList, type ListQueryState, type ObjectAction } from '../shared/list';
import { EmptyState } from '../shared/states';
import { useListScope } from './shared/useListScope';
import { usePageHistory } from '@/lib/usePageHistory';
import { BULK_ID_LIMIT } from '@breeze/shared';
import { currencyLabel, currencyOptions } from '../../lib/currencies';
import { useStableT } from '@/lib/i18n/useStableT';
import { ACCOUNTING_PROVIDER_NAMES, accountingPath, useActivePushProvider } from '../../lib/accountingProviders';
import { useCreateIntent } from '../../lib/keyboard/createIntent';
import { localDateInputValue } from '../../lib/localDate';
import type { BlockedCurrencyGroup, MissingRateEntry } from '../tickets/ticketWorkbenchTypes';

interface Organization {
  id: string;
  name: string;
}
interface Site {
  id: string;
  name: string;
}

interface HeldForHourBlock { count: number; hours: number }
interface AssembleResult {
  data: { id?: string; invoice?: { id?: string }; blockedByCurrency?: BlockedCurrencyGroup[]; missingRate?: MissingRateEntry[]; heldForHourBlock?: HeldForHourBlock; leftOut?: LeftOutWork };
}
/** What an assembly was asked with: "make another one" repeats exactly that. */
interface AssembleRequest { orgId: string; body: { siteId?: string; from: string; to: string; currencyCode?: string } }
/** A draft that exists, and the work that is not on it. */
interface LeftOut { draftId?: string; missingRate: MissingRateEntry[]; work?: LeftOutWork; notes: string[] }
/** Why nothing could be assembled. `of` is the work that was asked for, so that it is not shown for other work. */
interface Refused { of: string; blocked: BlockedCurrencyGroup[]; missingRate: MissingRateEntry[]; work?: LeftOutWork }

/** What the bulk actions answer; the lists come from the issue alone. */
interface BulkAnswer {
  succeeded: number;
  skipped: number;
  failed: number;
  /** Not issued: their hours were corrected and nobody answered for exactly those. */
  leftOutForHours?: string[];
  /** Still drafts, but with the hours of the timesheet: the issue after the takeover was refused. */
  hoursTakenNotIssued?: string[];
  /** Every one that was asked for and not issued, whatever the reason. */
  notIssued?: string[];
}

/** What GET /invoices is asked for, apart from the page. Every choice runs on the server, over every invoice. */
interface InvoiceQuery extends InvoiceFilterParams {
  orgId?: string;
  search?: string;
  sort?: string;
  dir?: 'asc' | 'desc';
}

function readInvoices({ status, from, to, orgId, ...rest }: CursorRequest<InvoiceQuery>, signal: AbortSignal): Promise<Response> {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  // Only the locked organization is named. The header's switcher owns every other
  // scope: fetchWithAuth adds it, and an `orgId` of the page's own would suppress that.
  if (orgId) params.set('orgId', orgId);
  appendBillingListParams(params, rest);
  return fetchWithAuth(`/invoices?${params.toString()}`, { signal });
}

const QUICK_STATUSES = ['draft', 'sent', 'overdue', 'paid'] as const;
const getRowId = (invoice: InvoiceSummary) => invoice.id;
const sortAllowed = (key: string) => INVOICE_SORTS.includes(key);
const filterPart = (part: string) => (part === 'search' ? 'invoices-search' : undefined);

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });
interface InvoiceTotals extends BillingTotalsBase {
  openCount: number;
  overdueCount: number;
  draftCount: number;
  outstanding: CurrencyAmount[];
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
  /** Its name, where the host knows it: then the organizations are not read. */
  lockedOrgName?: string;
}

export function InvoicesPage({ lockedOrgId, lockedOrgName }: InvoicesPageProps = {}) {
  usePageHistory();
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
  const [readOrgs, setOrgs] = useState<Organization[]>([]);
  const [orgsSettled, setOrgsSettled] = useState(false);
  // The host that knows its organization spares the read of them all.
  const orgNamed = Boolean(lockedOrgId && lockedOrgName);
  const orgs = useMemo(() => (lockedOrgId && lockedOrgName ? [{ id: lockedOrgId, name: lockedOrgName }] : readOrgs), [lockedOrgId, lockedOrgName, readOrgs]);
  // Surface (and strip) a leftover `#orgId=` from a pre-header-scoping bookmark
  // so it doesn't silently widen the invoice view to every org — but NOT in the
  // locked embed, where `#orgId=` (if present at all) is the host's own pin.
  useLegacyOrgIdHashNotice(t('common:layout.org.legacyFilterNotice'), !lockedOrgId);
  const scope = useListScope(lockedOrgId);

  // ---- the list: its filter is held here, for the cards above it ----------
  const hashPrefix = lockedOrgId ? 'invoices' : undefined;
  const legacyKeys = useMemo(() => invoiceLegacyKeys(hashPrefix ? `${hashPrefix}.` : ''), [hashPrefix]);
  const supports = useMemo(() => invoiceFilterSupports(t('billingUi.listFilter.statusAndDates')), [t]);
  const filterState = useBillingListFilter({ hashPrefix, legacyKeys, supports });

  const pages = useCursorPages<InvoiceSummary, InvoiceQuery>(readInvoices, scope);
  const toServerQuery = useCallback(({ filter, search, sort, page, pageSize }: ListQueryState): PagedQuery<InvoiceQuery> => ({
    params: {
      ...invoiceFilterParams(filter),
      orgId: lockedOrgId,
      search: search.trim().slice(0, SEARCH_MAX_LENGTH) || undefined,
      sort: sort?.key,
      dir: sort?.dir,
    },
    page,
    pageSize,
  }), [lockedOrgId]);

  // A 403 is a permission denial, not a load failure: the page then shows only that.
  const [forbidden, setForbidden] = useState(false);
  const { totals, failed: totalsFailed, loading: totalsLoading, reload: reloadTotals } = useBillingTotals<InvoiceTotals>('invoices', lockedOrgId, scope);
  const [refreshToken, setRefreshToken] = useState(0);
  // After a change: the rows and the totals above them.
  const refresh = useCallback(() => {
    pages.forget();
    setRefreshToken((n) => n + 1);
    reloadTotals();
  }, [pages, reloadTotals]);
  /** A figure opens its rows: both are read again, so that they are of the same moment. */
  const showStatus = (status: string) => {
    if (showsStatusAlone(filterState, status)) { refresh(); return; }
    // The new filter reads the list: a refresh beside it would read the one before once more.
    pages.forget();
    filterState.replace(statusAlone(status));
    reloadTotals();
  };

  const { asked, ask, close, settled, untick } = useAskedRows<'issue' | 'void' | 'delete', InvoiceSummary>(scope, pages.rowsOf);
  const bulkRunning = useRef(false);
  const [bulkBusy, setBulkBusy] = useState(false);

  // Bulk void dialog state
  const [voidReason, setVoidReason] = useState('');
  const voidGuard = useDiscardGuard({ dirty: asked?.kind === 'void' && voidReason !== '', busy: bulkBusy, onClose: close });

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
  // What the API refused to assemble (409 ALL_BLOCKED_BY_CURRENCY, each group
  // becomes an "assemble in <code>" shortcut, or ALL_MISSING_RATE). Cleared on every submit.
  const [refused, setRefused] = useState<Refused | null>(null);
  const [leftOut, setLeftOut] = useState<LeftOut | null>(null);
  const leftOutCount = (leftOut?.missingRate.length ?? 0) + countLeftOut(leftOut?.work);
  // The work is on a draft already, and nothing was made yet.
  const [onDraft, setOnDraft] = useState<{ drafts: WorkOnDrafts; request: AssembleRequest } | null>(null);
  // Counts the openings of the dialog: a question is for the one it was pressed in.
  const assembleTurn = useRef(0);
  const lostBlank = useLostDraft<InvoiceSummary>(useAuthStore((s) => s.user?.id), assembleOpen && mode === 'blank');
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  // What the dialog shows now: a draft that is found late is only opened from the form that asked for it.
  const formNow = useRef('');
  formNow.current = assembleOpen ? [mode, assembleOrgId, assembleSiteId].join('|') : '';
  // The page was left: nothing found later opens over the next one.
  useEffect(() => () => { refreshRef.current = () => undefined; formNow.current = ''; }, []);
  const blankWaits = mode === 'blank' && lostBlank.waiting;
  const closeAssemble = useCallback(() => { assembleTurn.current += 1; setAssembleOpen(false); }, []);
  const assembleWork = [assembleOrgId, assembleSiteId, assembleFrom, assembleTo].join('|');
  const shownRefusal = mode === 'assemble' && refused?.of === assembleWork ? refused : null;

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
      const messageNow = () => stableT('invoicesPage.errors.loadOrganizations');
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
    setRefused(null);
    setOnDraft(null);
    assembleTurn.current += 1;
    if (!lostBlank.waiting) lostBlank.clear();
    setAssembleOpen(true);
    if (contextOrgId) void loadAssembleSites(contextOrgId);
  }, [loadAssembleSites, lockedOrgId, lostBlank]);

  // "c then i" from anywhere lands here with a create intent. Only the
  // standalone list answers it, not an org-record embed.
  useCreateIntent('invoice', openAssemble, can('invoices', 'write') && !lockedOrgId);

  // `currencyOverride` lets the blocked-group shortcut re-submit in the same
  // tick it sets the select — the state write alone would not be visible to
  // this closure yet.
  // `again` is the answer "make another one": the same request, with the drafts that were shown.
  const submitDialog = useCallback(async (currencyOverride?: string, again?: { drafts: WorkOnDrafts; request: AssembleRequest }) => {
    if (assembling || blankWaits || !assembleOrgId) return;
    if (mode === 'assemble' && !again && (!assembleFrom || !assembleTo)) return;
    const turn = assembleTurn.current;
    const request: AssembleRequest = again?.request ?? {
      orgId: assembleOrgId,
      body: { siteId: assembleSiteId || undefined, from: assembleFrom, to: assembleTo, currencyCode: (currencyOverride ?? assembleCurrency) || undefined },
    };
    setAssembling(true);
    setRefused(null);
    if (mode === 'blank') lostBlank.clear();
    const pressedAt = Date.now();
    const asked = formNow.current;
    try {
      const result = await runAction<AssembleResult>({
        request: () =>
          mode === 'assemble'
            ? fetchWithAuth(`/orgs/${request.orgId}/invoices/assemble`, {
                method: 'POST',
                body: JSON.stringify({ ...request.body, draftsSeen: again?.drafts.seen ?? NO_DRAFTS_SEEN }),
              })
            : fetchWithAuth('/invoices', {
                method: 'POST',
                body: JSON.stringify({ orgId: assembleOrgId, siteId: assembleSiteId || undefined }),
              }),
        errorFallback: mode === 'assemble'
          ? t('invoicesPage.dialog.assembleError')
          : t('invoicesPage.dialog.createError'),
        successMessage: mode === 'assemble' ? t('invoicesPage.dialog.assembleSuccess') : t('invoicesPage.dialog.createSuccess'),
        // Asked about below; a person who has closed the dialog meanwhile gets a message instead.
        suppressErrorToast: (status, code, body) => (mode === 'blank' ? isUnknownOutcome(status, code, body) : code === WORK_ON_DRAFT && turn === assembleTurn.current),
        parseSuccess: (data) => (mode === 'blank' ? requireApiAnswer(data) : data) as AssembleResult,
        friendly: (code) => (code === WORK_ON_DRAFT ? t('workOnDraft.notMade') : undefined),
        onUnauthorized: UNAUTHORIZED,
      });
      setOnDraft(null);
      closeAssemble();
      // assemble nests under data.invoice.id; blank create returns the row at data.id.
      const newId = result?.data?.invoice?.id ?? result?.data?.id;
      // Work that is not on this draft: say so, since the draft itself gives no hint.
      const notes = (result?.data?.blockedByCurrency ?? [])
        .map((g) => t('invoicesPage.dialog.blockedByCurrency', { count: g.count, code: g.currencyCode }));
      // Entries inside a block-hours window are held until the block period closes (#4547).
      const held = result?.data?.heldForHourBlock;
      if (held && held.count > 0) {
        notes.push(t('invoicesPage.dialog.heldForHourBlock', { count: held.count, hours: formatNumber(Number(held.hours), { maximumFractionDigits: 2 }) }));
      }
      const missingRate = result?.data?.missingRate ?? [];
      const work = result?.data?.leftOut;
      if (missingRate.length > 0 || countLeftOut(work) > 0) {
        // Somebody has to act, or these hours are never billed: stay and list them.
        setLeftOut({ draftId: newId, missingRate, work, notes });
        refresh();
        return;
      }
      for (const message of notes) showToast({ type: 'warning', message });
      if (newId) void navigateTo(`/billing/invoices/${newId}`);
      else refresh();
    } catch (err) {
      const drafts = workOnDraftsOf(err);
      if (drafts) {
        // Nothing was made. Not asked of a person who has closed the dialog meanwhile.
        if (turn === assembleTurn.current) setOnDraft({ drafts, request });
        return;
      }
      setOnDraft(null);
      if (mode === 'blank' && gotNoAnswer(err)) {
        await lostBlank.look({
          pressedAt,
          read: () => fetchWithAuth(`/invoices?${new URLSearchParams({ orgId: assembleOrgId, status: 'draft', limit: '50' })}`),
          matches: (row) => row.status === 'draft' && row.orgId === assembleOrgId && (row.siteId ?? null) === (assembleSiteId || null)
            && !row.replacesInvoiceId && Number(row.total) === 0,
          onMissing: () => refreshRef.current(),
          onFound: (row) => {
            showToast({ type: 'success', message: t('invoicesPage.dialog.createSuccess') });
            // Closed, or another invoice is asked for in it: the draft is in the list, and the person stays.
            if (formNow.current !== asked) { refreshRef.current(); return; }
            closeAssemble();
            void navigateTo(`/billing/invoices/${row.id}`);
          },
        });
        return;
      }
      const work = leftOutOf(err);
      if (err instanceof ActionError && (err.code === 'ALL_BLOCKED_BY_CURRENCY' || err.code === 'ALL_MISSING_RATE')) {
        // runAction already toasted the server's explanation; keep the dialog
        // open and surface the per-currency shortcuts and the entries without a rate.
        const details = (err.body as { details?: { blockedByCurrency?: BlockedCurrencyGroup[]; missingRate?: MissingRateEntry[] } } | undefined)?.details;
        setRefused({ of: assembleWork, blocked: details?.blockedByCurrency ?? [], missingRate: details?.missingRate ?? [], work });
        return;
      }
      if (err instanceof ActionError && err.code === 'NOTHING_TO_INVOICE') {
        if (countLeftOut(work) > 0) setRefused({ of: assembleWork, blocked: [], missingRate: [], work });
        // runAction already toasted the server's message; say WHY when the work is merely held for a block.
        const held = (err.body as { details?: { heldForHourBlock?: HeldForHourBlock } } | undefined)?.details?.heldForHourBlock;
        if (held && held.count > 0) {
          showToast({ type: 'warning', message: t('invoicesPage.dialog.heldForHourBlock', { count: held.count, hours: formatNumber(Number(held.hours), { maximumFractionDigits: 2 }) }) });
          return;
        }
      }
      handleActionError(err, t('invoicesPage.dialog.createGenericError'));
    } finally {
      setAssembling(false);
    }
  }, [assembling, mode, assembleOrgId, assembleSiteId, assembleFrom, assembleTo, assembleWork, assembleCurrency, blankWaits, lostBlank, closeAssemble, refresh, t]);

  const runBulkInvoices = useCallback(
    async (path: string, verb: string, ids: string[], extraBody?: Record<string, unknown>, onDone?: (data: BulkAnswer) => string[]): Promise<boolean> => {
      if (ids.length === 0 || bulkRunning.current) return false;
      bulkRunning.current = true;
      setBulkBusy(true);
      try {
        const result = await runAction<{ data: BulkAnswer }>({
          request: () => fetchWithAuth(path, { method: 'POST', body: JSON.stringify({ ids, ...extraBody }) }),
          errorFallback: t('invoicesPage.bulk.failed', { verb }),
          suppressErrorToast: isUnknownOutcome,
          parseSuccess: (data) => requireApiAnswer(data) as { data: BulkAnswer },
          onUnauthorized: UNAUTHORIZED,
        });
        const { succeeded, skipped, failed } = result.data;
        showToast(
          skipped + failed > 0
            ? { type: 'warning', message: t('invoicesPage.bulk.partial', { succeeded, verb, skipped, failedText: failed ? t('invoicesPage.bulk.failedSuffix', { failed }) : '' }) }
            : { type: 'success', message: t('invoicesPage.bulk.success', { succeeded, verb }) },
        );
        const open = new Set(onDone?.(result.data));
        untick(ids.filter((id) => !open.has(id)));
        refresh();
        return true;
      } catch (err) {
        if (reportActionError(err, t('invoicesPage.bulk.failed', { verb }))) {
          // It may have been carried out: the question and the ticks go, so that it is not sent a second time by a habit.
          close();
          untick(ids);
          refresh();
        }
        return false;
      } finally {
        bulkRunning.current = false;
        setBulkBusy(false);
      }
    },
    [close, untick, refresh, t],
  );

  const scopeNow = useRef(scope);
  useEffect(() => { scopeNow.current = scope; }, [scope]);
  const issueSelected = (ids: string[], timeChanges: TimeChangesAnswer[]) => {
    // From the question: after a switch of the organization the list no longer knows these invoices.
    const names = new Map((asked?.rows ?? []).map((inv) => [inv.id, `${invoiceName(t, inv)} (${orgName(inv.orgId)})`]));
    const named = (of: string[]) => of.map((id) => names.get(id) ?? id.slice(0, 8)).join(', ');
    void runBulkInvoices(
      '/invoices/bulk-issue', t('invoicesPage.bulk.issuedVerb'), ids, timeChanges.length > 0 ? { timeChanges } : undefined,
      ({ leftOutForHours = [], hoursTakenNotIssued = [], notIssued = [] }) => {
        const say = (message: string) => showToast({ type: 'warning', message });
        const refused = notIssued.filter((id) => !leftOutForHours.includes(id) && !hoursTakenNotIssued.includes(id));
        if (refused.length > 0) say(t('invoicesPage.bulkIssue.notIssuedNamed', { names: named(refused) }));
        if (hoursTakenNotIssued.length > 0) say(t('invoicesPage.bulkIssue.hours.takenNotIssued', { names: named(hoursTakenNotIssued) }));
        if (leftOutForHours.length > 0) {
          // Hours that nobody was asked about: these are still drafts, and are named in a new question.
          if (scopeNow.current === scope) ask('issue', leftOutForHours);
          else say(t('invoicesPage.bulkIssue.hours.leftOutNamed', { names: named(leftOutForHours) }));
        }
        // These stay ticked, so that they can be opened, mended and issued again.
        return [...leftOutForHours, ...hoursTakenNotIssued, ...refused];
      },
    );
  };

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
  const pushSelectedToAccounting = useCallback(async (invoiceIds: string[]) => {
    if (invoiceIds.length === 0 || !pushProvider || bulkRunning.current) return;
    const providerName = ACCOUNTING_PROVIDER_NAMES[pushProvider];
    bulkRunning.current = true;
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
      untick(invoiceIds);
    } catch (err) {
      handleActionError(err, t('invoicesPage.bulk.providerFailed', { provider: providerName }));
    } finally {
      bulkRunning.current = false;
      setBulkBusy(false);
    }
  }, [untick, t, pushProvider]);

  // ---- outstanding summary: the server's totals of the whole book ---------
  const outstanding = useMemo(() => amountsByCode(totals?.outstanding), [totals]);

  const columns = useMemo(() => invoiceColumns(t, orgName, !lockedOrgId), [t, orgName, lockedOrgId]);
  const fields = useMemo(() => invoiceFilterFields(t), [t]);
  const quickFilters = useMemo(() => statusChips(QUICK_STATUSES, (status) => invoiceStatusLabel(t, status)), [t]);

  // Every ticked invoice is sent: the server decides which ones it can act on, and the answer counts the others.
  const bulkAction = (id: string, label: string, destructive: boolean, run: (ids: string[]) => void): ObjectAction<InvoiceSummary, PagedQuery<InvoiceQuery>> => ({
    id,
    label,
    appliesTo: () => true,
    maxTargets: BULK_ID_LIMIT,
    overCapReason: t('invoicesPage.bulk.limit', { limit: BULK_ID_LIMIT }),
    blockedReason: bulkBusy ? t('invoicesPage.dialog.working') : undefined,
    confirm: destructive ? 'destructive' : 'none',
    surfaces: ['bulk'],
    run: async (targets) => { if (targets.mode === 'ids') run(targets.ids); },
  });
  const actions = [
    ...(can('invoices', 'send') ? [
      bulkAction('issue', t('invoicesPage.bulk.issue'), false, (ids) => ask('issue', ids)),
      bulkAction('void', t('invoicesPage.bulk.void'), true, (ids) => { setVoidReason(''); ask('void', ids); }),
    ] : []),
    ...(canOfferBulkPush && pushProvider ? [bulkAction(pushProvider, t('invoicesPage.bulk.pushToProvider', { provider: ACCOUNTING_PROVIDER_NAMES[pushProvider] }), false, (ids) => void pushSelectedToAccounting(ids))] : []),
    ...(can('invoices', 'write') ? [bulkAction('delete', t('invoicesPage.bulk.deleteDrafts'), true, (ids) => ask('delete', ids))] : []),
  ];

  // What the open question is about: each invoice by its number, with its state and amount.
  const askedRecords = asked && (
    <AskedRecords
      testId="invoices-bulk-review"
      records={asked.rows.map((inv) => ({
        id: inv.id,
        name: invoiceName(t, inv),
        org: orgName(inv.orgId),
        detail: <>{invoiceStateLabel(t, inv)} · {formatMoney(inv.total, inv.currencyCode)}</>,
      }))}
    />
  );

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
      {!forbidden && (lockedOrgId ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">{t('invoicesPage.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('invoicesPage.subtitle')}</p>
          </div>
          <div className="flex items-center gap-2">{headerActions}</div>
        </div>
      ) : (
        <PageHeader title={t('invoicesPage.title')} description={t('invoicesPage.subtitle')} actions={headerActions} headingTestId="invoices-heading" />
      ))}

      {/* Outstanding summary */}
      {!forbidden && (
      <StateRegion label={t('invoicesPage.stats.outstanding')} className="empty:hidden">
      {totals !== null && totals.totalCount > 0 && (
        <div className="flex flex-wrap gap-3" data-testid="invoices-outstanding-strip">
          <StatCard
            label={t('invoicesPage.stats.outstanding')}
            value={formatByCurrency(outstanding, totals.fallbackCurrencyCode)}
            hint={t('invoicesPage.stats.open', { count: totals.openCount })}
            detail={<ApproximateMoneyLine byCurrency={outstanding} testId="invoices-outstanding-approx" />}
            onClick={() => showStatus('open')}
            active={showsStatusAlone(filterState, 'open')}
            testId="invoices-outstanding-card"
          />
          {totals.draftCount > 0 && (
            <StatCard
              label={t('invoicesPage.stats.drafts')}
              value={totals.draftCount}
              hint={t('invoicesPage.stats.notYetIssued')}
              onClick={() => showStatus('draft')}
              active={showsStatusAlone(filterState, 'draft')}
              testId="invoices-drafts-card"
            />
          )}
          {totals.overdueCount > 0 && (
            <StatCard
              label={t('invoicesPage.stats.overdue')}
              value={totals.overdueCount}
              hint={t('invoicesPage.stats.needsFollowUp')}
              tone="destructive"
              onClick={() => showStatus('overdue')}
              active={showsStatusAlone(filterState, 'overdue')}
              testId="invoices-overdue-card"
            />
          )}
        </div>
      )}
      {totalsFailed && (
        <TotalsUnavailableCard label={t('invoicesPage.stats.outstanding')} loading={totalsLoading} onRetry={reloadTotals} testIdPrefix="invoices" />
      )}
      </StateRegion>
      )}

      <ObjectList<InvoiceSummary, PagedQuery<InvoiceQuery>>
        listId="billing.invoices"
        hashPrefix={hashPrefix}
        label={t('invoicesPage.title')}
        object={t('billingUi.listObject.invoices')}
        columns={columns}
        defaultColumns={INVOICE_COLUMNS}
        source={{ kind: 'server', toServerQuery, load: pages.load, supports }}
        sourceKey={lockedOrgId}
        filterState={filterState}
        refreshToken={refreshToken}
        settledRows={settled}
        sortAllowed={sortAllowed}
        getRowId={getRowId}
        getRowLabel={(invoice) => invoiceName(t, invoice)}
        openRowOnEnter
        allMatching={false}
        actions={actions}
        bulkInlineCount={4}
        bulkBarInList={!!lockedOrgId}
        onForbiddenChange={setForbidden}
        toolbar={(api) => (
          <FilterBar
            state={api}
            fields={fields}
            quickFilters={quickFilters}
            supports={supports}
            advanced={false}
            search={{ scope: t('invoicesPage.filters.searchPlaceholder'), wait: false, maxLength: SEARCH_MAX_LENGTH }}
            testId="invoices-filter"
            testIds={filterPart}
          />
        )}
        states={{
          forbidden: <AccessDenied message={t('invoicesPage.accessDenied')} />,
          empty: (
            <EmptyState
              title={t('invoicesPage.empty.title')}
              description={t('invoicesPage.empty.description')}
              testId="invoices-empty"
              action={can('invoices', 'write') ? (
                <button
                  type="button"
                  onClick={openAssemble}
                  className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
                  data-testid="invoices-empty-new"
                >
                  {t('invoicesPage.newInvoice')}
                </button>
              ) : undefined}
            />
          ),
        }}
        testId="invoices"
      />

      {/* Bulk void dialog */}
      <Dialog open={asked?.kind === 'void'} onClose={voidGuard.requestClose} title={t('invoicesPage.bulkVoid.title')} labelledBy="invoices-bulk-void-title" maxWidth="md" className="p-6">
        <div className="space-y-4" data-testid="invoices-bulk-void-dialog">
          <div>
            <h2 id="invoices-bulk-void-title" className="text-lg font-semibold">{t('invoicesPage.bulkVoid.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('invoicesPage.bulkVoid.description')}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('invoicesPage.bulkVoid.contractNote', { reissue: t('invoiceDetail.void.reissue') })}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('invoicesPage.bulkVoid.quoteNote', { reissue: t('invoiceDetail.void.reissue') })}
            </p>
          </div>
          {askedRecords}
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
              onClick={voidGuard.requestClose}
              className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="button"
              onClick={async () => { const ok = await runBulkInvoices('/invoices/bulk-void', t('invoicesPage.bulk.voidedVerb'), asked?.ids ?? [], { reason: voidReason.trim() }); if (ok) close(); }}
              disabled={!voidReason.trim() || bulkBusy}
              data-testid="invoices-bulk-void-submit"
              className="inline-flex items-center justify-center rounded-md border border-destructive/40 px-4 py-2 text-sm font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
            >
              {t('invoicesPage.bulkVoid.submit')}
            </button>
          </div>
        </div>
      </Dialog>
      {voidGuard.discardDialog}

      <BulkIssueQuestion
        asked={asked?.kind === 'issue' ? asked : null}
        records={askedRecords}
        orgName={orgName}
        canTakeOver={can('invoices', 'write')}
        onClose={close}
        onIssue={issueSelected}
      />

      <BulkDeleteQuestion
        asked={asked?.kind === 'delete' ? asked : null}
        records={askedRecords}
        orgName={orgName}
        onClose={close}
        onDelete={(ids) => void runBulkInvoices('/invoices/bulk-delete', t('invoicesPage.bulk.deletedVerb'), ids)}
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
        onClose={closeAssemble}
        title={t('invoicesPage.dialog.title')}
        labelledBy="invoices-assemble-title"
        maxWidth="lg"
        className="max-h-[90vh] overflow-y-auto p-6"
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
            {t('invoicesPage.dialog.siteOnInvoice')}
            <select
              value={assembleSiteId}
              onChange={(e) => setAssembleSiteId(e.target.value)}
              data-testid="invoices-assemble-site"
              disabled={!assembleOrgId || assembleSites.length === 0}
              className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-50"
            >
              <option value="">{t('invoicesPage.dialog.noSite')}</option>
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

          {shownRefusal && shownRefusal.blocked.length > 0 && (
            <div
              className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
              data-testid="invoices-assemble-blocked"
              role="status"
            >
              <p>{t('invoicesPage.dialog.allBlockedByCurrency')}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {shownRefusal.blocked.map((g) => (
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
          {shownRefusal && shownRefusal.missingRate.length > 0 && (
            <div className="space-y-2 text-sm" role="status">
              <p>{t('invoicesPage.leftOut.notAssembled')}</p>
              <MissingRateList entries={shownRefusal.missingRate} testIdPrefix="invoices-assemble" />
            </div>
          )}
          {/* Always there: a screen reader says what arrives in it, not a region that appears. */}
          <div className={shownRefusal?.work ? 'space-y-3 text-sm' : 'sr-only'} role="status">
            {shownRefusal?.work && <LeftOutWorkList work={shownRefusal.work} testIdPrefix="invoices-assemble" />}
          </div>

          {mode === 'blank' && <LostDraftNotice lost={lostBlank} id="invoices-blank-lost" />}
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={closeAssemble}
              className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              {t('common:actions.cancel')}
            </button>
            {can('invoices', 'write') && (
              <button
                type="button"
                onClick={() => void submitDialog()}
                disabled={!assembleOrgId || (mode === 'assemble' && (!assembleFrom || !assembleTo))}
                // Not `disabled`: the keyboard stays on it, and it says why it waits.
                aria-disabled={assembling || blankWaits || undefined}
                aria-describedby={blankWaits ? 'invoices-blank-lost' : undefined}
                data-testid="invoices-assemble-submit"
                className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                {assembling ? t('invoicesPage.dialog.working') : mode === 'assemble' ? t('invoicesPage.dialog.assemble') : t('invoicesPage.dialog.createDraft')}
              </button>
            )}
          </div>
        </div>
      </Dialog>

      <WorkOnDraftQuestion
        onDrafts={onDraft?.drafts ?? null}
        busy={assembling}
        onClose={() => setOnDraft(null)}
        onMakeAnother={() => { if (onDraft) void submitDialog(undefined, onDraft); }}
      />

      {/* The draft exists, but some time is not on it */}
      <Dialog
        open={leftOut !== null}
        onClose={() => setLeftOut(null)}
        title={t('invoicesPage.leftOut.title', { count: leftOutCount })}
        labelledBy="invoices-left-out-title"
        // The list exists only here, and assembling again would make a second draft.
        dismissOnBackdrop={false}
        className="max-h-[90vh] overflow-y-auto p-6"
      >
        {leftOut && (
          <div className="space-y-4 text-sm" data-testid="invoices-left-out">
            <h2 id="invoices-left-out-title" className="text-base font-semibold">
              {t('invoicesPage.leftOut.title', { count: leftOutCount })}
            </h2>
            {leftOut.missingRate.length > 0 ? (
              <>
                <p>{t('invoicesPage.leftOut.explanation')}</p>
                <MissingRateList entries={leftOut.missingRate} testIdPrefix="invoices-left-out" />
              </>
            ) : <p>{t('leftOutWork.draftMade')}</p>}
            {leftOut.work && <LeftOutWorkList work={leftOut.work} testIdPrefix="invoices-left-out" />}
            {leftOut.notes.map((note) => <p key={note}>{note}</p>)}
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => setLeftOut(null)}
                data-testid="invoices-left-out-close"
                className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
              >
                {t('common:actions.close')}
              </button>
              {leftOut.draftId && (
                <a
                  href={`/billing/invoices/${leftOut.draftId}`}
                  data-testid="invoices-left-out-open-draft"
                  className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                >
                  {t('invoicesPage.leftOut.openDraft')}
                </a>
              )}
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}


// re-exported for tests that need the error type
export { ActionError };

export default InvoicesPage;
