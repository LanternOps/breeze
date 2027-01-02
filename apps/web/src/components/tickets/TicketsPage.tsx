import type { UserOption } from './ticketWorkbenchTypes';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { Plus, Upload } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { runAction, ActionError } from '../../lib/runAction';
import { watchOutcome } from '../../lib/billingWrite';
import { requireApiAnswer } from '../../lib/unknownOutcome';
import { ListPager } from '../shared/list/ListPager';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { OverflowTabs, type OverflowTab } from '../shared/OverflowTabs';
import { loginPathWithNext, useJwtClaims } from '../../lib/authScope';
import { useIsOrganizationScope } from '../../lib/partnerOnlyFeatures';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { viewHoldsWork } from '@/lib/unsavedWork';
import { claimSamePageHistory } from '@/lib/samePageHistory';
import TicketQueueList, { queueOptionId, queueRowHasFocus } from './TicketQueueList';
import TicketArchivedList from './TicketArchivedList';
import TicketWorkbench from './TicketWorkbench';
import InboundReviewQueue from './InboundReviewQueue';
import TicketFilterBar from './TicketFilterBar';
import FieldHeldState from './FieldHeldState';
import { heldFilterField, ticketFilterSupports, ticketListQuery, withoutField } from './ticketFilterQuery';
import { useTicketQueueHash } from './useTicketQueueHash';
import { holds, withCondition } from '../shared/filter/filterGroup';
import { fieldLookup } from '../shared/filter/fieldLookup';
import { ticketFilterFields } from './ticketFilterCatalog';
import { UnreadableFilterState } from '../shared/filter/UnreadableFilterState';
import AccessDenied from '../shared/AccessDenied';
import { EmptyState } from '../shared/EmptyState';
import { ErrorState } from '../shared/states/ErrorState';
import { RecordState } from '../shared/record';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import TicketBulkBar, { MAX_BULK_TICKETS } from './TicketBulkBar';
import { TicketFocusStrip, TicketNextOffer } from './TicketFocusStrip';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { PageHeader } from '../shared/PageHeader';
import { hasPermission, usePermissions } from '../../lib/permissions';
import { useReadRights } from '../dashboard/useReadRights';
import { useQueueKeyboard } from './useQueueKeyboard';
import { formatRelative, NEUTRAL_CHIP_TEXT, slaState, ticketDisplayNumber, type TicketPriority, type TicketStatus, type TicketSummary } from './ticketConfig';
import { ticketStatusName } from './ticketStatusName';
import { useTicketSessionStore } from '../../stores/ticketSessionStore';
import { onTicketRepliesArrived } from '@/lib/notificationsChanged';
import { useUiStore } from '../../stores/uiStore';
import { fetchTicketConfig, type TicketConfig } from '../../lib/ticketConfigApi';
import { useStableT } from '@/lib/i18n/useStableT';
import { TICKET_FOCUS_SUBJECT_ID } from './TicketFocusHeader';
import { useTicketRowActions } from './ticketRowActions';
import { SortedByDueDate } from './TicketRowSummary';
import { assignTicketToMe, deleteTicket } from './ticketRowRequests';
import { useOptionList } from './useOptionList';
import { UNCHANGED, categoryRefusal, showBulkOutcomeToast, withLeftOut, type BulkResult, type LeftOut } from './ticketBulkOutcome';
import {
  NO_BULK_CHOICE, bulkQuestionTitle, bulkTargetsNote, chosenBulkChange, hasBulkValue,
  type BulkBody, type BulkChoice, type BulkField, type BulkLists,
} from './ticketBulkChange';
import { useFillAvailableHeight } from './useFillAvailableHeight';
import { useTicketImportAccess } from '../ticketImport/importAccess';
import {
  QUEUE_PAGE_SIZES, TABS, flagCondition, hashAcrossOrgSwitch, hashFor, isLiveTab, isUuid, parseQueueHash,
  type LiveTab, type Tab, type TicketLinkAction,
} from './ticketsPageHash';
import { useSiteFromHash, type SiteFromHashOptions } from '@/hooks/useSiteFromHash';
import SiteScopeChip from '../shared/SiteScopeChip';
import { formatNumber } from '@/lib/i18n/format';

const stripHash = (hash: string): string => hash.replace(/^#/, '');

const TICKET_READS = ['tickets'] as const;
const NO_CATEGORIES: never[] = [];
// `#site=<id>` (#14528): the queue lists only tickets on that site's devices.
// The site resolves, and the header switches to its organization, before the
// queue reads anything (spec 2026-12-19 §4.4).
const SITE_FROM_HASH: SiteFromHashOptions = {
  parse: (hash) => parseQueueHash(hash).siteId ?? null,
  withoutSite: (hash) => stripHash(hashFor({ ...parseQueueHash(hash), siteId: undefined, page: 1 })),
  // A switch in the header keeps what means the same in the other organization.
  keepAcrossOrgSwitch: hashAcrossOrgSwitch,
  keepWithoutSite: true,
};

type TFunction = ReturnType<typeof useTranslation>['t'];

function translatedPriorityLabel(config: TicketConfig | null, priority: TicketPriority, t: TFunction): string {
  return config?.priorities[priority]?.label ?? t(/* i18n-dynamic */ `ticketsPage.priority.${priority}`);
}

/** What the queue's live region says when j/k lands on a ticket:
 *  "<number> <subject>, <priority> priority[, <SLA state>]". */
function queueAnnouncement(ticket: TicketSummary, config: TicketConfig | null, t: TFunction): string {
  const parts = {
    number: ticketDisplayNumber(ticket),
    subject: ticket.subject,
    priority: translatedPriorityLabel(config, ticket.priority, t),
  };
  const sla = slaState(ticket);
  const slaText =
    sla.kind === 'ok' ? t('ticketsPage.announce.sla.ok', { relative: formatRelative(sla.minutesLeft) })
    : sla.kind === 'at-risk' ? t('ticketsPage.announce.sla.atRisk', { relative: formatRelative(sla.minutesLeft) })
    : sla.kind === 'paused' ? t('ticketsPage.announce.sla.paused', { relative: formatRelative(sla.minutesLeft) })
    : sla.kind === 'breached' ? t('ticketsPage.announce.sla.breached')
    : null;
  return slaText
    ? t('ticketsPage.announce.ticketWithSla', { ...parts, sla: slaText })
    : t('ticketsPage.announce.ticket', parts);
}

const isClosedStatus = (status: TicketStatus): boolean => status === 'resolved' || status === 'closed';

/** The open ticket the next-ticket offer names after `id` closes: the next one
 *  below it in the list, else the first open one above. */
function nextOpenAfter(list: TicketSummary[], id: string): TicketSummary | null {
  const idx = list.findIndex((t) => t.id === id);
  const isNext = (t: TicketSummary) => t.id !== id && !isClosedStatus(t.status);
  return (idx >= 0 ? list.slice(idx + 1).find(isNext) : undefined) ?? list.find(isNext) ?? null;
}

/** Whether the address names this ticket, by its number or its id. A link typed by hand can be in any case. */
function isNamedBy(ticket: TicketSummary, key: string): boolean {
  const wanted = key.toLowerCase();
  return ticket.internalNumber?.toLowerCase() === wanted || ticket.id.toLowerCase() === wanted;
}

/** Escape inside a dialog or menu belongs to it, never to "back to the queue". */
const OVERLAY = '[aria-modal="true"],[role="dialog"],[role="alertdialog"],[role="menu"]';
function isEditable(el: Element | null): boolean {
  if (!el || el === document.body) return false;
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || (el as HTMLElement).isContentEditable;
}

// SSR-safe stand-in for useLayoutEffect.
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

interface Props {
  /** /tickets/[id]: open straight into focus on this ticket (id or number). */
  routeTicketId?: string;
}

const UNREAD = flagCondition('unreadReplies');

/** What the question before a bulk change asks about; the answer goes to exactly this. */
interface BulkQuestion { body: BulkBody; field: BulkField; title: string; targetsNote: string; withOpenSteps: number; leftOut: LeftOut }

/**
 * The ticket workspace: a full-width triage board, and one ticket in focus
 * in its place. The URL hash carries the focused ticket (`#T-1001`), the
 * queue tab, the filters and the sort, so they survive the round trip and a reload.
 */
export default function TicketsPage({ routeTicketId }: Props = {}) {
  const { t } = useTranslation('tickets');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  // Soft-delete / restore / archived queue are all tickets:manage-gated (server
  // re-enforces). UX-only: hides controls the caller can't use. Partner/Org Admin.
  const { permissions, can } = usePermissions();
  const canManage = can('tickets', 'manage');
  // New ticket and every bulk action: without it the rows take no ticks.
  const mayWrite = can('tickets', 'write');
  // As GET /tickets/stats asks; false until the permissions are known.
  const mayReadTickets = can('tickets', 'read');
  // The list and what serves it are asked for only with the right to read tickets, for the server
  // refuses them without it. While no permissions are known the server decides. From the store: the
  // first render of a hydrating page has no user yet. One that is missing may have been given since
  // the sign-in, so the account is read first.
  const ticketRights = useReadRights(TICKET_READS);
  const stored = permissions ?? useAuthStore.getState().user?.permissions;
  const ticketsRead = stored === undefined || hasPermission(stored, 'tickets', 'read') || ticketRights.enabled('tickets')
    ? 'ask' : ticketRights.asking ? 'wait' : 'refused';
  // The mail queue has a right of its own.
  const mailRead = hasPermission(stored, 'tickets', 'email_review') ? 'ask' : ticketsRead;
  const session = useJwtClaims();
  // The Email tab is there for partner scope (TicketingSettingsTabs), and its route asks for all organizations.
  const allOrganizations = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const opensEmailTab = allOrganizations && session.status === 'resolved' && session.claims.scope === 'partner';
  // #8313: the import wizard is for partner-scope, partner-wide admins only.
  const canImport = useTicketImportAccess() === 'allowed';

  const [resolveToken, setResolveToken] = useState(0);
  // r / n for the focus view's composer, honoured by the workbench (see its
  // composeRequest): it switches to the Conversation tab first.
  const [composeRequest, setComposeRequest] = useState<{ mode: 'reply' | 'internal'; token: number }>({ mode: 'reply', token: 0 });
  const requestCompose = useCallback((mode: 'reply' | 'internal') => {
    setComposeRequest((prev) => ({ mode, token: prev.token + 1 }));
  }, []);
  const [paneRefresh, setPaneRefresh] = useState(0);
  const [tickets, setTickets] = useState<TicketSummary[]>([]);
  // Tickets on every page; null when the answer did not count them.
  const [total, setTotal] = useState<number | null>(null);
  const [stats, setStats] = useState<{ open: number; unassigned: number; mine: number; breached: number; atRisk?: number } | null>(null);
  const [loading, setLoading] = useState(true);
  // `title`: what could not be read; under a refused site, that it is the site.
  const [error, setError] = useState<LoadError & { titleKey: 'ticketsPage.loadFailed' | 'common:shared.siteScope.forbidden' | 'common:shared.siteScope.notFound' }>();
  // A site in the hash holds every read until it resolves under its own
  // organization; an unreadable site holds them until the user removes it.
  // The page's own hash naming a site the hook has not taken up yet (Back to a
  // site view) holds them too, so the unfiltered list is never read for it.
  const siteFromHash = useSiteFromHash(SITE_FROM_HASH);
  const siteStatus = siteFromHash.scope.status;
  // Inbound review queue: only admins can read it, so the tab is hidden unless a
  // probe of the queue endpoint returns 200 (non-admins / org-scoped users 403).
  // null until the probe has ended; 'unknown' when it got no answer: the tab is not
  // offered then, but a link to it opens and the queue says itself what is wrong. `reviewTotal` drives the tab's pending-count badge.
  const orgScope = useIsOrganizationScope();
  const [reviewAvailable, setReviewAvailable] = useState<boolean | 'unknown' | null>(null);
  const [reviewTotal, setReviewTotal] = useState(0);
  // Only once the hash is known to name no site: under one (#14528) the queue is
  // the site's devices' tickets, which the inbound review queue is not.
  const reviewOffered = siteStatus === 'none';
  const { queueHash, focusKey, tab, tabReady, setTab, searchText, writeHash, actionTaken, setTicketTab, closeTicket, backToBoard, bar } = useTicketQueueHash({
    routeTicketId,
    access: {
      review: orgScope || mailRead === 'refused' ? false : reviewOffered ? reviewAvailable && true : siteStatus === 'reading' ? null : false,
      // Not known: the server decides, and a refusal is shown.
      archived: permissions ? canManage : true,
    },
  });
  const { sort, filter, search, showMerged, page, pageSize } = queueHash;
  // One rule for what the bar offers and what the list is asked for.
  const supports = useMemo(() => ticketFilterSupports(t, tab), [t, tab]);
  const { holdsOne } = useMemo(() => fieldLookup(ticketFilterFields(t)), [t]);
  // The filter cannot be read, or not sent for this tab: no list is loaded for it.
  const filterHeld = queueHash.unreadableFilter !== undefined || (filter !== null && !supports(filter).ok);
  // Without its assignee, its status or both, the filter could be sent: only they are in the way of the tab's own.
  const heldField = filterHeld && filter !== null ? heldFilterField(filter, supports) : undefined;
  const siteFilter = siteFromHash.siteId;
  const siteHeld = !siteFromHash.canRead || (queueHash.siteId !== undefined && siteFilter === undefined);
  const siteNamed = siteStatus !== 'none' && siteStatus !== 'reading';
  // Filter options load once reads are allowed (under a site, once the header
  // shows its organization); a field of the ticket says when its list could not be read.
  const mayReadOptions = !siteHeld && ticketsRead === 'ask';
  const categoryList = useOptionList<{ id: string; name: string; isActive?: boolean }>(mayReadOptions ? '/ticket-categories' : null);
  const categories = categoryList.rows ?? NO_CATEGORIES;
  const activeCategories = useMemo(() => categories.filter((cat) => cat.isActive !== false), [categories]);
  // null = assignee select hidden (e.g. caller lacks USERS_READ); graceful degradation, no error UI.
  const { rows: assignees, readAgain: readAssigneesAgain } = useOptionList<UserOption>(mayReadOptions ? '/users' : null);
  // Bulk selection (UI brief §6): checkbox column + slide-up action bar.
  const [bulkSelectedIds, setBulkSelectedIds] = useState<Set<string>>(new Set());
  // The board's active row (roving focus): j/k move it, Enter opens it.
  const [activeId, setActiveId] = useState<string | null>(null);
  // Polite live-region text: set on keyboard moves and `x` toggles only, so
  // pointer clicks stay silent.
  const [announcement, setAnnouncement] = useState('');
  const [bulkChoice, setBulkChoice] = useState<BulkChoice>(NO_BULK_CHOICE);
  // Deleting is confirm-gated (soft-delete hides from all queues). The
  // questions hold the tickets they ask about: the answer goes to those tickets,
  // whatever the page reads meanwhile.
  const [bulkDelete, setBulkDelete] = useState<{ ids: string[]; leftOut: LeftOut } | null>(null);
  const [rowDelete, setRowDelete] = useState<TicketSummary | null>(null);
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(new Set());
  const [bulkQuestion, setBulkQuestion] = useState<BulkQuestion | null>(null);
  // Ids with an in-flight restore (archived queue) — disables their row button.
  const [restoringIds, setRestoringIds] = useState<Set<string>>(new Set());
  // Ticket config (custom statuses + priority labels). null = not loaded / fetch
  // failed; chips and bulk-status options fall back to the static core config.
  const [config, setConfig] = useState<TicketConfig | null>(null);
  const myId = useAuthStore((s) => s.user?.id);
  const myName = useAuthStore((s) => s.user?.name || s.user?.email);
  // Without the list of users, oneself is the one person a ticket can go to.
  const onlyMe = assignees === null && permissions !== undefined && !can('users', 'read');
  const bulkLists = useMemo<BulkLists>(
    () => ({ assignees, me: onlyMe && myId ? { id: myId, name: myName } : null, categories: activeCategories, config }),
    [assignees, onlyMe, myId, myName, activeCategories, config],
  );
  // After a resolve in focus: the next ticket, offered (never opened for you).
  const [nextOffer, setNextOffer] = useState<{ fromId: string; ticket: TicketSummary } | null>(null);
  const fetchSeq = useRef(0);
  const readDuringFetch = useRef<Set<string> | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const savedScroll = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const fillHeight = useFillAvailableHeight(rootRef);

  // The /tickets query for the current tab + filters, without the page; null on the
  // review tab, which isn't a ticket query (InboundReviewQueue loads its own data).
  // null too while the filter is held: the bar says why, and no list is read without it.
  const viewQuery = useMemo(
    () => (tab === 'review' || !tabReady || siteHeld || filterHeld || ticketsRead !== 'ask'
      ? null
      : ticketListQuery({ tab, filter, search, sort, showMerged, siteId: siteFilter })),
    [tab, tabReady, siteHeld, filterHeld, ticketsRead, filter, search, sort, showMerged, siteFilter],
  );
  const ticketQuery = viewQuery === null ? null : `${viewQuery}&page=${page}&limit=${pageSize}`;
  // The query the rows in `tickets` were fetched for (null until the first load).
  const [loadedQuery, setLoadedQuery] = useState<string | null>(null);
  const listIsCurrent = ticketQuery !== null && loadedQuery === ticketQuery;
  // The rows are those of the page, tab, filters, search and sort on screen; a
  // search still being typed is not. Only then can they be ticked or acted on.
  const canSelect = listIsCurrent && searchText === search;
  // The total outlives a page turn, not a change of the view it counted.
  const shownTotal = viewQuery !== null && loadedQuery?.startsWith(`${viewQuery}&page=`) ? total : null;
  // What the page reads as of the latest render. The debounced reconcile and
  // the post-mutation refreshes call a fetcher captured earlier; one whose view
  // the page has since left (the unfiltered list after a site arrived, the old
  // site after it was removed) does nothing: the current fetcher has run.
  const latestRead = useRef({ ticketQuery, siteHeld, siteFilter, loadedQuery });
  latestRead.current = { ticketQuery, siteHeld, siteFilter, loadedQuery };
  const statsSeq = useRef(0);

  const fetchTickets = useCallback(async () => {
    if (latestRead.current.ticketQuery !== ticketQuery || latestRead.current.siteHeld !== siteHeld) return;
    if (ticketQuery === null) {
      if (siteHeld || filterHeld) {
        // Drop the rows and retire any request in flight: nothing read for
        // another view may show while the site or the filter holds the list.
        fetchSeq.current += 1;
        readDuringFetch.current = null;
        setTickets([]);
        setTotal(null);
        setLoadedQuery(null);
        setError(undefined);
        // Loading, not empty: the release paints the list's loading state first.
        // A held filter waits for the person, not for an answer.
        setLoading(siteHeld);
        return;
      }
      if (ticketsRead !== 'ask' && tab !== 'review') {
        fetchSeq.current += 1;
        readDuringFetch.current = null;
        setTickets([]);
        setTotal(null);
        setLoadedQuery(null);
        setError(ticketsRead === 'refused' ? { kind: 'forbidden', retryable: false, titleKey: 'ticketsPage.loadFailed' } : undefined);
        setLoading(ticketsRead === 'wait');
        return;
      }
      setLoading(tab !== 'review' && !tabReady);
      return;
    }
    const seq = ++fetchSeq.current;
    const marked = new Set<string>();
    readDuringFetch.current = marked;
    setLoading(true);
    setError(undefined);
    try {
      const res = await fetchWithAuth(`/tickets?${ticketQuery}`);
      if (!res.ok) {
        if (res.status === 401) { void navigateTo(loginPathWithNext(), { replace: true }); return; }
        throw loadErrorFromStatus(res.status, await res.json().catch(() => null));
      }
      const body = await res.json();
      if (seq !== fetchSeq.current) return;
      // Opening a deep link can mark the thread before this older list response lands.
      // An answer without a list is a failed read, never an empty queue.
      if (!Array.isArray(body?.data)) throw new Error('the ticket list came without a list');
      const rows: TicketSummary[] = body.data;
      setTickets(marked.size ? rows.map(row => marked.has(row.id) ? { ...row, unreadReplies: 0 } : row) : rows);
      setTotal(typeof body.pagination?.total === 'number' ? body.pagination.total : null);
      setLoadedQuery(ticketQuery);
    } catch (e) {
      if (seq !== fetchSeq.current) return;
      const failure: LoadError = loadErrorFromThrown(e) ?? { kind: 'error', retryable: true };
      const refused = failure.kind === 'forbidden' || failure.kind === 'notFound';
      // Rows of another list do not come back under this one when it is read
      // again, and none stay under a refusal.
      if (refused || latestRead.current.loadedQuery !== ticketQuery) { setTickets([]); setLoadedQuery(null); }
      // A site-filtered read the server refuses is a state to show; never a
      // reason to read again without the site.
      const ofSite = refused && new URLSearchParams(ticketQuery).has('siteId');
      setError({
        ...failure,
        titleKey: !ofSite ? 'ticketsPage.loadFailed'
          : failure.kind === 'forbidden' ? 'common:shared.siteScope.forbidden' : 'common:shared.siteScope.notFound',
      });
    } finally {
      if (seq === fetchSeq.current) {
        readDuringFetch.current = null;
        setLoading(false);
      }
    }
  }, [ticketQuery, stableT, tab, tabReady, siteHeld, filterHeld, ticketsRead]);

  const fetchStats = useCallback(async () => {
    // The counts are the organization's: never read before the site resolves,
    // and not shown under a site, where they would not match the list.
    // A fetcher from a view the page has left does nothing; a response that
    // lands after a newer call (the site arrived meanwhile) is dropped.
    if (latestRead.current.siteHeld !== siteHeld || latestRead.current.siteFilter !== siteFilter) return;
    const seq = ++statsSeq.current;
    if (siteHeld || siteFilter || !mayReadTickets) { setStats(null); return; }
    try {
      const res = await fetchWithAuth('/tickets/stats');
      if (seq !== statsSeq.current) return;
      if (!res.ok) { setStats(null); return; }
      const body = await res.json();
      if (seq !== statsSeq.current) return;
      setStats(body.data ?? null);
    } catch {
      // Stats are decorative tab badges — intentionally swallowed; null hides stale counts.
      if (seq === statsSeq.current) setStats(null);
    }
  }, [siteHeld, siteFilter, mayReadTickets]);

  useEffect(() => { void fetchTickets(); }, [fetchTickets]);
  useEffect(() => { void fetchStats(); }, [fetchStats]);

  // Reads the list and the counts as the page stands when it is called, for a
  // request during which the page may have been turned.
  const latestReads = useRef({ fetchTickets, fetchStats });
  latestReads.current = { fetchTickets, fetchStats };
  const refreshNow = useCallback(() => {
    void latestReads.current.fetchTickets();
    void latestReads.current.fetchStats();
  }, []);

  const goToPage = (next: number, size = pageSize) => {
    writeHash({ page: next, pageSize: size });
    savedScroll.current = 0;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  // Every ticket the page has listed, as last seen: a selection reaches over
  // pages, and closing asks about steps on tickets no longer listed.
  const seenTickets = useRef(new Map<string, TicketSummary>());
  useEffect(() => { for (const tk of tickets) seenTickets.current.set(tk.id, tk); }, [tickets]);

  // Patch a single queue row in place after a focus-view mutation — instant list
  // feedback without a full /tickets refetch (the heavy 100-row query that, on
  // the connection-capped US droplet, also contended for DB connections).
  const patchTicketRow = useCallback((id: string, patch: Partial<TicketSummary>) => {
    setTickets((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  // Page and dock marks can finish together. Apply each before React batches renders.
  useEffect(() => useTicketSessionStore.subscribe(({ repliesRead }, prev) => {
    if (!repliesRead || repliesRead === prev.repliesRead) return;
    readDuringFetch.current?.add(repliesRead.ticketId);
    patchTicketRow(repliesRead.ticketId, { unreadReplies: 0 });
  }), [patchTicketRow]);

  // #9564: the ticket the user just changed in focus, held so a reconcile that
  // drops it from the current view (resolving from "All open", reassigning out
  // of "Mine") doesn't take it away from under them. It keeps its place until
  // the user moves on or switches tabs. A snapshot, not a fetch: the focus view
  // loads its own detail.
  const [heldTicket, setHeldTicket] = useState<TicketSummary | null>(null);
  const ticketsRef = useRef(tickets);
  ticketsRef.current = tickets;
  const heldRef = useRef(heldTicket);
  heldRef.current = heldTicket;

  // Whether `id` was already resolved/closed before the change now landing.
  const wasClosed = useCallback((id: string): boolean => {
    const before = ticketsRef.current.find((t) => t.id === id) ?? (heldRef.current?.id === id ? heldRef.current : null);
    return Boolean(before && isClosedStatus(before.status));
  }, []);

  const onWorkbenchPatched = useCallback((id: string, patch: Partial<TicketSummary>) => {
    const closing = Boolean(patch.status && isClosedStatus(patch.status)) && !wasClosed(id);
    patchTicketRow(id, patch);
    const seen = seenTickets.current.get(id);
    if (seen) seenTickets.current.set(id, { ...seen, ...patch });
    setHeldTicket((prev) => {
      if (prev && prev.id !== id) return prev; // a late answer for a ticket left since: the hold is the open one's
      const base = prev ?? ticketsRef.current.find((t) => t.id === id);
      return base ? { ...base, ...patch } : prev;
    });
    // Resolving (or closing) offers the next ticket; it never opens it.
    if (closing) {
      const next = nextOpenAfter(ticketsRef.current, id);
      setNextOffer(next ? { fromId: id, ticket: next } : null);
    }
  }, [patchTicketRow, wasClosed]);

  // The workbench asks, once a resolve has landed and before the row is
  // patched, whether to toast "Ticket resolved": not when the next-ticket
  // offer is about to say so, otherwise (another ticket or the board on screen, nothing left to offer, a ticket that
  // was already closed) yes.
  const openTicketId = useRef<string | null>(null);
  const resolveToastFor = useCallback(
    (id: string): boolean => id !== openTicketId.current || wasClosed(id) || nextOpenAfter(ticketsRef.current, id) === null,
    [wasClosed]
  );

  // Debounced background reconcile after a mutation: coalesces bursts (rapid
  // status/assignee changes) into one list+stats refresh instead of one per click.
  const reconcileTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleReconcile = useCallback(() => {
    if (reconcileTimer.current) clearTimeout(reconcileTimer.current);
    reconcileTimer.current = setTimeout(() => { void fetchTickets(); void fetchStats(); }, 300);
  }, [fetchTickets, fetchStats]);
  useEffect(() => () => { if (reconcileTimer.current) clearTimeout(reconcileTimer.current); }, []);

  // #14032: a reply that reaches the bell raises its ticket's unread badge here
  // at once, then the debounced reconcile takes the server's count. That count
  // wins because a list load between the reply and the bell's fetch already
  // includes the reply, and it brings in a ticket the view does not list yet
  // (the Unread replies filter). The ticket open on the page or carried in the
  // dock is left alone: its thread marks the reply read, and `repliesRead`
  // clears the badge.
  useEffect(() => onTicketRepliesArrived((counts) => {
    const { carried, pageTicketId } = useTicketSessionStore.getState();
    const arrived = new Map(Object.entries(counts).filter(([id]) => id !== pageTicketId && id !== carried?.ticketId));
    if (arrived.size === 0) return;
    setTickets((prev) => prev.map((t) => {
      const added = arrived.get(t.id);
      return added ? { ...t, unreadReplies: (t.unreadReplies ?? 0) + added } : t;
    }));
    scheduleReconcile();
  }), [scheduleReconcile]);

  // Fetch ticket config once (module-cached). Failure leaves config null, so
  // chips and the bulk-status menu keep using the static core labels.
  useEffect(() => {
    // /ticket-config is partner-only on the API: an organization-scope token
    // keeps the null/core-status fallback without a guaranteed 403 (#13578).
    if (orgScope || ticketsRead !== 'ask') return;
    let cancelled = false;
    void fetchTicketConfig().then((c) => {
      if (!cancelled && c) setConfig(c);
    });
    return () => { cancelled = true; };
  }, [orgScope, ticketsRead]);

  // Probe the inbound review queue once: a 200 means the caller is an admin who
  // can act on it, so we reveal the tab + seed its badge count. A 403 (non-admin
  // / org-scoped) or any error leaves the tab hidden. This is UX-only gating —
  // the endpoint re-enforces admin access server-side.
  const refreshReviewBadge = useCallback(async () => {
    // The review queue is partner-only on the API; an organization-scope token
    // never sees the tab, so do not probe it (#13578). Under a site (#14528)
    // the queue is the site's devices' tickets, which the inbound review queue
    // is not, so it is neither probed nor offered there.
    if (orgScope || !reviewOffered || mailRead !== 'ask') return;
    try {
      const res = await fetchWithAuth('/ticket-config/email-inbound?page=1&limit=1');
      setReviewAvailable(res.ok || (![401, 403, 404].includes(res.status) && 'unknown'));
      if (!res.ok) return;
      const body = (await res.json()) as { pagination?: { total?: number } };
      setReviewTotal(body.pagination?.total ?? 0);
    } catch {
      // Network error — leave the tab hidden rather than risk a broken surface.
      setReviewAvailable((known) => known ?? 'unknown');
    }
  }, [orgScope, reviewOffered, mailRead]);
  useEffect(() => { void refreshReviewBadge(); }, [refreshReviewBadge]);

  // Selection survives page and tab switches (POST /tickets/bulk takes raw ids; the bar's
  // count chip reports off-view rows) but clears when a filter or the search
  // changes — those genuinely change what the result set means.
  const filterKey = JSON.stringify([filter, queueHash.unreadableFilter, searchText, siteFilter, showMerged]);
  useEffect(() => {
    setBulkSelectedIds(new Set());
    setBulkChoice(NO_BULK_CHOICE);
  }, [filterKey]);
  // An open question was asked over the list of its moment.
  useEffect(() => {
    setBulkDelete(null);
    setRowDelete(null);
    setBulkQuestion(null);
  }, [viewQuery]);

  const heldMatchesFocus = heldTicket !== null && focusKey !== null
    && isNamedBy(heldTicket, focusKey);
  const focusedInList = useMemo(
    () => (focusKey === null ? null : tickets.find((t) => isNamedBy(t, focusKey)) ?? null),
    [tickets, focusKey]
  );
  // Fall back to the held ticket when the list no longer contains it.
  const focused = focusedInList ?? (heldMatchesFocus ? heldTicket : null);
  const heldDroppedFromView = focusedInList === null && heldMatchesFocus;
  // A held site keeps the board (chip, no rows): the focus view would read the ticket.
  const inFocus = focusKey !== null && !siteHeld;
  // A route/hash id renders at once; a number waits for the list or the lookup.
  const focusTicketId = focused?.id ?? (inFocus && focusKey && isUuid(focusKey) ? focusKey : null);
  openTicketId.current = focusTicketId;

  // Release the hold once the user moves on: another ticket, or a tab switch.
  // Switching to Closed keeps a resolved/closed hold — that is where the
  // ticket now lives, and the "View in Closed" link lands there.
  useEffect(() => {
    if (heldTicket && !heldMatchesFocus) setHeldTicket(null);
  }, [heldTicket, heldMatchesFocus]);
  const prevTab = useRef(tab);
  useEffect(() => {
    if (prevTab.current === tab) return;
    prevTab.current = tab;
    setHeldTicket((prev) => (prev && tab === 'closed' && isClosedStatus(prev.status) ? prev : null));
  }, [tab]);
  // The focused ticket is sticky: once its key has resolved to a listed row,
  // that row is held for as long as the key stays, so a refetch that drops it
  // from the view never unmounts the open workbench (assigned with `a` out of
  // Unassigned, a first public reply out of Breaching, resolved out of an open
  // tab, #9564). Declared after the release effects above so a fresh key's
  // row is not released in the same pass; after a change of the tab the row on
  // screen is held again, whatever becomes of the next list.
  useEffect(() => {
    if (inFocus && focusedInList) setHeldTicket(focusedInList);
  }, [inFocus, focusedInList, tab]);

  // The board's active row follows the ticket in focus, so going back lands on it.
  const focusedId = focused?.id;
  useEffect(() => { if (focusedId) setActiveId(focusedId); }, [focusedId]);

  // An offer belongs to the ticket that was resolved; moving on retires it.
  useEffect(() => {
    if (nextOffer && (!inFocus || focusTicketId !== nextOffer.fromId)) setNextOffer(null);
  }, [nextOffer, inFocus, focusTicketId]);

  // A focus key the list does not hold (a link to a ticket outside this view,
  // or one that has since left it) is looked up directly, never swapped for
  // another ticket (sweep G10).
  const focusAbsent = inFocus && focusKey !== null && !focused;
  const [lookupAttempt, setLookupAttempt] = useState(0); // a press of Retry
  // A held filter reads no list the ticket could be in, nor is there one after a failed read.
  const lookupReady = filterHeld || (!loading && (listIsCurrent || error !== undefined));
  // null = nothing to look up; 'missing' = lookup finished, caller cannot see it;
  // 'refused' = no access to tickets; 'failed' = no answer about the ticket.
  const [absentLookup, setAbsentLookup] = useState<{ key: string; status: 'pending' | 'missing' | 'refused' | 'failed' } | null>(null);
  useEffect(() => {
    if (!lookupReady || !focusAbsent || focusKey === null) return;
    const key = focusKey;
    if (ticketsRead === 'refused') {
      setAbsentLookup({ key, status: 'refused' });
      return;
    }
    let cancelled = false;
    setAbsentLookup({ key, status: 'pending' });
    void (async () => {
      let found: TicketSummary | null = null;
      let answered = true;
      let refused = false;
      try {
        if (isUuid(key)) {
          const res = await fetchWithAuth(`/tickets/${key}`);
          if (res.ok) found = ((await res.json()) as { data?: TicketSummary }).data ?? null;
        } else {
          // No by-number endpoint: the list search matches internalNumber; the
          // exact match is picked client-side, from as many as the server gives:
          // other tickets can name the number in their subject. Status-agnostic
          // (no statusGroup), and a merged ticket opens as it does by its id.
          // Under a site, only a ticket on the site's devices (#14528).
          const params = new URLSearchParams({ search: key, showMerged: 'true', limit: '100' });
          if (siteFilter) params.set('siteId', siteFilter);
          const res = await fetchWithAuth(`/tickets?${params}`);
          if (res.ok) {
            const rows = ((await res.json()) as { data?: TicketSummary[] }).data;
            if (Array.isArray(rows)) found = rows.find((r) => isNamedBy(r, key)) ?? null;
            else answered = false;
          } else {
            answered = false;
            // Under a site the refusal is the site's: the list says that.
            refused = res.status === 403 && !siteFilter;
          }
        }
      } catch {
        answered = false;
      }
      if (cancelled) return;
      if (found) {
        setHeldTicket(found);
        setAbsentLookup(null);
      } else {
        setAbsentLookup({ key, status: answered ? 'missing' : refused ? 'refused' : 'failed' });
      }
    })();
    return () => { cancelled = true; };
  }, [lookupReady, focusAbsent, focusKey, siteFilter, lookupAttempt, ticketsRead]);
  const lookupEnded = focusAbsent && !focusTicketId && absentLookup?.key === focusKey ? absentLookup.status : null;
  // The states of a link by id (`TicketWorkbench`), and no more than those say:
  // a number that is not found can also be one the person may not open.
  const absentState: LoadError | null = lookupEnded === 'missing' ? { kind: 'notFound', retryable: false }
    : lookupEnded === 'refused' ? { kind: 'forbidden', retryable: false }
      : null;
  const lookUpAgain = () => {
    setAbsentLookup(null);
    if (error) void fetchTickets(); // the look-up follows the list
    else setLookupAttempt((n) => n + 1);
  };
  // When the list failed too, its error with Retry stands for both, and its Retry looks the ticket up again.
  const lookupFailed = lookupEnded === 'failed' && !error && lookupReady ? focusKey : null;

  // Where the focused ticket sits in the list: "3 of 9" and the j/k anchor.
  const focusIndex = focusTicketId ? tickets.findIndex((t) => t.id === focusTicketId) : -1;
  // Remembered while the ticket is listed, so j/k still step from its place
  // after a reconcile drops it (resolved out of an open-only tab).
  const lastFocusIndex = useRef(-1);
  useEffect(() => { if (focusIndex >= 0) lastFocusIndex.current = focusIndex; }, [focusIndex]);
  const stepTarget = (delta: 1 | -1): TicketSummary | null => {
    if (tickets.length === 0) return null;
    const anchor = focusIndex >= 0 ? focusIndex + delta
      : lastFocusIndex.current >= 0 ? (delta === 1 ? lastFocusIndex.current : lastFocusIndex.current - 1)
      : (delta === 1 ? 0 : -1);
    const next = anchor >= 0 && anchor < tickets.length ? tickets[anchor] : null;
    return next && next.id !== focusTicketId ? next : null;
  };

  // What to do once the focus view's detail has loaded: move keyboard focus to
  // its subject (every open), or finish a board shortcut (r / n / e).
  const pendingIntent = useRef<{ id: string; kind: 'heading' | 'reply' | 'internal' | 'resolve' } | null>(null);

  // Open a ticket in focus, in place. The board keeps its scroll offset.
  const openFocusWith = useCallback((ticket: TicketSummary, kind: 'heading' | 'reply' | 'internal' | 'resolve') => {
    const fromBoard = !inFocus;
    if (fromBoard && scrollRef.current) savedScroll.current = scrollRef.current.scrollTop;
    setActiveId(ticket.id);
    // The row (or ticket) that had focus is going away: say where the user is
    // now, outside the board that is about to be hidden.
    pendingIntent.current = { id: ticket.id, kind };
    setAnnouncement(queueAnnouncement(ticket, config, t));
    // From the board, a new (marked) history entry: Back returns to the board
    // instead of leaving /tickets. Inside focus (j/k, the next-ticket offer)
    // it is replaced, mark and all, so Back never walks through every ticket seen.
    writeHash({ selection: ticket.internalNumber ?? ticket.id, push: fromBoard });
  }, [inFocus, writeHash, config, t]);
  const openFocus = useCallback((ticket: TicketSummary) => openFocusWith(ticket, 'heading'), [openFocusWith]);

  // The tab was changed over the open ticket: the board it came from shows another.
  const tabChangedInFocus = useRef(false);
  useEffect(() => { if (!inFocus) tabChangedInFocus.current = false; }, [inFocus]);

  const backToTriage = useCallback(() => {
    if (focusTicketId) setActiveId(focusTicketId);
    setNextOffer(null);
    if (tabChangedInFocus.current) closeTicket();
    else backToBoard();
  }, [focusTicketId, closeTicket, backToBoard]);

  // Back on the board (Esc, the back button, browser Back): put the scroll
  // offset and the keyboard focus back on the row the tech left from. After a
  // delete that row goes, and focus to the one that takes its place.
  const deletedInFocus = useRef<string | null>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const wasInFocus = useRef(inFocus);
  useIsomorphicLayoutEffect(() => {
    const left = wasInFocus.current && !inFocus;
    wasInFocus.current = inFocus;
    if (!left) return;
    if (scrollRef.current) scrollRef.current.scrollTop = savedScroll.current;
    const deleted = deletedInFocus.current;
    deletedInFocus.current = null;
    let rowId = activeId;
    if (deleted) {
      const place = tickets.findIndex((tk) => tk.id === deleted);
      const rest = tickets.filter((tk) => tk.id !== deleted);
      rowId = rest[Math.min(place >= 0 ? place : Math.max(lastFocusIndex.current, 0), rest.length - 1)]?.id ?? null;
      setTickets(rest);
      setActiveId(rowId);
    }
    const row = rowId ? document.getElementById(queueOptionId(rowId)) : null;
    if (!row) {
      const heading = deleted ? headerRef.current?.querySelector('h1') : null;
      heading?.setAttribute('tabindex', '-1');
      heading?.focus({ preventScroll: true });
      return;
    }
    row.focus({ preventScroll: true });
    // After many j/k in focus the active row can sit outside the restored
    // offset; bring it just into view (no jump when it already is). Absent in jsdom.
    row.scrollIntoView?.({ block: 'nearest' });
  }, [inFocus, activeId, tickets]);

  // A field of the open ticket can hold what is not saved, and goes with the ticket. Asked before
  // a step of this page and before one of the address (Back, a link), each time once.
  const mayLeave = useRef<string | null>(null);
  useEffect(() => { mayLeave.current = null; }, [focusKey]);
  const leaveStep = useRef<() => void>(() => {});
  const losesWork = () => inFocus && mayLeave.current !== focusKey && viewHoldsWork();
  const leavesTicket = (next: string) => {
    const { selection } = parseQueueHash(next);
    // On /tickets/[id] the address names the ticket, and a hash need not.
    if (selection === null) return queueHash.selection !== null;
    return selection !== focusKey && !(focused && isNamedBy(focused, selection));
  };
  // A link on the page is a `popstate` without a state first, at which the queue would show the
  // other ticket already. The question comes with the `hashchange` after it.
  const waitsForQuestion = useRef<() => boolean>(() => false);
  waitsForQuestion.current = () => losesWork() && leavesTicket(window.location.hash.slice(1));
  useEffect(() => claimSamePageHistory((e) => !e.state && waitsForQuestion.current(), { first: true }), []);
  const { requestClose: askToLeave, discardDialog: leaveTicketDialog } = useDiscardGuard({
    dirty: losesWork,
    holdsPage: false,
    belowWindows: true,
    closesOnHash: leavesTicket,
    onClose: () => {
      // The way back to the board goes through the history, which asks too.
      mayLeave.current = focusKey;
      leaveStep.current();
    },
    question: {
      title: t('settings:discardChanges.title'),
      message: t('ticketsPage.leaveUnsaved'),
      confirmLabel: t('settings:discardChanges.confirm'),
    },
  });
  const leaveTicket = (step: () => void) => { leaveStep.current = step; askToLeave(); };

  // #8972: after a merge the source is a closed tombstone; follow the survivor
  // (by number when the dialog knew it, else by id).
  // The answer to a merge or a delete can come after the person has moved on,
  // also from a view that is gone: the page moves only from the ticket it is about.
  const latestBack = useRef(backToTriage);
  // Of a ticket that is gone nothing is left to save.
  latestBack.current = () => { mayLeave.current = focusKey; backToTriage(); };
  const onWorkbenchMerged = useCallback((survivorId: string, survivorNumber: string | null, sourceId: string) => {
    if (openTicketId.current === sourceId) {
      // The dialog took keyboard focus with it: the survivor's heading gets it.
      pendingIntent.current = { id: survivorId, kind: 'heading' };
      writeHash({ selection: survivorNumber ?? survivorId });
    }
    scheduleReconcile();
  }, [writeHash, scheduleReconcile]);

  const onWorkbenchDeleted = useCallback((id: string) => {
    setHeldTicket((prev) => (prev?.id === id ? null : prev));
    if (openTicketId.current !== id) return;
    deletedInFocus.current = id;
    latestBack.current();
  }, []);

  // The board's rows as they are on screen. An error, a held list or another
  // tab's surface stands in their place while `tickets` still has the last ones:
  // no key may act on those.
  const liveTab = isLiveTab(tab);
  const rowsShown = liveTab && !siteHeld && !filterHeld && !error;
  const activeTicket = useMemo(() => (rowsShown && tickets.find((tk) => tk.id === activeId)) || null, [rowsShown, tickets, activeId]);

  // Triage j/k: move the active row (and DOM focus with it — roving tab stop),
  // announce it, never open it.
  const moveActive = useCallback((delta: 1 | -1) => {
    if (!rowsShown || tickets.length === 0) return;
    const idx = activeTicket ? tickets.findIndex((tk) => tk.id === activeTicket.id) : -1;
    const next = tickets[idx < 0 ? 0 : Math.min(tickets.length - 1, Math.max(0, idx + delta))];
    if (!next) return;
    setActiveId(next.id);
    document.getElementById(queueOptionId(next.id))?.focus();
    setAnnouncement(queueAnnouncement(next, config, t));
  }, [rowsShown, tickets, activeTicket, config, t]);

  const assignMe = useCallback(async (target: TicketSummary | null) => {
    if (!target) return;
    // Pressed over the open ticket: a refusal that comes when another is open names it.
    const assigned = await assignTicketToMe(target, t, {
      nameRefusal: (message) => (inFocus && openTicketId.current !== target.id
        ? t('ticketRecord.message', { number: ticketDisplayNumber(target), message })
        : message),
    });
    if (!assigned) return;
    patchTicketRow(target.id, assigned);
    scheduleReconcile();
    // The focus view reads its own detail; a page-level assign must reach it.
    if (inFocus) setPaneRefresh((n) => n + 1);
  }, [patchTicketRow, scheduleReconcile, inFocus, t]);

  const toggleBulkSelect = useCallback((id: string) => {
    if (!canSelect) return;
    setBulkSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, [canSelect]);

  // `x`: the keyboard path to bulk selection (row checkboxes are pointer-only).
  const toggleActiveBulk = useCallback(() => {
    if (!activeTicket) return;
    if (!canSelect) { setAnnouncement(t('ticketsPage.bulk.loading')); return; }
    const count = bulkSelectedIds.size + (bulkSelectedIds.has(activeTicket.id) ? -1 : 1);
    toggleBulkSelect(activeTicket.id);
    setAnnouncement(t('ticketsPage.selectedCount', { count }));
  }, [activeTicket, bulkSelectedIds, toggleBulkSelect, canSelect, t]);

  const clearBulkSelection = useCallback(() => {
    setBulkSelectedIds(new Set());
    setBulkChoice(NO_BULK_CHOICE);
  }, []);

  // One bulk request at a time: two quick presses send one.
  const bulkRunning = useRef(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const sendBulk = useCallback(async (body: BulkBody, field: BulkField | null, leftOut: LeftOut) => {
    if (bulkRunning.current) return;
    bulkRunning.current = true;
    setBulkBusy(true);
    const deleting = body.action === 'delete';
    const failed = deleting ? t('ticketsPage.bulk.deleteFailed') : t('ticketsPage.bulk.updateFailed');
    const outcome = watchOutcome();
    try {
      const result = await runAction<{ data: BulkResult }>({
        request: () => fetchWithAuth('/tickets/bulk', { method: 'POST', body: JSON.stringify(body) }),
        errorFallback: failed,
        parseSuccess: (data) => requireApiAnswer(data) as { data: BulkResult },
        friendly: (code) => categoryRefusal(code, t),
        suppressErrorToast: outcome.suppressErrorToast,
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
      });
      showBulkOutcomeToast(withLeftOut(result.data, leftOut), field, t);
      // A ticket opened meanwhile stays open unless it was deleted; the pane
      // refresh below reads it again.
      if (deleting) setHeldTicket((prev) => (prev && body.ticketIds.includes(prev.id) ? null : prev));
      // Only what was asked about: more may have been ticked meanwhile.
      const done = new Set([...body.ticketIds, ...leftOut.ids]);
      setBulkSelectedIds((prev) => new Set([...prev].filter((id) => !done.has(id))));
      setBulkChoice(NO_BULK_CHOICE);
      setPaneRefresh((n) => n + 1);
      refreshNow();
    } catch (err) {
      if (outcome.saidNotKnown(t('ticketsPage.bulk.notKnown'))) {
        setPaneRefresh((n) => n + 1);
        refreshNow();
      } else if (!(err instanceof ActionError)) {
        // ActionError is already toasted by runAction; surface anything else too.
        showToast({ type: 'error', message: failed });
      }
    } finally {
      bulkRunning.current = false;
      setBulkBusy(false);
    }
  }, [refreshNow, t]);

  /** The tickets a bulk action would change now; null when it may not start. */
  const bulkTargets = (): string[] | null => {
    const ids = Array.from(bulkSelectedIds);
    return canSelect && ids.length > 0 && ids.length <= MAX_BULK_TICKETS ? ids : null;
  };

  // Asked first: the change reaches every ticket ticked, also those on other pages.
  // Those that have the value already, as far as the page knows, are no change:
  // they are neither counted nor sent.
  const applyBulk = () => {
    const targets = bulkTargets();
    const chosen = chosenBulkChange(bulkChoice, bulkLists, t);
    if (!targets || !chosen) return;
    const { field, change, label } = chosen;
    const hasValue = (id: string): boolean => {
      const seen = seenTickets.current.get(id);
      return seen !== undefined && hasBulkValue(change, seen, config);
    };
    const leftOut: LeftOut = { ids: targets.filter(hasValue), reason: UNCHANGED };
    const ticketIds = targets.filter((id) => !leftOut.ids.includes(id));
    const count = ticketIds.length;
    if (count === 0) {
      showToast({ type: 'info', message: t('ticketsPage.bulk.allUnchanged', { count: leftOut.ids.length }) });
      return;
    }
    // Closing one ticket says that checklist steps are open; so do several.
    const closing = change.action === 'status' && change.status === 'closed';
    const withOpenSteps = !closing ? 0 : ticketIds.filter((id) => {
      const steps = seenTickets.current.get(id)?.checklist;
      return steps ? steps.done < steps.total : false;
    }).length;
    setBulkQuestion({
      body: { ticketIds, ...change },
      field,
      title: bulkQuestionTitle(change, label, count, t),
      targetsNote: bulkTargetsNote(change, t),
      withOpenSteps,
      leftOut,
    });
  };

  // A merged ticket that is deleted cannot be restored, so its row offers no
  // Delete either.
  const askBulkDelete = () => {
    const targets = bulkTargets();
    if (!targets) return;
    const merged = targets.filter((id) => seenTickets.current.get(id)?.mergedIntoTicketId);
    const ids = targets.filter((id) => !merged.includes(id));
    if (ids.length === 0) showToast({ type: 'info', message: t('ticketsPage.bulk.allMerged') });
    else setBulkDelete({ ids, leftOut: { ids: merged, reason: 'TICKET_MERGED' } });
  };

  // Restore a soft-deleted ticket from the archived queue (tickets:manage).
  const restoreTicket = useCallback(async (id: string) => {
    setRestoringIds((prev) => new Set(prev).add(id));
    try {
      await runAction({
        request: () => fetchWithAuth(`/tickets/${id}/restore`, { method: 'POST' }),
        errorFallback: t('ticketsPage.restoreFailed'),
        successMessage: t('ticketsPage.ticketRestored'),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
      });
      refreshNow();
    } catch (err) {
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('ticketsPage.restoreFailed') });
    } finally {
      setRestoringIds((prev) => { const next = new Set(prev); next.delete(id); return next; });
    }
  }, [refreshNow, t]);

  // Delete one ticket from its row (tickets:manage). The next row takes its place and the keyboard focus.
  const deleteRow = async (target: TicketSummary) => {
    setDeletingIds((prev) => new Set(prev).add(target.id));
    const result = await deleteTicket(target, t);
    setDeletingIds((prev) => new Set([...prev].filter((id) => id !== target.id)));
    if (result === 'signedOut') return;
    if (result === 'notConfirmed') {
      // It may be gone all the same: deleted by somebody else, or the answer was lost.
      setPaneRefresh((n) => n + 1);
      refreshNow();
      return;
    }
    // It may have been opened meanwhile.
    onWorkbenchDeleted(target.id);
    const place = ticketsRef.current.findIndex((tk) => tk.id === target.id);
    const rest = ticketsRef.current.filter((tk) => tk.id !== target.id);
    const next = rest[Math.min(Math.max(place, 0), rest.length - 1)] ?? null;
    const takeFocus = queueRowHasFocus(target.id);
    flushSync(() => {
      setTickets(rest);
      setBulkSelectedIds((prev) => new Set([...prev].filter((id) => id !== target.id)));
      if (takeFocus && next) setActiveId(next.id);
    });
    if (takeFocus) {
      const heading = rootRef.current?.querySelector<HTMLElement>('h1') ?? null;
      if (!next && heading) heading.tabIndex = -1;
      (next ? document.getElementById(queueOptionId(next.id)) : heading)?.focus({ preventScroll: true });
    }
    refreshNow();
  };

  const rowActionsOf = useTicketRowActions();
  const rowActionHost = {
    testIdPrefix: 'ticket-row',
    openHere: (ticket: TicketSummary, action?: TicketLinkAction) => openFocusWith(ticket, action ?? 'heading'),
    onAssignToMe: (ticket: TicketSummary) => void assignMe(ticket),
    onAskDelete: setRowDelete,
    deletingIds,
  };

  // r / n / e from the board open the active ticket first; the focus view
  // finishes the action once its detail (and composer) has loaded.
  const actFromBoard = useCallback((kind: 'reply' | 'internal' | 'resolve') => {
    if (!activeTicket) return;
    openFocusWith(activeTicket, kind);
  }, [activeTicket, openFocusWith]);
  // The ticket whose detail the focus view has; null on the board, and while another one loads.
  const readyTicket = useRef<string | null>(null);
  useEffect(() => { if (readyTicket.current !== focusTicketId) readyTicket.current = null; }, [focusTicketId]);
  const onWorkbenchReady = useCallback((id: string) => {
    readyTicket.current = id;
    const intent = pendingIntent.current;
    if (!intent || intent.id !== id) return;
    pendingIntent.current = null;
    if (intent.kind === 'heading') document.getElementById(TICKET_FOCUS_SUBJECT_ID)?.focus();
    else if (intent.kind === 'resolve') setResolveToken((n) => n + 1);
    else requestCompose(intent.kind);
  }, [requestCompose]);

  // A link can ask for the reply or for Resolve (`do=`, the row menus of other
  // pages). It waits for the ticket, and for the person's permissions, as the keys do.
  const asked = queueHash.action;
  const permissionsKnown = permissions !== undefined;
  useEffect(() => {
    if (!asked || !focusTicketId || !permissionsKnown) return;
    pendingIntent.current = { id: focusTicketId, kind: asked };
    actionTaken();
    if (readyTicket.current === focusTicketId) onWorkbenchReady(focusTicketId);
  }, [asked, focusTicketId, permissionsKnown, actionTaken, onWorkbenchReady]);

  const onEscape = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest(OVERLAY) || document.querySelector('[aria-modal="true"]')) return;
    const active = document.activeElement;
    // First Escape leaves the text field; only a second one leaves the ticket.
    if (isEditable(active) || isEditable(target)) { (active as HTMLElement | null)?.blur(); return; }
    if (inFocus) { leaveTicket(backToTriage); return; }
    (active as HTMLElement | null)?.blur();
  };

  const onPrevious = () => { const next = stepTarget(-1); if (next) leaveTicket(() => openFocus(next)); };
  const onNext = () => { const next = stepTarget(1); if (next) leaveTicket(() => openFocus(next)); };
  const openOffer = () => { if (nextOffer) leaveTicket(() => openFocus(nextOffer.ticket)); };

  const unreadOnly = holds(filter, UNREAD, holdsOne);
  useQueueKeyboard({
    onMove: (delta) => (inFocus ? (delta === 1 ? onNext() : onPrevious()) : moveActive(delta)),
    onOpen: () => {
      if (inFocus) { openOffer(); return; }
      if (activeTicket) openFocus(activeTicket);
    },
    onAssignMe: () => { if (mayWrite) void assignMe(inFocus ? focused : activeTicket); },
    onFocusReply: () => (inFocus ? focusTicketId && requestCompose('reply') : actFromBoard('reply')),
    onFocusInternal: () => (inFocus ? focusTicketId && requestCompose('internal') : actFromBoard('internal')),
    onResolve: () => (inFocus ? (focusTicketId && setResolveToken((n) => n + 1)) : actFromBoard('resolve')),
    // Bulk selection lives on the board of the live queue tabs only.
    onToggleBulk: inFocus || !liveTab || !mayWrite ? undefined : toggleActiveBulk,
    onEscape,
  });

  const tabCount = (id: Tab): number | null => {
    // The review badge is independent of /tickets/stats; show it only when non-empty.
    if (id === 'review') return reviewTotal > 0 ? reviewTotal : null;
    // The counts are of the whole tab: under a filter a press would show fewer.
    if (!stats || filter || queueHash.unreadableFilter !== undefined || searchText) return null;
    if (id === 'mine') return stats.mine;
    if (id === 'unassigned') return stats.unassigned;
    if (id === 'open') return stats.open;
    // Matches the tab's server definition (breached ∪ at-risk). Older /tickets/stats
    // payloads may lack atRisk — treat as 0 rather than hiding the badge.
    if (id === 'breaching') return stats.breached + (stats.atRisk ?? 0);
    return null;
  };

  const trueEmpty = !loading && tickets.length === 0 && !total && tabReady && tab === 'open' && !searchText && !search && !filter && !filterHeld && !error && !siteNamed;
  const tabLabel = (id: LiveTab) => t(/* i18n-dynamic */ `ticketsPage.tabs.${id}`);
  const prevTarget = inFocus ? stepTarget(-1) : null;
  const nextTarget = inFocus ? stepTarget(1) : null;
  const movedNotice = inFocus && focused && heldDroppedFromView && tab !== 'closed' && isClosedStatus(focused.status);
  // Held but no longer in this view for another reason (assigned out of
  // Unassigned, replied out of Breaching): say so instead of leaving "N of M"
  // to vanish silently. Only once the list is the current view's.
  const leftViewNotice = inFocus && focused && heldDroppedFromView && listIsCurrent && !movedNotice
    ? ticketDisplayNumber(focused)
    : null;

  const selectShown = () => canSelect && setBulkSelectedIds((prev) => new Set([...prev, ...tickets.map((tk) => tk.id)]));
  const selectedHere = tickets.filter((tk) => bulkSelectedIds.has(tk.id)).length;
  const selectionOff = canSelect ? undefined : t('ticketsPage.bulk.loading');
  /** For a question: how many of its tickets the person cannot see on the page. */
  const notOnPage = (ids: string[] | undefined): string => {
    const count = ids?.filter((id) => !tickets.some((tk) => tk.id === id)).length ?? 0;
    if (count === 1 && ids?.length === 1) return ` ${t('ticketsPage.itNotOnPage')}`;
    return count > 0 ? ` ${t('ticketsPage.someNotOnPage', { count })}` : '';
  };
  const listError = (testId: string) => error && (error.kind === 'forbidden' && siteFilter
    ? <AccessDenied message={t(/* i18n-dynamic */ error.titleKey)} testId={testId} />
    : <LoadErrorState error={error} title={t(/* i18n-dynamic */ error.titleKey)} onRetry={() => void fetchTickets()} testId={testId} />);
  const pager = (
    <ListPager
      page={page}
      pageSize={pageSize}
      total={shownTotal}
      pageRowCount={tickets.length}
      onPageChange={goToPage}
      onPageSizeChange={(size) => goToPage(1, size)}
      pageSizes={QUEUE_PAGE_SIZES}
      testId="tickets-pager"
    />
  );

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col" style={fillHeight ? { height: fillHeight } : undefined} data-print="whole" data-testid="tickets-page">
      {leaveTicketDialog}
      {/* Outside the board, which is hidden in focus: j/k on the board and
          every ticket opened (from the board, j/k in focus, the next-ticket
          offer) are announced here. */}
      <p role="status" className="sr-only" data-testid="tickets-queue-announcer">{announcement}</p>
      <div hidden={inFocus} className="flex min-h-0 flex-1 flex-col" data-testid="tickets-triage">
        {/* Under a site the queue holds only tickets with a device there, so
            the heading names the devices, not "all of this site's tickets".
            In focus the subject is the page's one first-level heading. */}
        <div ref={headerRef} className="mb-3">
          {!inFocus && (
            <PageHeader
              title={siteNamed ? t('ticketsPage.siteDevicesTitle') : t('ticketsPage.title')}
              headingTestId="tickets-heading"
              actions={(canImport || mayWrite) && (
                <>
                  {canImport && (
                    <a
                      href="/tickets/import"
                      className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
                      data-testid="tickets-import-button"
                    >
                      <Upload className="h-4 w-4" aria-hidden="true" /> {t('ticketsPage.importTickets')}
                    </a>
                  )}
                  {mayWrite && <a
                    href="/tickets/new"
                    className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                    data-testid="tickets-create-button"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" /> {t('ticketsPage.createTicket')}
                  </a>}
                </>
              )}
            />
          )}
        </div>

        {siteNamed && (
          <div className="mb-3">
            <SiteScopeChip scope={siteFromHash.scope} onRemove={siteFromHash.remove} onRetry={siteFromHash.retry} />
          </div>
        )}

        <div className="mb-3 space-y-2">
          <OverflowTabs
            tabs={[
              // These five are plain informational counts (muted text,
              // including "0") — not the "needs attention" signal
              // `OverflowTab.count`/`CountBadge` renders (amber pill, hidden on
              // a falsy count). Appending the number onto the label keeps that
              // plain meaning. Only Review queue is a genuine "needs
              // attention" count and uses the real prop.
              ...TABS.map((tabItem): OverflowTab => {
                const label = tabLabel(tabItem.id);
                const count = tabCount(tabItem.id);
                return { id: tabItem.id, label: count !== null ? `${label} ${formatNumber(count)}` : label, icon: null };
              }),
              ...((reviewAvailable === true || tab === 'review') && reviewOffered
                ? [{ id: 'review', label: t('ticketsPage.reviewQueue'), icon: null, count: tabCount('review') ?? undefined } satisfies OverflowTab]
                : []),
              // Soft-deleted queue. tickets:manage only (server re-enforces via
              // deleted=only → 403 for non-managers), so the tab stays hidden otherwise.
              ...(canManage || tab === 'archived'
                ? [{ id: 'archived', label: t('ticketsPage.archived'), icon: null } satisfies OverflowTab]
                : []),
            ]}
            activeTab={tab}
            onTabChange={(id) => setTab(id as Tab)}
            testIdPrefix="tickets-tab-"
          />
          {tab !== 'review' && (
            <TicketFilterBar
              state={bar}
              supports={supports}
              tab={tab}
              categories={categories}
              assignees={assignees}
              tickets={tickets}
              config={config}
              sort={sort}
              onSort={(next) => writeHash({ sort: next })}
              showMerged={showMerged}
              onShowMerged={(next) => writeHash({ showMerged: next })}
            />
          )}
        </div>

        <StateRegion label={t('ticketsPage.title')} className="flex min-h-0 flex-1 flex-col">
        <SortedByDueDate.Provider value={sort === 'due'}>
        {siteHeld || (!isLiveTab(tab) && !tabReady) ? null : tab === 'review' ? (
          <div className="min-h-0 flex-1 overflow-y-auto" data-main-place="" data-testid="tickets-review-pane">
            <InboundReviewQueue onTotalChange={setReviewTotal} />
          </div>
        ) : heldField ? (
          <FieldHeldState field={heldField} onRemove={() => bar.setFilter(withoutField(filter!, heldField))} />
        ) : filterHeld ? (
          <UnreadableFilterState onClear={bar.clearFilters} testId="tickets-filter-held" />
        ) : tab === 'archived' ? (
          <div className="flex min-h-0 max-sm:min-h-[80dvh] flex-1 flex-col rounded-lg border" data-testid="tickets-archived-pane">
            {error ? (
              <div className="p-4">{listError('tickets-archived-error')}</div>
            ) : (
              <>
                <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto" data-main-place="">
                  <TicketArchivedList
                    tickets={tickets}
                    loading={loading}
                    config={config}
                    onRestore={(tk) => void restoreTicket(tk.id)}
                    restoringIds={restoringIds}
                    onClearFilters={filter || search ? bar.clearFilters : undefined}
                  />
                </div>
                {pager}
              </>
            )}
          </div>
        ) : trueEmpty ? (
          // Only the open tab was read: this never says that there are no tickets at all.
          <EmptyState
            headingLevel={2}
            title={t('ticketsPage.empty.title')}
            description={t('ticketsPage.empty.description')}
            testId="tickets-empty"
            action={(
              <>
                {mayWrite && <a href="/tickets/new" className="inline-flex items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90" data-testid="tickets-empty-create">{t('ticketsPage.createTicket')}</a>}
                <button type="button" onClick={() => setTab('closed')} className="ml-2 rounded-md border px-3 text-sm hover:bg-muted" data-testid="tickets-empty-closed">{t('ticketsPage.empty.viewClosed')}</button>
              </>
            )}
            secondary={(
              <span className="flex flex-wrap justify-center gap-x-4 gap-y-1">
                {opensEmailTab && <a href="/settings/ticketing#email" className="text-primary-ink hover:underline" data-testid="tickets-empty-email">{t('ticketsPage.empty.setUpEmail')}</a>}
                <a href="/settings/ticketing" className="text-primary-ink hover:underline" data-testid="tickets-empty-settings">{t('ticketsPage.ticketingSettings')}</a>
              </span>
            )}
          />
        ) : error ? (
          listError('tickets-error')
        ) : (
          // On a phone the filter bar takes most of the height: the page scrolls instead of the list getting none.
          <>
          <div className="flex min-h-0 max-sm:min-h-[80dvh] flex-1 flex-col overflow-hidden rounded-lg border">
            <div className="flex items-center gap-2 border-b px-3 py-1.5">
              {mayWrite && <button
                type="button"
                onClick={selectShown}
                disabled={!canSelect}
                title={selectionOff}
                data-testid="tickets-select-all-header"
                className="text-xs text-muted-foreground hover:text-foreground hover:underline disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('ticketsPage.selectAll', { count: tickets.length })}
              </button>}
              {/* The queue's single keys are otherwise undiscoverable: this
                  opens the global `?` card, which lists them. */}
              <button
                type="button"
                onClick={() => useUiStore.getState().openShortcutsHelp()}
                aria-label={t('common:layout.shortcuts.title')}
                aria-keyshortcuts="?"
                data-testid="tickets-shortcuts-hint"
                className="ml-auto inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                {t('ticketsPage.shortcutsButton')}
                <kbd aria-hidden="true" className={cn('inline-flex min-w-4 items-center justify-center rounded border bg-muted px-1 font-mono text-xs font-semibold leading-4', NEUTRAL_CHIP_TEXT)}>?</kbd>
              </button>
            </div>
            <div className="relative flex min-h-0 flex-1 flex-col">
              <div
                ref={scrollRef}
                className="min-h-0 flex-1 overflow-y-auto"
                data-main-place=""
                data-testid="tickets-queue-scroll"
                onScroll={(e) => { if (!inFocus) savedScroll.current = e.currentTarget.scrollTop; }}
              >
                <TicketQueueList
                  tickets={tickets}
                  selectedId={activeId}
                  onSelect={openFocus}
                  onRowFocus={(tk) => setActiveId(tk.id)}
                  loading={loading}
                  config={config}
                  onClearFilters={filter || search ? bar.clearFilters : undefined}
                  onClearUnreadReplies={unreadOnly ? () => bar.setFilter(withCondition(filter, UNREAD, holdsOne, false)) : undefined}
                  bulkSelectedIds={bulkSelectedIds}
                  onToggleSelect={mayWrite ? toggleBulkSelect : undefined}
                  selectionOff={selectionOff}
                  hostHandlesArrowKeys
                  rowActions={(tk) => rowActionsOf(tk, rowActionHost)}
                />
              </div>
              {mayWrite && bulkSelectedIds.size > 0 && (
                <TicketBulkBar
                  count={bulkSelectedIds.size}
                  // Not known while the rows are another page's.
                  offPage={canSelect ? bulkSelectedIds.size - selectedHere : 0}
                  shown={tickets.length}
                  running={bulkBusy}
                  loading={!canSelect}
                  lists={bulkLists}
                  choice={bulkChoice}
                  onChoice={setBulkChoice}
                  onSelectAll={selectShown}
                  onApply={applyBulk}
                  onDelete={canManage ? askBulkDelete : undefined}
                  onClear={clearBulkSelection}
                />
              )}
            </div>
            {pager}
          </div>
          </>
        )}
        </SortedByDueDate.Provider>
        </StateRegion>
      </div>

      {inFocus && (
        <div className="flex min-h-0 flex-1 flex-col" data-testid="tickets-focus">
          <TicketFocusStrip
            tabLabel={isLiveTab(tab) ? tabLabel(tab) : tabLabel('open')}
            position={focusIndex >= 0 && listIsCurrent ? { index: (page - 1) * pageSize + focusIndex + 1, total: total ?? tickets.length } : null}
            onBack={() => leaveTicket(backToTriage)}
            onPrevious={onPrevious}
            onNext={onNext}
            canPrevious={prevTarget !== null}
            canNext={nextTarget !== null}
            previousStop={page > 1 ? t('ticketFocus.firstOnPage') : undefined}
            nextStop={total !== null && page * pageSize < total ? t('ticketFocus.lastOnPage') : undefined}
          />
          {(movedNotice || leftViewNotice || nextOffer) && (
            // One ruled band on the header's gutter: where the ticket went, and what is next.
            <div className="flex shrink-0 flex-wrap items-center gap-x-6 gap-y-2 border-b bg-muted/40 px-4 py-2" data-testid="ticket-focus-notice-band">
              {movedNotice && focused && (
                // #9564: the ticket left this view (resolved/closed from an
                // open-only tab); say where it went instead of vanishing it.
                <p role="status" className="flex items-center gap-2 text-sm" data-testid="tickets-moved-to-closed">
                  <span>
                    {t('ticketsPage.movedToClosed.message', {
                      status: ticketStatusName(t, focused.status, focused.statusName, config),
                      tab: t('ticketsPage.tabs.closed'),
                    })}
                  </span>
                  <button
                    type="button"
                    onClick={() => { tabChangedInFocus.current = true; setTab('closed'); }}
                    className="font-medium text-primary-ink hover:underline"
                    data-testid="tickets-moved-to-closed-view"
                  >
                    {t('ticketsPage.movedToClosed.view', { tab: t('ticketsPage.tabs.closed') })}
                  </button>
                </p>
              )}
              {leftViewNotice && (
                <p role="status" className="text-sm" data-testid="tickets-left-view">
                  {/* With more pages it may stand on another one. */}
                  {page > 1 || (total ?? 0) > pageSize
                    ? t('ticketsPage.ticketNotOnPage', { number: leftViewNotice })
                    : t('ticketsPage.ticketNotInView', { number: leftViewNotice })}
                </p>
              )}
              {nextOffer && <TicketNextOffer ticket={nextOffer.ticket} onOpen={openOffer} />}
            </div>
          )}
          <div className="min-h-0 flex-1">
            {focusTicketId ? (
              <TicketWorkbench
                focusCommentId={queueHash.comment}
                activeTab={queueHash.ticketTab ?? 'conversation'}
                onTabChange={setTicketTab}
                ticketId={focusTicketId}
                namesPage
                resolveToast={resolveToastFor}
                resolveRequestToken={resolveToken}
                composeRequest={composeRequest}
                refreshToken={paneRefresh}
                assignees={assignees}
                categories={activeCategories}
                readListAgain={{ assignees: readAssigneesAgain, categories: categoryList.readAgain }}
                onTicketPatched={onWorkbenchPatched}
                onDeleted={onWorkbenchDeleted}
                onMerged={onWorkbenchMerged}
                onChanged={scheduleReconcile}
                onReady={onWorkbenchReady}
              />
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground" data-testid="tickets-no-selection">
                {!absentState && <h1 className="sr-only" data-stand-in-heading="">{t('ticketRecord.heading', { number: focusKey })}</h1>}
                <StateRegion label={t('ticketsPage.title')} className="flex w-full justify-center p-4">
                {absentState && focusKey ? (
                  <div className="w-full">
                    <RecordState
                      id={focusKey}
                      object={t('ticketRecord.object')}
                      home={{ href: '/tickets', label: t('ticketRecord.backToQueue') }}
                      // Under a site only its tickets were looked through.
                      notFoundDetail={async (number) => (siteFilter
                        ? stableT('ticketsPage.ticketNotInView', { number })
                        : stableT('ticketRecord.message', { number, message: stableT('ticketRecord.notFoundDetail') }))}
                      status={absentState}
                      onRetry={lookUpAgain}
                      testId="tickets-deeplink"
                    />
                  </div>
                ) : lookupFailed ? (
                  <ErrorState
                    title={t('ticketsPage.ticketNotLoaded', { number: lookupFailed })}
                    onRetry={() => setLookupAttempt((n) => n + 1)}
                    testId="tickets-lookup-failed"
                  />
                ) : error && !loading ? (
                  // The board's error pane is hidden in focus, and a ticket
                  // number cannot resolve without the list: say so here.
                  listError('tickets-focus-error')
                ) : (
                  <div className="w-full max-w-xl animate-pulse space-y-3 p-6" data-state-loading="" data-testid="tickets-focus-loading">
                    <div className="h-5 w-2/3 rounded bg-muted" /><div className="h-4 w-1/3 rounded bg-muted/60" />
                  </div>
                )}
                </StateRegion>
              </div>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={bulkQuestion !== null}
        onClose={() => setBulkQuestion(null)}
        onConfirm={() => { if (bulkQuestion) void sendBulk(bulkQuestion.body, bulkQuestion.field, bulkQuestion.leftOut); setBulkQuestion(null); }}
        title={bulkQuestion?.title ?? ''}
        message={((bulkQuestion?.withOpenSteps ? t('ticketsPage.bulkQuestion.openSteps', { count: bulkQuestion.withOpenSteps }) : bulkQuestion?.targetsNote ?? '')
          + notOnPage(bulkQuestion?.body.ticketIds)
          + (bulkQuestion?.leftOut.ids.length ? ` ${t('ticketsPage.bulkQuestion.unchanged', { count: bulkQuestion.leftOut.ids.length })}` : '')).trim()}
        confirmLabel={bulkQuestion?.withOpenSteps ? t('ticketsPage.bulkQuestion.closeAnyway') : t('common:actions.apply')}
        variant="warning"
        dialogTestId="tickets-bulk-question"
        confirmTestId="tickets-bulk-question-confirm"
      />
      <ConfirmDialog
        open={rowDelete !== null}
        onClose={() => setRowDelete(null)}
        onConfirm={() => { if (rowDelete) void deleteRow(rowDelete); setRowDelete(null); }}
        title={t('ticketsPage.rowDeleteDialog.title', { number: rowDelete ? ticketDisplayNumber(rowDelete) : '' })}
        message={t('ticketsPage.rowDeleteDialog.message', { subject: rowDelete?.subject ?? '' })}
        confirmLabel={t('ticketWorkbench.deleteDialog.confirm')}
        dialogTestId="tickets-row-delete-dialog"
        confirmTestId="tickets-row-delete-confirm"
      />
      <ConfirmDialog
        open={bulkDelete !== null}
        onClose={() => setBulkDelete(null)}
        onConfirm={() => { if (bulkDelete) void sendBulk({ ticketIds: bulkDelete.ids, action: 'delete' }, null, bulkDelete.leftOut); setBulkDelete(null); }}
        title={t('ticketsPage.bulkDeleteDialog.title', { count: bulkDelete?.ids.length ?? 0 })}
        message={t('ticketsPage.bulkDeleteDialog.message') + notOnPage(bulkDelete?.ids)
          + (bulkDelete?.leftOut.ids.length ? ` ${t('ticketsPage.bulkDeleteDialog.merged', { count: bulkDelete.leftOut.ids.length })}` : '')}
        confirmLabel={t('ticketsPage.bulkDeleteDialog.confirm')}
        dialogTestId="tickets-bulk-delete-dialog"
        confirmTestId="tickets-bulk-delete-confirm"
      />
    </div>
  );
}
