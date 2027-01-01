import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { fetchTicketConfig, type TicketConfig } from '@/lib/ticketConfigApi';
import { fetchWithAuth } from '@/stores/auth';
import FieldHeldState from '../../tickets/FieldHeldState';
import TicketFilterBar, { type TicketFilterBarProps } from '../../tickets/TicketFilterBar';
import TicketQueueList, { queueOptionId, queueRowHasFocus } from '../../tickets/TicketQueueList';
import { SortedByDueDate } from '../../tickets/TicketRowSummary';
import { heldFilterField, normalizeTicketFilter, ticketFilterSupports, ticketListQuery, withoutField } from '../../tickets/ticketFilterQuery';
import { isTicketSort, type TicketSort } from '../../tickets/ticketsPageHash';
import { ticketDisplayNumber, type TicketSummary } from '../../tickets/ticketConfig';
import { useTicketRowActions } from '../../tickets/ticketRowActions';
import { assignTicketToMe, deleteTicket } from '../../tickets/ticketRowRequests';
import { usePermissions } from '@/lib/permissions';
import { pageFromHash, pageToHash, useHashParam } from '@/lib/useHashParam';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import ReadFailed from '../../shared/ReadFailed';
import { UnreadableFilterState } from '../../shared/filter/UnreadableFilterState';
import { useListFilterHash } from '../../shared/filter/useListFilterHash';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../../shared/OverflowTabs';
import { StateRegion } from '../../shared/states/StateRegion';
import { lastPage, ListPager } from '../../shared/list/ListPager';
import { useLatest, type OrgFetch } from './orgRecordFetch';
import type { ServiceManagementMode } from './orgRecordTabs';

export interface OrgTicketsTabProps {
  orgId: string;
  orgFetch: OrgFetch;
  /** The partner's Service Management mode. Tickets are made and changed here only when it is `native`, as the Tickets page does. */
  mode?: ServiceManagementMode;
  /** A ticket was assigned or deleted: what counts the tickets of the organization reads again. */
  onChanged?: () => void;
}

type StatusTab = 'open' | 'all' | 'closed';
const STATUS_TABS: readonly StatusTab[] = ['open', 'all', 'closed'] as const;

/** `All` takes every status, as the archived queue does: the one tab of the Tickets page without a status of its own. */
const FILTER_TAB = { open: 'open', closed: 'closed', all: 'archived' } as const;
/** The order a tab has until another is chosen. */
const OWN_SORT: Record<StatusTab, TicketSort> = { open: 'triage', closed: 'newest', all: 'newest' };

const TAB_TEST_ID = 'org-tickets-tab-';

const PAGE_SIZE = 50;
/** `listTicketsQuerySchema` refuses a longer search. */
const SEARCH_MAX = 200;
/** The list waits this long after the last key of a search. */
const SEARCH_WAIT_MS = 300;

/** Who and what the tickets can be filtered by, by name. What cannot be read is not offered. */
function useFilterNames(mayReadUsers: boolean): Pick<TicketFilterBarProps, 'categories' | 'assignees'> {
  const [categories, setCategories] = useState<TicketFilterBarProps['categories']>([]);
  const [assignees, setAssignees] = useState<TicketFilterBarProps['assignees']>(null);
  useEffect(() => {
    let current = true;
    // Both are of the caller's own team, not of one organization, so neither is pinned.
    const read = async <T,>(path: string, set: (rows: T[]) => void) => {
      try {
        const res = await fetchWithAuth(path);
        if (!res.ok) return;
        const body = (await res.json()) as { data?: unknown };
        if (current && Array.isArray(body?.data)) set(body.data as T[]);
      } catch (err) {
        console.warn(`[OrgTicketsTab] ${path} could not be read; its filter is not offered`, err);
      }
    };
    void read('/ticket-categories', setCategories);
    if (mayReadUsers) void read('/users', setAssignees);
    return () => {
      current = false;
    };
  }, [mayReadUsers]);
  return { categories, assignees };
}

/** `'failed'` = a genuine load error (network/non-2xx other than 403);
 *  `'forbidden'` = the caller lacks `tickets:read` for this org — retrying
 *  cannot succeed, so it gets its own non-retryable message (mirrors the
 *  `forbidden` state InvoicesPage/QuotesPage already carry). */
type LoadOutcome = { rows: TicketSummary[]; total: number | null } | 'failed' | 'forbidden';

/**
 * The record's Tickets tab (#5075 W03).
 *
 * Every request is pinned to the record's org via `orgFetch`, never the
 * ambient switcher — same guarantee OrgOverviewTab's feeds hold.
 *
 * `GET /ticket-config` is deliberately fetched through the shared, ambient-
 * scoped `fetchTicketConfig()` cache rather than `orgFetch`: ticket
 * configuration (custom statuses, priority labels) is partner-wide, not
 * per-org, so pinning it to this org would just bypass the module cache for a
 * result that's identical either way.
 */
export default function OrgTicketsTab(props: OrgTicketsTabProps) {
  // A list of its own for each organization: nothing of the one before stays, nor its late answer.
  return <OrgTicketList key={props.orgId} {...props} />;
}

function OrgTicketList({ orgId, orgFetch, mode = 'native', onChanged }: OrgTicketsTabProps) {
  const { t } = useTranslation('organizations');
  const { t: tTickets } = useTranslation('tickets');
  const native = mode === 'native';
  // In the address, so a reload and a copied link show the same tickets.
  const [statusParam, setStatusParam] = useHashParam('tickets.status');
  const [sortParam, setSortParam] = useHashParam('tickets.sort');
  const [mergedParam, setMergedParam] = useHashParam('tickets.merged');
  const showMerged = mergedParam === '1';
  const [pageParam, setPageParam] = useHashParam('tickets.page');
  const tab: StatusTab = STATUS_TABS.find((id) => id === statusParam) ?? 'open';
  const page = pageFromHash(pageParam);
  const setPage = useCallback((next: number) => setPageParam(pageToHash(next)), [setPageParam]);
  const sort = isTicketSort(sortParam) ? sortParam : OWN_SORT[tab];

  const { can } = usePermissions();
  const { categories, assignees } = useFilterNames(can('users', 'read'));
  // One rule for what the bar offers and what the list is asked for.
  const supports = useMemo(() => ticketFilterSupports(t, FILTER_TAB[tab]), [t, tab]);
  const hash = useListFilterHash({ hashPrefix: 'tickets', supports });
  const { ready, held, setSearch, setFilter, clearFilters } = hash;
  const filter = useMemo(() => normalizeTicketFilter(hash.filter), [hash.filter]);
  const heldField = held && filter ? heldFilterField(filter, supports) : undefined;
  const search = hash.search.slice(0, SEARCH_MAX);
  const bar = useMemo(
    () => ({ ...hash, filter, search, setSearch: (next: string) => setSearch(next.slice(0, SEARCH_MAX)) }),
    [hash, filter, search, setSearch],
  );

  // The search the list was asked for; null until the address has been read.
  const [asked, setAsked] = useState<string | null>(null);
  const wanted = search.trim();
  useEffect(() => {
    if (!ready) return undefined;
    if (asked === null || wanted === '') {
      setAsked(wanted);
      return undefined;
    }
    const timer = setTimeout(() => setAsked(wanted), SEARCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [ready, wanted, asked === null]);

  const [tickets, setTickets] = useState<TicketSummary[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<'failed' | 'forbidden' | null>(null);
  const [config, setConfig] = useState<TicketConfig | null>(null);
  const ticketsLatest = useLatest<LoadOutcome>();
  // The rows stay on screen although they could not be read again after an action.
  const [stale, setStale] = useState(false);
  /** The request whose answer is on screen. */
  const shownFor = useRef<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const rowsNow = useRef(tickets);
  rowsNow.current = tickets;

  /** Draws these rows. When that takes the row with the keyboard focus away, the next one takes it. */
  const draw = useCallback((rows: TicketSummary[], count: number | null, failure: 'failed' | 'forbidden' | null = null) => {
    const before = rowsNow.current;
    const place = before.findIndex((row) => queueRowHasFocus(row.id));
    flushSync(() => {
      setTickets(rows);
      setTotal(count);
      setError(failure);
    });
    const stays = (row: TicketSummary) => rows.some((other) => other.id === row.id);
    if (place < 0 || stays(before[place]!)) return;
    const next = before.slice(place + 1).find(stays) ?? before.slice(0, place).reverse().find(stays);
    (next ? document.getElementById(queueOptionId(next.id)) : heading.current)?.focus({ preventScroll: true });
  }, []);

  /** `quiet`: after an action on a row. What is on screen stays until the answer is there. */
  const load = useCallback(async (quiet = false) => {
    // Nothing is read without a filter that cannot be asked for: its tickets would be others.
    // Nor while a search waits for the next key: the answer would be to the one before.
    if (asked !== wanted || held) return;
    if (!quiet) {
      setLoading(true);
      setError(null);
      setStale(false);
    }
    const params = new URLSearchParams(ticketListQuery({ tab: tab === 'all' ? 'open' : tab, filter, search: asked, sort, showMerged, siteId: undefined }));
    if (tab === 'all') params.delete('statusGroup');
    // The endpoint's own order; the closed tab's query names another.
    if (sort === 'triage') params.delete('sort');
    params.set('limit', String(PAGE_SIZE));
    params.set('page', String(page));
    const request = params.toString();
    // The `.catch` is chained INSIDE the promise handed to `run` — not after
    // it — so a rejection from an already-superseded request (e.g. the user
    // flipped tabs again while this one was still in flight) is caught before
    // `useLatest`'s seq/mounted check runs, and is correctly dropped as stale
    // rather than clobbering a newer, successful render with a stale error.
    const result = await ticketsLatest.run(
      orgFetch(`/tickets?${request}`)
        .then(async (res) => {
          if (res.status === 403) return 'forbidden' as const;
          if (!res.ok) return 'failed' as const;
          const body = (await res.json()) as { data?: TicketSummary[]; pagination?: { total?: number } };
          return { rows: body.data ?? [], total: body.pagination?.total ?? null };
        })
        .catch(() => 'failed' as const),
    );
    if (result === undefined) return; // superseded by a later call
    if (quiet && result === 'failed' && shownFor.current === request) {
      setStale(true);
    } else if (result === 'failed' || result === 'forbidden') {
      shownFor.current = null;
      setStale(false);
      draw([], null, result);
    } else {
      const last = lastPage(result.total ?? 0, PAGE_SIZE);
      if (result.rows.length === 0 && result.total && page > last) {
        // The list got shorter than the page in the address: its last page is read next.
        setPage(last);
        return;
      }
      shownFor.current = request;
      setStale(false);
      draw(result.rows, result.total);
    }
    setLoading(false);
  }, [orgFetch, tab, filter, asked, wanted, held, sort, showMerged, page, setPage, ticketsLatest, draw]);

  useEffect(() => {
    void load();
  }, [load, orgId]);

  useEffect(() => {
    let cancelled = false;
    void fetchTicketConfig().then((c) => {
      if (!cancelled) setConfig(c);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // An action outlives the render that sent it: afterwards another tab, filter or page may be chosen.
  const now = useRef({ load, total, page });
  now.current = { load, total, page };
  const readAgain = () => {
    // A read from before the action may hold the old rows, and the next one may wait for the search.
    void ticketsLatest.run(Promise.resolve('failed'));
    return now.current.load(true);
  };

  const rowActions = useTicketRowActions();
  const [asksDelete, setAsksDelete] = useState<TicketSummary | null>(null);
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(new Set());
  const assignMe = async (ticket: TicketSummary) => {
    const assigned = await assignTicketToMe(ticket, tTickets, { send: orgFetch });
    if (!assigned) return;
    setTickets((rows) => rows.map((row) => (row.id === ticket.id ? { ...row, ...assigned } : row)));
    onChanged?.();
    void readAgain();
  };
  const remove = async (ticket: TicketSummary) => {
    setDeletingIds((ids) => new Set(ids).add(ticket.id));
    const result = await deleteTicket(ticket, tTickets, orgFetch);
    setDeletingIds((ids) => new Set([...ids].filter((id) => id !== ticket.id)));
    if (result === 'signedOut') return;
    // Not confirmed, it may be gone all the same.
    onChanged?.();
    const rest = rowsNow.current.filter((row) => row.id !== ticket.id);
    // Another list may be on screen by now: it does not count this ticket.
    if (result === 'deleted' && rest.length < rowsNow.current.length) {
      const left = now.current.total === null ? null : now.current.total - 1;
      // An empty page is not an empty list: its other tickets are on their way.
      if (rest.length === 0 && left) setLoading(true);
      draw(rest, left);
      const last = lastPage(left ?? 0, PAGE_SIZE);
      if (rest.length === 0 && now.current.page > last) {
        setPage(last); // and that page is read
        return;
      }
    }
    void readAgain();
  };

  const newTicketHref = `/tickets/new#orgId=${encodeURIComponent(orgId)}`;
  // Other rows: the page before them says nothing about these.
  const show = (set: (next: string) => void, next: string) => {
    set(next);
    setPage(1);
  };

  return (
    <div data-testid="org-tickets-tab" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* Takes the width beside the button, so a strip that does not fit scrolls or folds. */}
        <div className="min-w-0 flex-1" data-testid="org-tickets-status-tabs">
          <OverflowTabs
            tabs={STATUS_TABS.map((id) => ({ id, label: t(/* i18n-dynamic */ `orgRecord.tickets.tabs.${id}`), icon: null }))}
            activeTab={tab}
            onTabChange={(id) => show(setStatusParam, id === 'open' ? '' : id)}
            testIdPrefix={TAB_TEST_ID}
            mobileMode="scroll"
            ariaLabel={t('common:labels.status')}
          />
        </div>
        {native && can('tickets', 'write') && <a
          href={newTicketHref}
          data-testid="org-tickets-new"
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          <Plus className="h-4 w-4" aria-hidden="true" /> {t('orgRecord.tickets.newTicket')}
        </a>}
      </div>

      <div
        role="tabpanel"
        id={overflowPanelId(tab, TAB_TEST_ID)}
        aria-labelledby={overflowTabId(tab, TAB_TEST_ID)}
        className="space-y-3"
      >
      <TicketFilterBar
        state={bar}
        orgId={orgId}
        supports={supports}
        tab={FILTER_TAB[tab]}
        categories={categories}
        assignees={assignees}
        tickets={tickets}
        config={config}
        sort={sort}
        onSort={(next) => show(setSortParam, next === OWN_SORT[tab] ? '' : next)}
        showMerged={showMerged}
        onShowMerged={(next) => show(setMergedParam, next ? '1' : '')}
      />

      <StateRegion label={t('orgRecord.tabs.tickets')}>
      {/* The open tab names the list on screen. This is where the focus goes when the last row is gone. */}
      {native && <h2 ref={heading} tabIndex={-1} className="sr-only">{t('orgRecord.tabs.tickets')}</h2>}
      {stale && !held && (
        <div className="mb-3">
          <ReadFailed
            variant="warning"
            message={t('common:stateParts.error.refreshFailed')}
            onRetry={readAgain}
            testId="org-tickets-stale"
            retryTestId="org-tickets-stale-retry"
          />
        </div>
      )}
      {heldField ? (
        <FieldHeldState field={heldField} onRemove={() => setFilter(withoutField(filter!, heldField))} />
      ) : held ? (
        <UnreadableFilterState onClear={clearFilters} testId="org-tickets-filter-held" />
      ) : error === 'forbidden' ? (
        <div className="rounded-lg border px-4 py-8 text-center" data-testid="org-tickets-forbidden">
          <p className="text-sm text-muted-foreground">{t('orgRecord.tickets.forbidden')}</p>
        </div>
      ) : error === 'failed' ? (
        <div className="rounded-lg border px-4 py-8 text-center" data-testid="org-tickets-error">
          <p className="text-sm text-muted-foreground">{t('orgRecord.tickets.loadFailed')}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="mt-2 rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
          >
            {t('orgRecord.actions.retry')}
          </button>
        </div>
      ) : (
        <div className="rounded-lg border">
          <SortedByDueDate.Provider value={native && sort === 'due'}>
            <TicketQueueList
              tickets={tickets}
              selectedId={null}
              onSelect={(ticket) => void navigateTo(`/tickets/${ticket.id}`)}
              loading={loading}
              config={config}
              hideOrg
              onClearFilters={wanted || filter ? clearFilters : undefined}
              rowActions={native
                ? (ticket) => rowActions(ticket, { testIdPrefix: 'org-ticket', on: 'org', onAssignToMe: (tk) => void assignMe(tk), onAskDelete: setAsksDelete, deletingIds })
                : undefined}
            />
          </SortedByDueDate.Provider>
          {total !== null && total > PAGE_SIZE && (
            <div className="border-t px-4 py-2">
              <ListPager
                page={page}
                pageSize={PAGE_SIZE}
                pageSizes={[PAGE_SIZE]}
                total={total}
                pageRowCount={tickets.length}
                onPageChange={setPage}
                onPageSizeChange={() => {}}
                busy={loading}
                testId="org-tickets-pager"
              />
            </div>
          )}
        </div>
      )}
      </StateRegion>
      </div>

      <ConfirmDialog
        open={asksDelete !== null}
        onClose={() => setAsksDelete(null)}
        onConfirm={() => { if (asksDelete) void remove(asksDelete); setAsksDelete(null); }}
        title={tTickets('ticketsPage.rowDeleteDialog.title', { number: asksDelete ? ticketDisplayNumber(asksDelete) : '' })}
        message={tTickets('ticketsPage.rowDeleteDialog.message', { subject: asksDelete?.subject ?? '' })}
        confirmLabel={tTickets('ticketWorkbench.deleteDialog.confirm')}
        confirmTestId="org-ticket-delete-confirm"
      />
    </div>
  );
}
