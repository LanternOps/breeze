import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { navigateTo } from '@/lib/navigation';
import { fetchTicketConfig, type TicketConfig } from '@/lib/ticketConfigApi';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import FieldHeldState from '../../tickets/FieldHeldState';
import TicketFilterBar, { type TicketFilterBarProps } from '../../tickets/TicketFilterBar';
import TicketQueueList from '../../tickets/TicketQueueList';
import { heldFilterField, normalizeTicketFilter, ticketFilterSupports, ticketListQuery, withoutField } from '../../tickets/ticketFilterQuery';
import { isTicketSort, type TicketSort } from '../../tickets/ticketsPageHash';
import type { TicketSummary } from '../../tickets/ticketConfig';
import { usePermissions } from '@/lib/permissions';
import { pageFromHash, pageToHash, useHashParam } from '@/lib/useHashParam';
import { isGroup } from '../../shared/filter/filterGroup';
import type { FilterSupports } from '../../shared/filter/types';
import { UnreadableFilterState } from '../../shared/filter/UnreadableFilterState';
import { useListFilterHash } from '../../shared/filter/useListFilterHash';
import { StateRegion } from '../../shared/states/StateRegion';
import { lastPage, ListPager } from '../../shared/list/ListPager';
import { useLatest, type OrgFetch } from './orgRecordFetch';

export interface OrgTicketsTabProps {
  orgId: string;
  orgFetch: OrgFetch;
}

type StatusTab = 'open' | 'all' | 'closed';
const STATUS_TABS: readonly StatusTab[] = ['open', 'all', 'closed'] as const;

/** `All` takes every status, as the archived queue does: the one tab of the Tickets page without a status of its own. */
const FILTER_TAB = { open: 'open', closed: 'closed', all: 'archived' } as const;
/** The order a tab has until another is chosen. */
const OWN_SORT: Record<StatusTab, TicketSort> = { open: 'triage', closed: 'newest', all: 'newest' };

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
export default function OrgTicketsTab({ orgId, orgFetch }: OrgTicketsTabProps) {
  const { t } = useTranslation('organizations');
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
  // The device picker lists the devices of the organization chosen at the top, so it is offered for that one only.
  const devicesAreOurs = useOrgStore((s) => s.currentOrgId === orgId);
  const offers = useMemo<FilterSupports>(() => {
    const devicesOf = (group: typeof filter) => group?.conditions.filter((c) => !isGroup(c) && c.field === 'device').length ?? 0;
    // One that a link brought stays.
    return (next) => (!devicesAreOurs && devicesOf(next) > devicesOf(filter) ? { ok: false, unsupported: [{ path: [], reason: '' }] } : supports(next));
  }, [supports, devicesAreOurs, filter]);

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

  const load = useCallback(async () => {
    // Nothing is read without a filter that cannot be asked for: its tickets would be others.
    // Nor while a search waits for the next key: the answer would be to the one before.
    if (asked !== wanted || held) return;
    setLoading(true);
    setError(null);
    const params = new URLSearchParams(ticketListQuery({ tab: tab === 'all' ? 'open' : tab, filter, search: asked, sort, showMerged, siteId: undefined }));
    if (tab === 'all') params.delete('statusGroup');
    // The endpoint's own order; the closed tab's query names another.
    if (sort === 'triage') params.delete('sort');
    params.set('limit', String(PAGE_SIZE));
    params.set('page', String(page));
    // The `.catch` is chained INSIDE the promise handed to `run` — not after
    // it — so a rejection from an already-superseded request (e.g. the user
    // flipped tabs again while this one was still in flight) is caught before
    // `useLatest`'s seq/mounted check runs, and is correctly dropped as stale
    // rather than clobbering a newer, successful render with a stale error.
    const result = await ticketsLatest.run(
      orgFetch(`/tickets?${params.toString()}`)
        .then(async (res) => {
          if (res.status === 403) return 'forbidden' as const;
          if (!res.ok) return 'failed' as const;
          const body = (await res.json()) as { data?: TicketSummary[]; pagination?: { total?: number } };
          return { rows: body.data ?? [], total: body.pagination?.total ?? null };
        })
        .catch(() => 'failed' as const),
    );
    if (result === undefined) return; // superseded by a later call
    if (result === 'failed' || result === 'forbidden') {
      setError(result);
      setTickets([]);
      setTotal(null);
    } else {
      const last = lastPage(result.total ?? 0, PAGE_SIZE);
      if (result.rows.length === 0 && result.total && page > last) {
        // The list got shorter than the page in the address: its last page is read next.
        setPage(last);
        return;
      }
      setTickets(result.rows);
      setTotal(result.total);
    }
    setLoading(false);
  }, [orgFetch, tab, filter, asked, wanted, held, sort, showMerged, page, setPage, ticketsLatest]);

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

  const newTicketHref = `/tickets/new#orgId=${encodeURIComponent(orgId)}`;
  // Other rows: the page before them says nothing about these.
  const show = (set: (next: string) => void, next: string) => {
    set(next);
    setPage(1);
  };

  return (
    <div data-testid="org-tickets-tab" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          className="flex items-center gap-1 border-b"
          data-testid="org-tickets-status-tabs"
          role="tablist"
        >
          {STATUS_TABS.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => show(setStatusParam, id === 'open' ? '' : id)}
              data-testid={`org-tickets-tab-${id}`}
              className={cn(
                'border-b-2 px-3 py-2 text-sm font-medium -mb-px',
                tab === id
                  ? 'border-primary text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {t(/* i18n-dynamic */ `orgRecord.tickets.tabs.${id}`)}
            </button>
          ))}
        </div>
        {can('tickets', 'write') && <a
          href={newTicketHref}
          data-testid="org-tickets-new"
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          <Plus className="h-4 w-4" aria-hidden="true" /> {t('orgRecord.tickets.newTicket')}
        </a>}
      </div>

      <TicketFilterBar
        state={bar}
        supports={offers}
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
          <TicketQueueList
            tickets={tickets}
            selectedId={null}
            onSelect={(ticket) => void navigateTo(`/tickets/${ticket.id}`)}
            loading={loading}
            config={config}
            hideOrg
            onClearFilters={wanted || filter ? clearFilters : undefined}
          />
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
  );
}
