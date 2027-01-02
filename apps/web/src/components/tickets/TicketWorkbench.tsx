import { useRecordPageContext } from '@/hooks/useRecordPageContext';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { createStore } from 'zustand/vanilla';
import { cn } from '@/lib/utils';
import { customerTicketNumber, type TicketTemplateVars } from '@breeze/shared';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { listCannedResponses, type CannedResponse } from '../../lib/ticketResponseTemplatesApi';
import { errorKindOf } from '../../lib/httpError';
import { ActionError } from '../../lib/runAction';
import { watchOutcome } from '../../lib/watchOutcome';
import { requireApiAnswer } from '../../lib/unknownOutcome';
import { TicketActionProvider, useTicketMessages } from './ticketActionContext';
import { showToast } from '../shared/Toast';
import { useTicketSessionStore } from '../../stores/ticketSessionStore';
import { useTicketOnScreen } from './useTicketOnScreen';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import { usePermissions } from '../../lib/permissions';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useReadOnReturn } from '../../hooks/useReadOnReturn';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { RecordHeader, RecordState } from '../shared/record';
import { StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import type { TicketTab } from './ticketsPageHash';
import TicketRefreshNotice from './TicketRefreshNotice';
import MergeTicketDialog from './MergeTicketDialog';
import { TicketTriageControls, ticketHeader } from './TicketFocusHeader';
import TicketAiCards from './TicketAiCards';
import TicketConversation from './TicketConversation';
import TicketComposerZone from './TicketComposerZone';
import TicketSituationColumn from './TicketSituationColumn';
import TicketWorkPanel from './TicketWorkPanel';
import TicketMoveOrgDialog from './TicketMoveOrgDialog';
import TicketEndpointLine from './TicketEndpointLine';
import { useTicketEndpoint } from './useTicketEndpoint';
import { useTicketAiAssist } from './useTicketAiAssist';
import { useAssistLive } from './useAssistLive';
import { keptAnotherNote, readResolver, useResolveOutcome, type ResolveConflict } from './useResolveOutcome';
import { useMergedTicketRefs } from './useMergedTicketRefs';
import { useStickyScrollPadding } from './useStickyScrollPadding';
import { assignTicketToMe } from './ticketRowRequests';
import type { TicketType } from './ticketType';
import type { TicketDetail, TicketStatus, TicketPriority } from './ticketConfig';
import type { OrgOption, UserOption } from './ticketWorkbenchTypes';
import { fetchTicketConfig, type TicketConfig } from '../../lib/ticketConfigApi';
import { useIsOrganizationScope } from '../../lib/partnerOnlyFeatures';
import { onTimerChanged, onBillingChanged } from '../../lib/timerActions';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useStableT } from '@/lib/i18n/useStableT';
import { useOpenedRecord } from '../layout/usePageItemName';
import WispTalkButton from '@/components/wisp/WispTalkButton';

interface Props {
  ticketId: string;
  focusCommentId?: string | null;
  onChanged?: () => void;       // queue refresh hook (debounced background reconcile)
  // Optimistic row patch: lets the host update the matching queue row in place
  // the instant a mutation lands, so the list reflects the change without waiting
  // for (or paying for) a full list refetch. `onChanged` still reconciles after.
  onTicketPatched?: (id: string, patch: Partial<TicketDetail>) => void;
  // Fired after a successful soft-delete, so a host holding this ticket in its
  // pane (TicketsPage's post-resolve hold, #9564) lets go of it.
  onDeleted?: (id: string) => void;
  // Fired after this ticket is merged into another (#8972). The queue host
  // moves its focus to the survivor when the source is still the ticket in
  // focus; without a host the workbench navigates to the survivor itself.
  onMerged?: (survivorId: string, survivorNumber: string | null, sourceId: string) => void;
  // Fired once a ticket's detail has loaded (the composer is mounted), so the
  // host can finish a shortcut that opened the ticket (r / n / e from the queue).
  onReady?: (id: string) => void;
  expanded?: boolean;            // standalone full page: names the page, owns the hash, leaves on delete
  /** Names the browser tab after the ticket (the focus view). Defaults to `expanded`. */
  namesPage?: boolean;
  resolveRequestToken?: number;  // increments when the page-level `e` shortcut asks to open the resolve form
  /** Increments when the page-level `r` / `n` shortcut asks for the composer
   *  in that mode. Honoured from either tab; ignored (nothing changes) while a
   *  resolve or pending form holds the composer's place. */
  composeRequest?: { mode: 'reply' | 'internal'; token: number };
  refreshToken?: number;         // bumped by bulk actions in the queue after they mutate tickets
  // Host-supplied assignee list (TicketsPage already fetches /users for its
  // filter bar). When provided — including null for "picker hidden" — the
  // workbench skips its own /users fetch; undefined keeps the standalone
  // self-fetch.
  assignees?: UserOption[] | null;
  categories?: Array<{ id: string; name: string }>;
  /** Toast "Ticket resolved" on resolve. The queue host passes a function,
   *  asked once the resolve has landed: false when its next-ticket offer will
   *  say so instead. */
  resolveToast?: boolean | ((ticketId: string) => boolean);
  /** The tab below 1024px, when the host holds it (in its address). Without it the workbench does. */
  activeTab?: TicketTab;
  /** A tab was pressed, or something in it is to be seen. Never on a wide screen, which shows both. */
  onTabChange?: (tab: TicketTab) => void;
}

/**
 * Below 640px, and in a window too low to leave the conversation about 240px
 * beside the header and the composer, the whole workbench scrolls in place of
 * the conversation and the details.
 */
const PAGE_SCROLLS = 'max-sm:overflow-visible max-sm:basis-auto [@media(max-height:719px)]:overflow-visible [@media(max-height:719px)]:basis-auto';

/** Beside a conversation that scrolls with the page, the details stay in view and scroll on their own. */
const DETAILS_STAY = '[@media(max-height:719px)]:sticky [@media(max-height:719px)]:top-0 [@media(max-height:719px)]:max-h-[calc(100dvh-10rem)] [@media(max-height:719px)]:overflow-y-auto';

const TAB_ID_PREFIX = 'ticket-workbench-tab-';

/** Equal for Join live's reload: `slaBusinessMinutesRemaining` is recomputed on every read, so it is left out. */
function sameTicket(a: TicketDetail, b: TicketDetail): boolean {
  const strip = ({ slaBusinessMinutesRemaining: _sla, ...rest }: TicketDetail) => rest;
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

export default function TicketWorkbench({ ticketId, focusCommentId, onChanged, onTicketPatched, onDeleted, onMerged, onReady, expanded, namesPage, resolveRequestToken, composeRequest, refreshToken, assignees: assigneesProp, categories = [], resolveToast = true, activeTab, onTabChange }: Props) {
  const { t } = useTranslation('tickets');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [ticket, setTicket] = useState<TicketDetail | null>(null);
  // Bumped when the caller-verification modal reports a change so the header
  // badge re-reads the server's ticket freshness projection.
  const [callerRevision, setCallerRevision] = useState(0);
  // The focus view and the standalone page name the browser tab; an embedded
  // preview must not relabel its host page.
  useOpenedRecord((namesPage ?? expanded) && ticket ? {
    path: `/tickets/${ticket.id}`,
    title: t('pages:titles.ticketsDetail'),
    name: [ticket.internalNumber, ticket.subject].filter(Boolean).join(' '),
    orgId: ticket.orgId,
  } : null);
  useRecordPageContext(ticket ? { kind: 'ticket', id: ticket.id, orgId: ticket.orgId, label: [ticket.internalNumber ?? ticket.id.slice(0, 8), ticket.subject].filter(Boolean).join(' ') } : null);
  const [loading, setLoading] = useState(true);
  /** Why there is no ticket to show. */
  const [failure, setFailure] = useState<LoadError | null>(null);
  /** The ticket on screen could not be read again. */
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [resolveOpen, setResolveOpen] = useState(false);
  // What is typed in the resolve and pending forms. Only the open form subscribes,
  // so a key does not render the thread; kept here because it outlives the form
  // (Cancel keeps the note, and so does a reload that takes the ticket away).
  const [resolutionNote] = useState(() => createStore(() => ''));
  const [pendingReason] = useState(() => createStore(() => ''));
  const [pendingOpen, setPendingOpen] = useState<'pending' | 'on_hold' | null>(null);
  // When the user picks a custom-status row (config path), its id is stashed so
  // the gated resolve/pending POST sends {statusId}; null means the core path.
  const [pendingStatusId, setPendingStatusId] = useState<string | null>(null);
  // Checklist soft-confirm on resolve/close (#5808 W01 Task 12): a client-side
  // nudge only — never a server-side refusal. `checklistCounts` is fed by
  // TicketChecklistCard's onCountsChange; `checklistConfirm` holds the deferred
  // status-change action while the confirm prompt is shown, or null when none
  // is pending.
  const [checklistCounts, setChecklistCounts] = useState<
    { done: number; total: number; known: boolean } | null
  >(null);
  const [checklistConfirm, setChecklistConfirm] = useState<(() => void) | null>(null);
  const [moveOrgOpen, setMoveOrgOpen] = useState(false);
  const [editingSubject, setEditingSubject] = useState(false);
  const selectedOrg = useOrgScope();
  // What the composer was last asked for (r / n), handed down once the
  // conversation is the visible tab.
  const [composerFocus, setComposerFocus] = useState<{ mode: 'reply' | 'internal'; token: number } | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [mergeOpen, setMergeOpen] = useState(false);
  // Below 1024px the conversation and the situation column are two tabs. A sheet of
  // paper is narrower than that and gets both.
  const wide = useMediaQuery('print, (min-width: 1024px)', true);
  const [ownTab, setOwnTab] = useState<TicketTab>('conversation');
  const focusTab = activeTab ?? ownTab;
  const tabHost = useRef({ wide, onTabChange });
  tabHost.current = { wide, onTabChange };
  const setFocusTab = useCallback((next: TicketTab) => {
    setOwnTab(next);
    if (!tabHost.current.wide) tabHost.current.onTabChange?.(next);
  }, []);
  // Reveal the tab before the feed consumes the anchor, including late arrivals.
  const anchor = focusCommentId && ticket?.comments?.find(c =>
    c.id === focusCommentId && !c.deleted && (c.commentType === 'comment' || c.commentType === 'internal')
  )?.id;
  useEffect(() => {
    if (anchor) setFocusTab('conversation');
  }, [anchor, setFocusTab]);
  // Where the workbench scrolls: the pinned tab bar and composer zone, kept out of where a
  // linked message lands (#14081).
  const workbenchRef = useRef<HTMLDivElement>(null);
  const tabBarRef = useRef<HTMLDivElement>(null);
  const composerZoneRef = useRef<HTMLDivElement>(null);
  const measurePinned = useStickyScrollPadding(workbenchRef, tabBarRef, composerZoneRef, [ticket?.id, !wide]);
  // Soft-delete is tickets:manage-gated (server re-enforces). UX-only gate.
  const { permissions, can } = usePermissions();
  const canManage = can('tickets', 'manage');
  // #7900: type edits and link add/remove need tickets:write (UX only; the API re-checks).
  const canWrite = can('tickets', 'write');
  // #8972: a merged tombstone is read-only — every ticket write answers 409
  // TICKET_MERGED. `merged` hides or disables each write control; `canEdit` is
  // the write gate for the controls that were tickets:write-gated already.
  const merged = Boolean(ticket?.mergedIntoTicketId);
  const canEdit = canWrite && !merged;
  const canWriteOrg = can('organizations', 'write');
  const canMove = canEdit && canWriteOrg;
  const currentUserId = useAuthStore((s) => s.user?.id);
  // Read by the page's shortcuts, which open nothing the viewer could not send.
  const canWriteRef = useRef(canWrite);
  canWriteRef.current = canWrite;
  // The device's live state, read once for the Details panel and, below
  // 1024px, the endpoint line under the header.
  const canReadDevice = can('devices', 'read');
  const canRemote = can('remote', 'access');
  const endpoint = useTicketEndpoint(ticket?.deviceId ?? null, canReadDevice);
  // GET /orgs/organizations returns the full org row for partner/system scope,
  // which carries currency_code (wave 1); the parts card needs it for catalog
  // prefill (#3775). Org-scoped callers get a name-only projection → undefined.
  // The organization switcher reads the same list for every page: that answer is
  // used here, and the workbench reads its own only where that one is not enough.
  const switcherOrgs = useOrgStore((s) => s.organizations);
  const switcherAnswered = useOrgStore((s) => s.organizationsLoaded || s.organizationsFailure === 'failed');
  const [readOrgs, setReadOrgs] = useState<OrgOption[] | null>(null);
  const [readingOrgs, setReadingOrgs] = useState(false);
  // Ticket configuration (custom statuses + priority labels). null = not loaded
  // or fetch failed; every render falls back to the static core config.
  const [config, setConfig] = useState<TicketConfig | null>(null);
  // The resolution_note draft (if any) prefilled into the currently-open
  // resolve form; sent back as `aiDraftId` so the server consumes it in the
  // same transaction as the resolve CAS.
  const [resolveDraftId, setResolveDraftId] = useState<string | null>(null);

  // Partner canned responses for the reply composer. An empty list hides the
  // picker; a list that could not be read is said in its place.
  const [cannedTemplates, setCannedTemplates] = useState<CannedResponse[]>([]);
  const [cannedFailed, setCannedFailed] = useState(false);
  const agentName = useAuthStore((s) => s.user?.name) ?? '';
  // #9180: offer "all organizations" when saving checklist steps as a template.
  // UI hint only — the API re-checks canManagePartnerWidePolicies.
  // Checklists are partner/system-scope only, so this flag alone is the gate.
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;

  // null = picker hidden (no USERS_READ etc.); degrade to a label, with Unassign in More.
  const [fetchedAssignees, setFetchedAssignees] = useState<UserOption[] | null>(null);
  const assigneesProvided = assigneesProp !== undefined;
  const assignees = assigneesProvided ? assigneesProp : fetchedAssignees;

  // `background: true` reconciles after a mutation without the loading flag — no
  // skeleton, no aria-busy, and a failed reconcile is swallowed so it can't wipe
  // out an already-applied optimistic update or surface a spurious error pane.
  //
  // `keepIfUnchanged` (Join live's 3 s feed reload, #13240 W08) keeps the same
  // ticket object when the server's copy is identical, so a quiet tick re-runs
  // nothing that depends on `ticket` (the AI panels refetch on every new
  // object, and the triage panel would flicker its loading line). The
  // comparison leaves out `slaBusinessMinutesRemaining`, which the server
  // recomputes on every read and would otherwise make every tick a change.
  //
  // Every answer is checked against what is current when it lands: one asked
  // for another ticket is dropped (it must never paint over the ticket now on
  // screen), and so is one asked for before the read whose answer is on
  // screen. One asked for before a newer local change (`mutationEpochRef`,
  // bumped by afterMutation) is dropped too, unless no ticket is on screen yet:
  // there is no newer value to protect then, and the reload that follows the
  // change can fail in silence, which would leave the skeleton up for good.
  //
  // null once this view is gone, so that an answer that arrives later moves nothing.
  const currentTicketIdRef = useRef<string | null>(ticketId);
  currentTicketIdRef.current = ticketId;
  useEffect(() => {
    currentTicketIdRef.current = ticketId;
    return () => { currentTicketIdRef.current = null; };
  }, [ticketId]);
  const ticketAction = useTicketMessages({ ticketId, ticket, onScreenId: currentTicketIdRef, t: stableT });
  const { messageText, runAction } = ticketAction;
  const mutationEpochRef = useRef(0);
  const askedRef = useRef(0);
  const answeredRef = useRef(0);
  /** When the ticket was last read, for a return to the window; 0 while it was not. */
  const readAtRef = useRef(0);
  const hasTicketRef = useRef(false);
  hasTicketRef.current = ticket !== null;
  const load = useCallback(async (opts?: { background?: boolean; keepIfUnchanged?: boolean }) => {
    const background = opts?.background ?? false;
    // After an action, or asked for by the person: if this read fails, the next return to the window reads at once.
    if (!opts?.keepIfUnchanged) readAtRef.current = 0;
    const requestedId = ticketId;
    const epoch = mutationEpochRef.current;
    const asked = ++askedRef.current;
    const stale = () => currentTicketIdRef.current !== requestedId || asked < answeredRef.current
      || (hasTicketRef.current && mutationEpochRef.current !== epoch);
    if (!background) {
      setLoading(true);
      setFailure(null);
    }
    try {
      const res = await fetchWithAuth(`/tickets/${requestedId}`);
      if (!res.ok) throw loadErrorFromStatus(res.status, await res.json().catch(() => undefined));
      const next = ((await res.json()) as { data?: TicketDetail } | null)?.data;
      if (stale()) return;
      if (!next) throw { kind: 'error', retryable: true } satisfies LoadError;
      answeredRef.current = asked;
      readAtRef.current = Date.now();
      setTicket((prev) => (opts?.keepIfUnchanged && prev && prev.id === next.id && sameTicket(prev, next) ? prev : next));
      setRefreshFailed(false);
    } catch (e) {
      if (background || stale()) return; // swallow — the mutation already succeeded
      const why = loadErrorFromThrown(e);
      if (!why) return; // the session ended: the sign-in redirect answers it
      answeredRef.current = asked;
      const refused = why.kind === 'forbidden' || why.kind === 'notFound';
      // The ticket on screen, and what is being written in it, outlive a read that got no answer about it.
      if (hasTicketRef.current && !refused) setRefreshFailed(true);
      else {
        setTicket(null);
        setFailure(refused ? why : { ...why, retryable: true });
      }
    } finally {
      // A load for a ticket no longer on screen leaves the current one's flag alone.
      if (!background && currentTicketIdRef.current === requestedId) setLoading(false);
    }
  }, [ticketId]);

  useEffect(() => { void load(); }, [load]);

  // The host finishes queue shortcuts (r / n / e) once the composer exists.
  const loadedId = ticket?.id ?? null;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  useEffect(() => { if (loadedId) onReadyRef.current?.(loadedId); }, [loadedId]);

  // Load the partner's canned responses once, and again when asked to.
  // Response templates are partner-only on the API: an organization-scope token
  // gets an empty picker without asking (#13578).
  const orgScope = useIsOrganizationScope();
  const readingCannedRef = useRef(false);
  const loadCanned = useCallback(async (): Promise<boolean> => {
    readingCannedRef.current = true;
    try {
      setCannedTemplates(await listCannedResponses());
      setCannedFailed(false);
      return true;
    } catch (e) {
      console.debug('[TicketWorkbench] canned responses unavailable', e);
      setCannedTemplates([]);
      // Refused is not failed: another try would be refused, too.
      setCannedFailed(errorKindOf(e) === 'other');
      return false;
    } finally {
      readingCannedRef.current = false;
    }
  }, []);
  useEffect(() => {
    if (orgScope) {
      setCannedTemplates([]);
      setCannedFailed(false);
      return;
    }
    void loadCanned();
  }, [orgScope, loadCanned]);
  const retryCanned = useCallback(async () => {
    if (readingCannedRef.current) return;
    if (!(await loadCanned())) showToast({ type: 'error', message: stableT('cannedResponsePicker.loadFailed') });
  }, [loadCanned, stableT]);

  // Merge-variable values resolved from the current ticket + signed-in agent,
  // applied when a canned response is inserted into the composer. `partner_name`
  // isn't on the ticket payload, so it's left blank client-side (the server fills
  // it for auto-replies); the picker renders unknown/blank vars as empty.
  const templateVars = useMemo<TicketTemplateVars>(() => {
    if (!ticket) return {};
    const vars: TicketTemplateVars = {
      // The number the customer sees (#12865): this text is sent to them.
      ticket_number: customerTicketNumber(ticket) ?? '',
      ticket_subject: ticket.subject ?? '',
      requester_name: ticket.submitterName ?? '',
      requester_email: ticket.submitterEmail ?? '',
      org_name: ticket.orgName ?? '',
      partner_name: '',
      agent_name: agentName,
      current_status: String(ticket.status ?? ''),
      current_priority: String(ticket.priority ?? ''),
    };
    return vars;
  }, [ticket, agentName]);

  // Shared post-mutation path: paint the change locally for instant feedback,
  // tell the host to patch its queue row, then reconcile in the background. The
  // controlled selects bind to `ticket.*`, so without the optimistic patch they
  // snap back to the old value until the reconcile GET lands — the visible lag.
  const afterMutation = useCallback((optimistic?: Partial<TicketDetail>) => {
    // The answer came with the next ticket open: the change is the row's alone.
    if (currentTicketIdRef.current !== ticketId) {
      if (optimistic) onTicketPatched?.(ticketId, optimistic);
      onChanged?.();
      return;
    }
    // Any background load already in flight predates this change: drop its answer.
    mutationEpochRef.current += 1;
    if (optimistic) {
      setTicket((t) => (t ? { ...t, ...optimistic } : t));
      onTicketPatched?.(ticketId, optimistic);
    }
    void load({ background: true });
    onChanged?.();
  }, [ticketId, load, onChanged, onTicketPatched]);

  const ai = useTicketAiAssist({ ticket, ticketId, afterMutation, setResolveDraftId, runAction, messageText, t });
  const { aiDraftsRef, setAiDrafts, refetchAiDrafts } = ai;
  const { mergedInto, mergedFromNumbers } = useMergedTicketRefs(ticket, ticketId);
  // Join live: the same background reload every mutation uses (the composer
  // stays mounted, keyed by ticket id), skipped when nothing changed.
  const reloadLiveFeed = useCallback(() => load({ background: true, keepIfUnchanged: true }), [load]);
  // The cards beside it (time, parts, checklist, related tickets) do the same for themselves.
  useReadOnReturn(async () => { if (hasTicketRef.current) await reloadLiveFeed(); }, readAtRef);
  const reloadAfterRefusedJoin = useCallback(() => { void load(); }, [load]);
  useTicketOnScreen(ticketId, reloadLiveFeed, ticket);
  useEffect(() => {
    if ((wide || focusTab === 'conversation') && ticket?.comments && ticket.id === ticketId) {
      useTicketSessionStore.getState().noteThreadShown(ticketId, ticket);
    }
  }, [ticketId, ticket, wide, focusTab]);
  const assistLive = useAssistLive({ ticketId, ticket, reloadFeed: reloadLiveFeed, reloadTicket: reloadAfterRefusedJoin });

  // Bulk actions in the queue mutate tickets behind the pane's back; the parent
  // bumps refreshToken after a bulk apply so the detail can't go stale. The ref
  // guard makes the effect fire only on an actual token bump — without it, a
  // ticketId change (new `load` identity) with a non-zero token would refetch a
  // second time on every j/k switch.
  const lastRefreshToken = useRef(refreshToken ?? 0);
  useEffect(() => {
    if (refreshToken !== undefined && refreshToken !== lastRefreshToken.current) {
      lastRefreshToken.current = refreshToken;
      void load();
    }
  }, [refreshToken, load]);

  // Reset the inline resolve form when switching tickets — otherwise ticket B
  // could be resolved with ticket A's note (`e` on A, then `j` to B).
  // Dropping the ticket also brings back the first-load skeleton for the new
  // ticket, unmounting the composer so its mode can't leak across tickets
  // (its unsent text is kept per ticket, see TicketComposer draftKey).
  // The status select shows the picked status while the form is open, so
  // leaving the form unsaved (another ticket, All open, Back) says so instead
  // of silently reverting.
  // Not while the form is being saved: its answer says how that ended.
  const savingStatusRef = useRef(new Set<string>());
  // The same for what is drawn; the ref is what a second press meets before the next render.
  const [savingStatus, setSavingStatus] = useState<ReadonlySet<string>>(savingStatusRef.current);
  const markSaving = useCallback((id: string, saving: boolean) => {
    if (saving) savingStatusRef.current.add(id);
    else savingStatusRef.current.delete(id);
    setSavingStatus(new Set(savingStatusRef.current));
  }, []);
  const resolveOutcome = useResolveOutcome(ticketId);
  const { check: checkResolved, conflict: resolveConflict, setConflict: setResolveConflict } = resolveOutcome;
  /** For a message about a note whose form is gone: it stays, and has the note. */
  const noteToCopy = useCallback((note: string) => (note
    ? { copyValue: note, copyLabel: stableT('common:actions.copy'), copiedLabel: stableT('common:states.copied'), duration: 0 }
    : {}), [stableT]);
  const messageTextRef = useRef(messageText);
  messageTextRef.current = messageText;
  const formOpenWhenLeavingRef = useRef(false);
  formOpenWhenLeavingRef.current = resolveOpen || pendingOpen !== null;
  const resolveConflictRef = useRef<ResolveConflict | null>(null);
  resolveConflictRef.current = resolveOpen ? resolveConflict : null;
  useEffect(() => {
    readAtRef.current = 0;
    setTicket(null);
    setResolveOpen(false);
    resolutionNote.setState('');
    setPendingOpen(null);
    pendingReason.setState('');
    setPendingStatusId(null);
    setResolveDraftId(null);
    setDeleteOpen(false);
    setMergeOpen(false);
    setMoveOrgOpen(false);
    setChecklistCounts(null);
    setChecklistConfirm(null);
    setComposerFocus(null);
    setEditingSubject(false);
    setOwnTab('conversation');
    setRefreshFailed(false);
    const saving = savingStatusRef.current;
    const textOfThis = messageTextRef.current; // later it is that of the next ticket
    return () => {
      if (!formOpenWhenLeavingRef.current || saving.has(ticketId)) return;
      const conflict = resolveConflictRef.current;
      if (!conflict) { showToast({ type: 'warning', message: stableT('ticketWorkbench.toast.statusChangeNotSaved') }); return; }
      showToast({
        type: 'warning',
        message: textOfThis()(conflict.name ? stableT('ticketWorkbench.resolve.alreadyBy', { name: conflict.name }) : stableT('ticketWorkbench.resolve.already')),
        ...noteToCopy(resolutionNote.getState().trim()),
      });
    };
  }, [ticketId, stableT, resolutionNote, pendingReason, noteToCopy]);

  // The move deletes the drafts of the assistant. They are read when its window
  // opens: those on the page can be from a while ago. 0 until that is known.
  const moveOpen = moveOrgOpen && canMove;
  const [draftsToMove, setDraftsToMove] = useState<number | null>(0);
  useEffect(() => {
    setDraftsToMove(0);
    if (!moveOpen) return;
    let current = true;
    void fetchWithAuth(`/tickets/${ticketId}/ai-drafts`)
      .then(async (res) => (res.ok ? ((await res.json()) as { data?: unknown } | null)?.data : null))
      .catch(() => null)
      .then((drafts) => {
        if (!current) return;
        setDraftsToMove(Array.isArray(drafts) ? drafts.length : null);
      });
    return () => { current = false; };
  }, [moveOpen, ticketId]);

  // Opens the resolve form and, when an active `resolution_note` AI draft
  // exists, prefills the note field from it and remembers its id so
  // submitResolve can pass `aiDraftId`. Reads aiDraftsRef rather than
  // depending on `aiDrafts` directly so this callback's identity stays
  // stable across ai-drafts refetches (background reconciles re-fetch
  // drafts on every ticket change) — otherwise the resolveRequestToken
  // effect below would re-fire and reopen the form on every refetch.
  const openResolveForm = useCallback(() => {
    setResolveOpen(true);
    setResolveConflict(null);
    // The resolve form lives in the conversation's composer zone.
    setFocusTab('conversation');
    const draft = aiDraftsRef.current.find((d) => d.kind === 'resolution_note');
    setResolveDraftId(draft ? draft.id : null);
    if (draft) {
      resolutionNote.setState((prev) => (prev.trim() ? prev : draft.content));
    }
  }, [aiDraftsRef, resolutionNote, setFocusTab, setResolveConflict]);

  // Page-level `e` shortcut: open the inline resolve form (UI brief: `e` opens
  // the resolution-note form). The token a fresh workbench mounts with is an
  // old press (a previous ticket's `e`), never a new request.
  const mountResolveToken = useRef(resolveRequestToken);
  useEffect(() => {
    if (resolveRequestToken && resolveRequestToken !== mountResolveToken.current && canWriteRef.current) openResolveForm();
  }, [resolveRequestToken, openResolveForm]);

  // However the form opened (`e`, or Resolved in the status select), the note
  // is the next thing to type: move focus there instead of leaving it on the
  // page body. A repeat `e` while the form is open refocuses it.
  const resolveNoteRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (resolveOpen) resolveNoteRef.current?.focus();
  }, [resolveOpen, resolveRequestToken, loadedId]);

  // From the resolve form to a linked alert: its row is in the Details column,
  // which below 1024px is the other tab. The form stays as it is.
  const railRef = useRef<HTMLElement>(null);
  const [alertToShow, setAlertToShow] = useState<string | null>(null);
  const showAlert = useCallback((alertId: string) => {
    setFocusTab('details');
    setAlertToShow(alertId);
  }, [setFocusTab]);
  useEffect(() => {
    if (!alertToShow || (!wide && focusTab !== 'details')) return;
    setAlertToShow(null);
    const row = railRef.current?.querySelector<HTMLElement>(`[data-testid="ticket-alert-${CSS.escape(alertToShow)}"]`);
    if (!row) return;
    const target = row.querySelector('a') ?? row;
    if (target === row) row.tabIndex = -1; // a person who may not open alerts has no link in it
    target.focus({ preventScroll: true });
    scrollWithinNearest(row, { block: 'center' });
  }, [alertToShow, wide, focusTab]);

  // Page-level `r` / `n`: the composer, in that mode, from either tab. As with
  // `e`, the token a workbench mounts with is an old press. While a resolve or
  // pending form holds the composer's place the key does nothing: closing the
  // form would drop what was typed there, and flipping the hidden composer's
  // mode behind it would surface later as a surprise.
  const mountComposeToken = useRef(composeRequest?.token);
  const formOpenNow = resolveOpen || pendingOpen !== null;
  const formOpenRef = useRef(formOpenNow);
  formOpenRef.current = formOpenNow;
  const composeToken = composeRequest?.token;
  const composeMode = composeRequest?.mode;
  useEffect(() => {
    if (!composeToken || !composeMode || composeToken === mountComposeToken.current) return;
    if (formOpenRef.current || !canWriteRef.current) return;
    setFocusTab('conversation');
    setComposerFocus({ mode: composeMode, token: composeToken });
  }, [composeToken, composeMode, setFocusTab]);

  // Fetch assignees once; degrade gracefully if the endpoint is unavailable.
  // Skipped entirely when the host already supplies the list via the prop.
  useEffect(() => {
    if (assigneesProvided) return;
    let cancelled = false;
    void fetchWithAuth('/users')
      .then(async (r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (cancelled || !body) return;
        const rows = Array.isArray(body) ? body : (body as { data?: unknown }).data;
        if (Array.isArray(rows))
          setFetchedAssignees((rows as UserOption[]).filter((u) => u.id));
      })
      .catch(() => { /* degraded mode keeps the label and Unassign in More */ });
    return () => { cancelled = true; };
  }, [assigneesProvided]);

  // The organizations are read each time the move window opens, and for the
  // currency of a ticket whose organization the switcher's list does not have.
  // Fails gracefully: what is there already stays.
  const ticketOrg = ticket && (switcherOrgs.find((o) => o.id === ticket.orgId) ?? readOrgs?.find((o) => o.id === ticket.orgId));
  const readOrgsFor = moveOpen ? 'move' : ticket && switcherAnswered && !ticketOrg ? 'currency' : null;
  useEffect(() => {
    if (!readOrgsFor) return;
    let current = true;
    setReadingOrgs(true);
    void fetchAllOrganizationsFrom<OrgOption>('/orgs/organizations')
      .then((rows) => { if (current) setReadOrgs(rows.filter((o) => o.id && o.name)); })
      .catch(() => { /* degrade gracefully */ })
      .finally(() => { if (current) setReadingOrgs(false); });
    // Closed meanwhile: the next window starts with an empty status and then says it.
    return () => { current = false; setReadingOrgs(false); };
  }, [readOrgsFor]);
  // While it is read nothing older is offered: a chosen organization could be gone from the new list.
  const orgsToMoveTo = useMemo<OrgOption[]>(
    () => (readingOrgs ? [] : readOrgs ?? switcherOrgs),
    [readOrgs, switcherOrgs, readingOrgs],
  );

  // Fetch ticket config once (module-cached across islands). Failure leaves
  // config null, which keeps the six-core-status fallback select fully working.
  useEffect(() => {
    // /ticket-config is partner-only on the API: an organization-scope token
    // keeps the null/core-status fallback without a guaranteed 403 (#13578).
    if (orgScope) return;
    let cancelled = false;
    void fetchTicketConfig().then((c) => {
      if (!cancelled && c) setConfig(c);
    });
    return () => { cancelled = true; };
  }, [orgScope]);

  // Reload the feed (time-entry lines appear) when timer stops or parts/time change.
  useEffect(() => {
    const unsubTimer = onTimerChanged(() => void load());
    const unsubBilling = onBillingChanged(() => void load());
    return () => { unsubTimer(); unsubBilling(); };
  }, [load]);

  // Returns true on success, false on a swallowed ActionError — callers with
  // form state (resolve/pending) must only close/clear when the POST landed.
  const mutate = useCallback(async (
    path: string,
    body: unknown,
    successMessage: string,
    errorFallback: string,
    optimistic?: Partial<TicketDetail>,
  ): Promise<boolean> => {
    try {
      await runAction({
        request: () => fetchWithAuth(`/tickets/${ticketId}${path}`, { method: 'POST', body: JSON.stringify(body) }),
        errorFallback,
        successMessage,
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
      });
      afterMutation(optimistic);
      return true;
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
      return false; // already toasted by runAction
    }
  }, [ticketId, afterMutation, runAction]);

  // Technician confirms the ticket's device link. Not routed through `mutate`:
  // a 409 TICKET_DEVICE_CHANGED needs its own copy, which `mutate` cannot map.
  const onConfirmDevice = useCallback((deviceId: string) => {
    void runAction({
      request: () => fetchWithAuth(`/tickets/${ticketId}/device/confirm`, { method: 'POST', body: JSON.stringify({ deviceId }) }),
      errorFallback: t('ticketFocus.endpoint.link.confirmFailed'),
      successMessage: t('ticketFocus.endpoint.link.confirmedToast'),
      friendly: (code) => (code === 'TICKET_DEVICE_CHANGED' ? t('ticketFocus.endpoint.link.changed') : undefined),
      onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
    }).then(() => afterMutation()).catch((err) => {
      if (!(err instanceof ActionError)) throw err;
      // The device changed under the technician: show the current link, not the stale one.
      if (err.code === 'TICKET_DEVICE_CHANGED') void load({ background: true });
    });
  }, [ticketId, afterMutation, load, runAction, t]);

  // Generic field PATCH — saves any { subject } / { description } / etc. patch.
  // afterMutation with the optimistic patch paints the change locally and
  // reconciles in the background.
  const patchTicket = useCallback((patch: Record<string, unknown>, errorFallback: string) => {
    const text = messageText();
    return runAction<{ data: Partial<TicketDetail>; requesterContactLinked?: boolean }>({
      request: () => fetchWithAuth(`/tickets/${ticketId}`, { method: 'PATCH', body: JSON.stringify(patch) }),
      errorFallback,
      onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
    }).then((result) => {
      const optimistic = { ...patch };
      delete optimistic.saveRequesterContact;
      afterMutation({ ...optimistic, ...result.data });
      if (result.requesterContactLinked === false) {
        showToast({ type: 'warning', message: text(t('requesterPicker.notLinked')) });
      }
    }).catch((err) => { if (!(err instanceof ActionError)) throw err; });
  }, [ticketId, afterMutation, messageText, runAction, t]);
  const handleFieldSave = useCallback((patch: Record<string, unknown>) => patchTicket(patch, t('ticketWorkbench.toast.updateFailed')), [patchTicket, t]);
  const onPriorityChange = useCallback((priority: TicketPriority) => patchTicket({ priority }, t('ticketWorkbench.toast.priorityUpdateFailed')), [patchTicket, t]);
  const onTypeChange = useCallback((ticketType: TicketType) => patchTicket({ ticketType }, t('ticketWorkbench.toast.typeUpdateFailed')), [patchTicket, t]);
  const onCategoryChange = useCallback((categoryId: string | null) => patchTicket({ categoryId }, t('ticketWorkbench.toast.categoryUpdateFailed')), [patchTicket, t]);

  const onAssign = useCallback((next: string | null) => {
    if (!ticket || next === (ticket.assignedTo ?? null)) return; // no-op guard: never write a bogus feed entry
    const picked = next ? assignees?.find((u) => u.id === next) : null;
    void mutate('/assign', { assigneeId: next }, next ? t('ticketWorkbench.toast.assigned') : t('ticketWorkbench.toast.unassigned'), t('ticketWorkbench.toast.assignFailed'), {
      assignedTo: next,
      assigneeName: picked ? (picked.name || picked.email) : null
    });
  }, [ticket, assignees, mutate, t]);

  // Who may not read the list of users can still take the ticket, with the request of the queue's row menu.
  const mayTake = canEdit && assignees === null && permissions !== undefined && !can('users', 'read')
    && currentUserId !== undefined && ticket?.assignedTo !== currentUserId;
  const takingRef = useRef(new Set<string>());
  const onAssignToMe = useCallback(async () => {
    if (!ticket || takingRef.current.has(ticket.id)) return;
    takingRef.current.add(ticket.id);
    try {
      const assigned = await assignTicketToMe(ticket, t, { nameRefusal: messageText() });
      if (assigned) afterMutation(assigned);
    } finally {
      takingRef.current.delete(ticket.id);
    }
  }, [ticket, t, messageText, afterMutation]);

  // Soft-delete this ticket (tickets:manage). Confirm-gated by the ConfirmDialog
  // below. On success the ticket leaves every queue: the standalone page goes
  // back to the queue; a queue host hears onDeleted and returns to its board.
  const handleDelete = useCallback(async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/tickets/${ticketId}`, { method: 'DELETE' }),
        errorFallback: t('ticketWorkbench.delete.failed'),
        successMessage: t('ticketWorkbench.delete.deleted'),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
      });
      const onScreen = currentTicketIdRef.current === ticketId;
      if (onScreen) {
        setDeleteOpen(false);
        formOpenWhenLeavingRef.current = false; // the ticket is gone, there is no status to save
      }
      // Said also when this view has moved on or is gone: the host may have the ticket open again.
      onDeleted?.(ticketId);
      onChanged?.();
      if (expanded && onScreen) void navigateTo('/tickets');
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      setDeleting(false);
    }
  }, [deleting, ticketId, onChanged, onDeleted, expanded, runAction, t]);

  // The dialog already toasted "Merged into T-…". The queue host moves its
  // focus to the survivor; standalone, go to the survivor's page.
  const handleMerged = useCallback((survivor: { id: string; internalNumber: string | null }) => {
    const onScreen = currentTicketIdRef.current === ticketId;
    if (onScreen) setMergeOpen(false);
    if (onMerged) onMerged(survivor.id, survivor.internalNumber, ticketId);
    else if (onScreen) void navigateTo(`/tickets/${survivor.id}`);
  }, [ticketId, onMerged]);

  // The queue row carries the counts too: closing several tickets asks by them.
  const onChecklistCounts = useCallback((counts: { done: number; total: number; known: boolean }) => {
    setChecklistCounts(counts);
    if (counts.known) onTicketPatched?.(ticketId, { checklist: counts.total > 0 ? { done: counts.done, total: counts.total } : null });
  }, [ticketId, onTicketPatched]);

  // Checklist soft-confirm (#5808 W01 Task 12): a client-side NUDGE only — no
  // server-side refusal, and completion never triggers anything on its own.
  // Gated on the counts TicketChecklistCard reports via onCountsChange, so a
  // ticket the card hasn't loaded yet (`checklistCounts === null`) never blocks.
  const needsChecklistConfirm = useCallback((coreStatus: TicketStatus): boolean => {
    if (coreStatus !== 'resolved' && coreStatus !== 'closed') return false;
    if (!checklistCounts) return false;
    // Fail CLOSED when the card could not load the checklist: 0/0 from a failed
    // fetch is byte-identical to "this ticket has no checklist", so treating
    // unknown as empty would skip the prompt on a network blip — precisely when
    // the technician most needs to be asked.
    if (!checklistCounts.known) return true;
    return checklistCounts.total > 0 && checklistCounts.total - checklistCounts.done > 0;
  }, [checklistCounts]);

  // Fallback path: option values are the six core enums; POST {status}.
  const proceedStatusChange = useCallback(async (status: TicketStatus) => {
    setPendingStatusId(null);
    if (status === 'resolved') { openResolveForm(); return; }
    if (status === 'pending' || status === 'on_hold') { setPendingOpen(status); setFocusTab('conversation'); return; }
    // Core path clears any custom-status decoration the row may have carried.
    await mutate('/status', { status }, t('ticketWorkbench.toast.statusUpdated'), t('ticketWorkbench.toast.statusUpdateFailed'), { status, statusName: null, statusColor: null });
  }, [mutate, openResolveForm, setFocusTab, t]);

  const onStatusChange = useCallback((status: TicketStatus) => {
    if (needsChecklistConfirm(status)) {
      setChecklistConfirm(() => () => void proceedStatusChange(status));
      setFocusTab('conversation');
      return;
    }
    void proceedStatusChange(status);
  }, [needsChecklistConfirm, proceedStatusChange, setFocusTab]);

  // Config path: option values are custom-status row ids; the chosen row's
  // coreStatus drives the same resolve/pending forms, and the POST sends
  // {statusId} so resolved/pending custom statuses behave like their core peers.
  const proceedCustomStatusChange = useCallback(async (statusId: string) => {
    const row = config?.statuses.find((s) => s.id === statusId);
    if (!row) return;
    if (row.coreStatus === 'resolved') { setPendingStatusId(statusId); openResolveForm(); return; }
    if (row.coreStatus === 'pending' || row.coreStatus === 'on_hold') {
      setPendingStatusId(statusId);
      setPendingOpen(row.coreStatus);
      setFocusTab('conversation');
      return;
    }
    setPendingStatusId(null);
    await mutate('/status', { statusId }, t('ticketWorkbench.toast.statusUpdated'), t('ticketWorkbench.toast.statusUpdateFailed'), { status: row.coreStatus, statusName: row.name, statusColor: row.color ?? null });
  }, [config, mutate, openResolveForm, setFocusTab, t]);

  const onCustomStatusChange = useCallback((statusId: string) => {
    const row = config?.statuses.find((s) => s.id === statusId);
    if (row && needsChecklistConfirm(row.coreStatus)) {
      setChecklistConfirm(() => () => void proceedCustomStatusChange(statusId));
      setFocusTab('conversation');
      return;
    }
    void proceedCustomStatusChange(statusId);
  }, [config, needsChecklistConfirm, proceedCustomStatusChange, setFocusTab]);

  // Not routed through the shared `mutate` helper (unlike onStatusChange/
  // onCustomStatusChange/submitPending) because it needs the thrown
  // ActionError's status to tell a draft-related 409 apart from any other
  // resolve failure — `mutate` swallows that down to a bare boolean.
  const submitResolve = useCallback(async () => {
    const note = resolutionNote.getState().trim();
    if (!note || savingStatusRef.current.has(ticketId)) return;
    const target = pendingStatusId ? { statusId: pendingStatusId } : { status: 'resolved' as const };
    const body = { ...target, resolutionNote: note, ...(resolveDraftId ? { aiDraftId: resolveDraftId } : {}) };
    markSaving(ticketId, true);
    const text = messageText();
    const outcome = watchOutcome();
    const onScreen = () => currentTicketIdRef.current === ticketId && formOpenWhenLeavingRef.current;
    // Another person was faster: the server kept their note and said nothing about this one.
    const noteNotSaved = (conflict: ResolveConflict) => {
      // No patch with "resolved": the host would take it for this person's work and go on to the next ticket.
      afterMutation();
      if (onScreen()) { setResolveConflict(conflict); return; }
      showToast({
        type: 'warning',
        message: text(conflict.name ? t('ticketWorkbench.resolve.alreadyBy', { name: conflict.name }) : t('ticketWorkbench.resolve.already')),
        ...noteToCopy(note),
      });
    };
    const resolvedToast = () => ((typeof resolveToast === 'function' ? resolveToast(ticketId) : resolveToast) ? t('ticketWorkbench.toast.ticketResolved') : '');
    try {
      const answer = await runAction<{ data?: Partial<TicketDetail> }>({
        request: outcome.sent(() => fetchWithAuth(`/tickets/${ticketId}/status`, { method: 'POST', body: JSON.stringify(body) })),
        errorFallback: t('ticketWorkbench.toast.resolveFailed'),
        // Asked once the POST has landed: the host knows by then whether its
        // next-ticket offer will say "resolved" instead.
        successMessage: (r) => (keptAnotherNote(r.data, note) ? '' : resolvedToast()),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true }),
        parseSuccess: (data) => requireApiAnswer(data) as { data?: Partial<TicketDetail> },
        suppressErrorToast: outcome.suppressErrorToast,
      });
      if (keptAnotherNote(answer.data, note)) return noteNotSaved({ name: await readResolver(ticketId) });
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
      if (outcome.isNotKnown()) {
        const result = await checkResolved(note);
        if (typeof result === 'object') return noteNotSaved(result);
        if (result !== 'resolved') {
          showToast({
            ...(result === 'not_resolved'
              ? { type: 'error' as const, message: text(t('ticketWorkbench.resolve.notResolved')) }
              : { type: 'warning' as const, message: text(t('ticketWorkbench.resolve.notKnown')) }),
            ...(onScreen() ? {} : noteToCopy(note)),
          });
          return;
        }
        const said = resolvedToast();
        if (said) showToast({ type: 'success', message: text(said) });
      } else {
        // A non-401 failure while an aiDraftId was attached means the
        // resolution-note draft is no longer valid — consumed/discarded
        // elsewhere (409), OR its id is stale after a ticket switch reset it
        // out from under this submit (404, I1 #4191 final review: matches the
        // sibling send/discard recovery condition, not just 409, so a 404
        // doesn't loop forever). Drop the now-dead id (and refetch the draft
        // list, so its card disappears too) so the technician's next submit —
        // the typed note stays put — POSTs without it.
        if (err.status !== 401 && resolveDraftId) {
          setResolveDraftId((id) => (id === resolveDraftId ? null : id));
          void refetchAiDrafts(ticketId);
        }
        return; // keep the form open and the typed note intact on failure
      }
    } finally {
      markSaving(ticketId, false);
    }
    // The patch must carry the resolved status's own name/colour: the host's
    // "now under Closed" banner reads `statusName`, and omitting it left the
    // previous status name ("Open — now under Closed"). A plain core resolve
    // has no custom name (null falls back to the translated core label).
    const stillOpen = currentTicketIdRef.current === ticketId;
    if (stillOpen) formOpenWhenLeavingRef.current = false; // saved: the host may close this view before the next render
    const resolvedRow = pendingStatusId ? config?.statuses.find((s) => s.id === pendingStatusId) : undefined;
    afterMutation({
      status: 'resolved',
      resolutionNote: note,
      statusName: resolvedRow?.name ?? null,
      statusColor: resolvedRow?.color ?? null,
    });
    if (resolveDraftId) setAiDrafts((prev) => prev.filter((d) => d.id !== resolveDraftId));
    if (!stillOpen) return; // the form on screen is the next ticket's
    setResolveOpen(false);
    resolutionNote.setState('');
    setPendingStatusId(null);
    setResolveDraftId(null);
  }, [afterMutation, checkResolved, config, markSaving, messageText, pendingStatusId, refetchAiDrafts, resolutionNote, noteToCopy, resolveDraftId, resolveToast, runAction, setAiDrafts, setResolveConflict, t, ticketId]);

  // The note of a ticket that somebody else had resolved: on it as an internal one.
  const addNoteInstead = useCallback(async () => {
    const note = resolutionNote.getState().trim();
    if (!note || savingStatusRef.current.has(ticketId)) return;
    markSaving(ticketId, true);
    try {
      await useTicketSessionStore.getState().send(ticketId, note, false, messageText(), {
        withoutFiles: true,
        onFailure: () => (currentTicketIdRef.current === ticketId && formOpenWhenLeavingRef.current ? {} : noteToCopy(note)),
      });
    } catch { return; /* said by the store; the note stays in the form */ } finally { markSaving(ticketId, false); }
    afterMutation();
    if (currentTicketIdRef.current !== ticketId) return;
    setResolveOpen(false);
    setResolveConflict(null);
    resolutionNote.setState('');
    setPendingStatusId(null);
    setResolveDraftId(null);
  }, [afterMutation, markSaving, messageText, noteToCopy, resolutionNote, setResolveConflict, ticketId]);

  const submitPending = useCallback(async () => {
    if (!pendingOpen || savingStatusRef.current.has(ticketId)) return;
    const reason = pendingReason.getState().trim();
    const target = pendingStatusId ? { statusId: pendingStatusId } : { status: pendingOpen };
    markSaving(ticketId, true);
    const ok = await mutate('/status', { ...target, ...(reason ? { pendingReason: reason } : {}) }, t('ticketWorkbench.toast.statusUpdated'), t('ticketWorkbench.toast.statusUpdateFailed'), { status: pendingOpen, pendingReason: reason || null })
      .finally(() => markSaving(ticketId, false));
    if (!ok) return; // keep the form open and the typed reason intact on failure
    if (currentTicketIdRef.current !== ticketId) return; // the form on screen is the next ticket's
    setPendingOpen(null);
    pendingReason.setState('');
    setPendingStatusId(null);
  }, [markSaving, mutate, pendingOpen, pendingReason, pendingStatusId, t, ticketId]);

  /**
   * W08 #3902 — one file per call. The body is FormData, so fetchWithAuth
   * deliberately leaves Content-Type unset and the browser supplies the
   * multipart boundary. A permanent refusal (415 type, 413 size, empty file)
   * is not toasted here: the composer drops the chip and names the file. A
   * transient failure (network, 429, 5xx) is toasted by runAction and the
   * composer keeps it as a retryable chip.
   */
  const uploadAttachment = useCallback((file: File) =>
    useTicketSessionStore.getState().upload(ticketId, file, messageText()), [ticketId, messageText]);

  const sendComment = useCallback(async (content: string, isPublic: boolean) => {
    await useTicketSessionStore.getState().send(ticketId, content, isPublic, messageText());
    // The new comment can only come from the server; reconcile in the background
    // so the composer releases the instant the POST lands (the feed fills in next).
    afterMutation();
  }, [ticketId, afterMutation, messageText]);

  const handleEditComment = useCallback((commentId: string, content: string) => {
    void runAction({
      request: () => fetchWithAuth(`/tickets/${ticketId}/comments/${commentId}`, { method: 'PATCH', body: JSON.stringify({ content }) }),
      errorFallback: t('ticketWorkbench.toast.commentEditFailed'),
      onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
    }).then(() => void load({ background: true })).catch((err) => { if (!(err instanceof ActionError)) throw err; });
  }, [ticketId, load, runAction, t]);

  const handleDeleteComment = useCallback((commentId: string) => {
    void runAction({
      request: () => fetchWithAuth(`/tickets/${ticketId}/comments/${commentId}`, { method: 'DELETE' }),
      errorFallback: t('ticketWorkbench.toast.commentDeleteFailed'),
      onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
    }).then(() => void load({ background: true })).catch((err) => { if (!(err instanceof ActionError)) throw err; });
  }, [ticketId, load, runAction, t]);

  // Skeleton only on the first load of a ticket. Refreshes (send, status
  // change, refreshToken bump) keep the tree mounted so composer state —
  // the public/internal mode in particular — survives; aria-busy marks them.
  if (!ticket) {
    return (
      <StateRegion label={t('ticketRecord.object')} className="h-full overflow-y-auto">
        <div className="p-6">
          <RecordState
            id={ticketId}
            object={t('ticketRecord.object')}
            home={{ href: '/tickets', label: t('ticketRecord.backToQueue') }}
            copy={{ errorTitle: t('ticketRecord.errorTitle') }}
            // The server answers the same for a ticket that is gone and for one it may not name.
            notFoundDetail={async () => stableT('ticketRecord.notFoundDetail')}
            status={failure ?? 'loading'}
            onRetry={() => void load()}
            testId="ticket-workbench"
          />
        </div>
      </StateRegion>
    );
  }

  // Which option is selected in the config-path select: the active row whose
  // name matches the ticket's custom status within its core state, else the
  // system row for that core state (so legacy/null statusName tickets land on
  // the built-in option rather than showing an empty select).
  const selectedStatusId = config
    ? (config.statuses.find((s) => s.coreStatus === ticket.status && s.isActive && ticket.statusName && s.name === ticket.statusName)
        ?? config.statuses.find((s) => s.coreStatus === ticket.status && s.isSystem))?.id ?? null
    : null;
  // While the resolve/pending inline confirmation form is open, keep the
  // select showing the status the user just picked instead of snapping back
  // to ticket.status — otherwise the control reads as though the click did
  // nothing. Reverts to the real status only when the form is cancelled.
  const pendingDisplayStatus: TicketStatus | null = pendingOpen ?? (resolveOpen ? 'resolved' : null);
  // Config path: the row the open form will post. The `e` shortcut opens the
  // resolve form without a pendingStatusId (it posts {status:'resolved'}), so
  // show that core state's system row rather than the ticket's old status.
  const pendingDisplayStatusId = pendingDisplayStatus
    ? pendingStatusId ?? config?.statuses.find((s) => s.coreStatus === pendingDisplayStatus && s.isSystem)?.id ?? null
    : null;
  const statusValue = config ? (pendingDisplayStatusId ?? selectedStatusId ?? '') : (pendingDisplayStatus ?? ticket.status);
  const headerStatusColor = ticket.statusColor ?? config?.statuses.find((s) => s.id === selectedStatusId)?.color ?? null;
  const mergedDate = ticket.mergedAt ? formatDateTime(ticket.mergedAt) : t('common:states.unknown');
  const closed = ticket.status === 'resolved' || ticket.status === 'closed';
  const showTabs = !wide;
  const askAi = <WispTalkButton kind="ticket" id={ticket.id} orgId={ticket.orgId} label={ticket.subject} size="sm" />;

  const banners = [
    ...(merged && ticket.mergedIntoTicketId
      ? [
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-primary/30 bg-primary/10 px-3 py-2 text-sm" role="status" data-testid="ticket-merged-banner">
          <span>
            {mergedInto?.state === 'missing'
              ? t('ticketWorkbench.mergedBanner.deleted', { date: mergedDate })
              : mergedInto?.state === 'found' && mergedInto.number
                ? t('ticketWorkbench.mergedBanner.mergedInto', { number: mergedInto.number, date: mergedDate })
                : t('ticketWorkbench.mergedBanner.pending', { date: mergedDate })}
          </span>
          {mergedInto?.state !== 'missing' && (
            <a href={`/tickets/${ticket.mergedIntoTicketId}`} className="font-medium text-primary-ink hover:underline" data-testid="ticket-merged-banner-link">
              {t('ticketWorkbench.mergedBanner.open', { number: mergedInto?.number ?? ticket.mergedIntoTicketId.slice(0, 8) })}
            </a>
          )}
          {/* A tombstone has no composer, so Ask AI stays reachable here. */}
          <span className="ml-auto">{askAi}</span>
        </div>,
      ]
      : []),
    ...(ticket.pendingReason || (closed && ticket.resolutionNote)
      ? [
        <div className="space-y-0.5 rounded-md bg-muted/40 px-3 py-1.5 text-xs [overflow-wrap:anywhere]">
          {ticket.pendingReason && (
            <p data-testid="ticket-workbench-waiting-on"><span className="text-muted-foreground">{t('ticketWorkbench.waitingOn')}:</span> {ticket.pendingReason}</p>
          )}
          {closed && ticket.resolutionNote && (
            <p data-testid="ticket-workbench-resolution"><span className="text-muted-foreground">{t('ticketWorkbench.resolution')}:</span> {ticket.resolutionNote}</p>
          )}
        </div>,
      ]
      : []),
  ];

  return (
    <TicketActionProvider value={ticketAction}>
    <StateRegion label={ticket.subject} className="h-full min-h-0">
    {/* What does not fit scrolls here: the header goes away with the thread, while
        the tab bar (sticky top) and the composer (sticky bottom) stay. On a phone
        and in a low window that is the whole view (PAGE_SCROLLS); elsewhere only
        what the conversation's minimum height leaves no room for. */}
    <div ref={workbenchRef} className="flex h-full min-h-0 flex-col overflow-y-auto" data-testid="ticket-workbench" aria-busy={loading || undefined}>
      <div className="shrink-0 space-y-2 border-b px-4 py-3 max-sm:py-2">
        <RecordHeader
          kind="ticket"
          id={ticket.id}
          record={ticket}
          can={can}
          framed={false}
          testId="ticket-workbench"
          spec={ticketHeader(ticket, {
            t,
            assignees,
            merged,
            canEdit,
            canManage,
            canMove,
            // The queue of all organizations opens tickets of each: only another one chosen is worth a word.
            otherOrgSelected: selectedOrg.scope === 'org' && selectedOrg.orgId !== ticket.orgId,
            editingSubject,
            setEditingSubject,
            onSubjectSave: (subject) => handleFieldSave({ subject }),
            onAssign,
            onOpenMove: () => setMoveOrgOpen(true),
            onOpenMerge: () => setMergeOpen(true),
            onOpenDelete: () => setDeleteOpen(true),
            banners,
            aside: (
              <TicketTriageControls
                ticket={ticket}
                config={config}
                assignees={assignees}
                merged={merged}
                canWrite={canWrite}
                statusValue={statusValue}
                statusColor={headerStatusColor}
                onStatusChange={onStatusChange}
                onCustomStatusChange={onCustomStatusChange}
                onPriorityChange={onPriorityChange}
                onAssign={onAssign}
                onAssignToMe={mayTake ? () => void onAssignToMe() : undefined}
              />
            ),
          })}
        />
        {/* Its own full-width row, so the line is never squeezed beside the controls. */}
        {showTabs && ticket.deviceId && (
          <TicketEndpointLine
            deviceId={ticket.deviceId}
            deviceHostname={ticket.deviceHostname}
            endpoint={endpoint}
            canRemote={canRemote}
            onOpenDetails={() => setFocusTab('details')}
          />
        )}
      </div>
      {/* Mounted before it has words, so that they are announced. */}
      <div role="status" className={refreshFailed ? 'shrink-0 px-4 py-2' : 'sr-only'}>
        {refreshFailed && <TicketRefreshNotice onRetry={() => void load()} />}
      </div>
      {/* The strip that RecordTabs draws. Its panels are not used: they unmount
          with their tab, and the reply being written has to stay. */}
      {showTabs && (
        <div ref={tabBarRef} className="sticky top-0 z-20 shrink-0 border-b bg-background px-4 [&>div]:border-b-0" data-testid="ticket-workbench-tabs">
          <OverflowTabs
            alwaysScroll
            ariaLabel={t('ticketFocus.sections')}
            tabs={[
              { id: 'conversation', label: t('ticketFocus.tabs.conversation'), icon: null },
              { id: 'details', label: t('ticketFocus.tabs.details'), icon: null },
            ]}
            activeTab={focusTab}
            onTabChange={(id) => setFocusTab(id as TicketTab)}
            testIdPrefix={TAB_ID_PREFIX}
          />
        </div>
      )}

      {/* Never shorter than the conversation's minimum and the composer: the details
          count for no height of their own (contain-size) until the page scrolls. */}
      <div className="flex shrink-0 grow basis-auto">
        <div
          id={overflowPanelId('conversation', TAB_ID_PREFIX)}
          role={showTabs ? 'tabpanel' : undefined}
          aria-labelledby={showTabs ? overflowTabId('conversation', TAB_ID_PREFIX) : undefined}
          hidden={showTabs && focusTab !== 'conversation'}
          className="group/conversation flex min-h-0 min-w-0 flex-1 flex-col"
          data-testid="ticket-workbench-conversation"
        >
          {/* With a form open below it (the zone is not pinned) it gives way, or showing the
              form's buttons would scroll the title and the status out of view. */}
          <div className={cn('min-h-60 grow basis-0 overflow-y-auto group-has-[[data-pinned=false]]/conversation:min-h-40', PAGE_SCROLLS)} data-testid="ticket-workbench-thread">
            <TicketConversation
              focusCommentId={wide || focusTab === 'conversation' ? anchor : null}
              ticket={ticket}
              merged={merged}
              canWrite={canWrite}
              currentUserId={currentUserId}
              onSaveDescription={(description) => handleFieldSave({ description })}
              onEditComment={handleEditComment}
              onDeleteComment={handleDeleteComment}
              canManageAnyComment={canManage}
              mergedFromNumbers={mergedFromNumbers}
            />
            {canEdit && <TicketAiCards key={ticket.id} config={config} categories={categories} ai={ai} />}
          </div>
          <TicketComposerZone
            zoneRef={composerZoneRef}
            onPinnedChange={measurePinned}
            ticket={ticket}
            merged={merged}
            canWrite={canWrite}
            resolve={{
              open: resolveOpen,
              note: resolutionNote,
              noteRef: resolveNoteRef,
              saving: savingStatus.has(ticketId),
              checking: resolveOutcome.checking,
              onCheckAgain: resolveOutcome.retry,
              conflict: resolveConflict,
              onAddAsInternalNote: () => void addNoteInstead(),
              onCancel: () => { setResolveOpen(false); setResolveConflict(null); setPendingStatusId(null); },
              onSubmit: () => void submitResolve(),
              onShowAlert: showAlert,
            }}
            pending={{
              open: pendingOpen,
              reason: pendingReason,
              saving: savingStatus.has(ticketId),
              onCancel: () => { setPendingOpen(null); pendingReason.setState(''); setPendingStatusId(null); },
              onSubmit: () => void submitPending(),
            }}
            checklistConfirm={checklistConfirm}
            checklistCounts={checklistCounts}
            onChecklistConfirmCancel={() => setChecklistConfirm(null)}
            onChecklistConfirmAccept={() => { const run = checklistConfirm; setChecklistConfirm(null); run?.(); }}
            onSend={sendComment}
            onUploadAttachment={uploadAttachment}
            templates={cannedTemplates}
            // The API refuses them to a partner person limited to some organizations: nothing to try again.
            onRetryTemplates={cannedFailed && !orgScope && canManagePartnerWide ? () => void retryCanned() : undefined}
            templateVars={templateVars}
            toolbarExtra={askAi}
            composerFocus={composerFocus}
            live={canEdit ? assistLive : null}
          />
        </div>
        <aside
          ref={railRef}
          id={overflowPanelId('details', TAB_ID_PREFIX)}
          role={showTabs ? 'tabpanel' : undefined}
          aria-labelledby={showTabs ? overflowTabId('details', TAB_ID_PREFIX) : undefined}
          aria-label={showTabs ? undefined : t('ticketFocus.tabs.details')}
          hidden={showTabs && focusTab !== 'details'}
          className={cn('min-h-60 overflow-y-auto contain-size max-sm:contain-none [@media(max-height:719px)]:contain-none', PAGE_SCROLLS, showTabs ? 'w-full' : 'w-[360px] shrink-0 border-l')}
          data-testid="ticket-workbench-rail"
        >
          <div className={showTabs ? undefined : DETAILS_STAY}>
          <TicketSituationColumn
            ticket={ticket}
            merged={merged}
            canEdit={canEdit}
            canWrite={canWrite}
            canWriteOrg={canWriteOrg}
            mergedInto={mergedInto}
            categories={categories}
            currencyCode={ticketOrg?.currencyCode}
            callerRevision={callerRevision}
            // Deep-linkable on the standalone page only: in the queue host the
            // page owns the hash (focused ticket, sort, type).
            verificationHash={expanded ? 'caller-verification' : undefined}
            onCallerChanged={() => { setCallerRevision((r) => r + 1); void load({ background: true }); }}
            onFieldSave={handleFieldSave}
            onTypeChange={onTypeChange}
            onCategoryChange={onCategoryChange}
            onChecklistCounts={onChecklistCounts}
            canSavePartnerWideChecklist={canManagePartnerWide}
            endpoint={endpoint}
            onConfirmDevice={onConfirmDevice}
            onContactConfirmed={() => void load({ background: true })}
            onAlertLinksChange={(alertLinks) => {
              // The answer can come when the next ticket is on screen: these are not its alerts.
              if (currentTicketIdRef.current === ticket.id) afterMutation(alertLinks && { alertLinks });
            }}
          />
          <TicketWorkPanel ticketId={ticket.id} canEdit={canEdit} canDiagnose={canEdit && canReadDevice} />
          </div>
        </aside>
      </div>

      <TicketMoveOrgDialog
        open={moveOpen}
        onClose={() => setMoveOrgOpen(false)}
        ticket={ticket}
        orgs={orgsToMoveTo}
        reading={readingOrgs}
        draftCount={draftsToMove}
        onMoved={() => afterMutation()}
      />
      {canEdit && mergeOpen && (
        <MergeTicketDialog
          key={ticket.id}
          open
          source={ticket}
          onClose={() => setMergeOpen(false)}
          onMerged={handleMerged}
        />
      )}
      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        onConfirm={() => void handleDelete()}
        isLoading={deleting}
        title={t('ticketWorkbench.deleteDialog.title')}
        message={t('ticketWorkbench.deleteDialog.message')}
        confirmLabel={t('ticketWorkbench.deleteDialog.confirm')}
        confirmTestId="ticket-delete-confirm"
      />
    </div>
    </StateRegion>
    </TicketActionProvider>
  );
}
