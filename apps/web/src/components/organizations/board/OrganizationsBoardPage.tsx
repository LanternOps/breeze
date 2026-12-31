// apps/web/src/components/organizations/board/OrganizationsBoardPage.tsx
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { Organization } from '@/components/settings/organizationTypes';
import OrganizationForm from '@/components/settings/OrganizationForm';
import MergeOrgModal, { type UnknownMerge } from '@/components/settings/MergeOrgModal';
import { MergeNotice, type NoticedMerge } from './MergeNotice';
import ArchiveOrgModal from '@/components/settings/ArchiveOrgModal';
import BulkOrgImport from '@/components/organizations/BulkOrgImport';
import { Dialog } from '@/components/shared/Dialog';
import { EmptyState } from '@/components/shared/EmptyState';
import { ObjectList, type ListSource, type ListToolbarApi } from '@/components/shared/list';
import { PageHeader } from '@/components/shared/PageHeader';
import { showToast } from '@/components/shared/Toast';
import { AccessDenied, ErrorState, LoadingState } from '@/components/shared/states';
import { fetchWithAuth, handleSessionExpired, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { runAction, ActionError, handleActionError } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch, keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { usePageHistory } from '@/lib/usePageHistory';
import { fetchAllOrganizations } from '@/lib/fetchAllOrganizations';
import { formatNumber } from '@/lib/i18n/format';
import { statusLabelKeys } from '@/lib/orgStatus';
import { deriveIntegrationBadges, deriveReadinessChips, type BoardRow } from '@/lib/orgReadiness';
import { useEventStreamScope } from '@/hooks/useEventStream';
import { useAccountReadiness } from './useAccountReadiness';
import { useManualOrder } from './useManualOrder';
import { useArchivedOrganizations } from './useArchivedOrganizations';
import { useStatusFilteredOrganizations } from './useStatusFilteredOrganizations';
import { RollupBand, type RollupCell } from './RollupBand';
import { OrganizationFilterBar, isYes } from './OrganizationFilterBar';
import { boardFilterSupports, boardVerdict, CHECKED_FIELDS, checkedAnswer, extraStatuses, hasFigures, wantsArchived, type CheckedField } from './boardFilterQuery';
import { DEFAULT_COLUMNS, REORDER_HINT_ID, useBoardColumns } from './boardColumns';
import { useBoardActions, CHANGE_STATUS_TARGETS } from './useBoardActions';
import { useBoardAddress } from './useBoardAddress';
import { useStableT } from '@/lib/i18n/useStableT';
import { erasureRefusalText } from '../erasureRefusalText';

type BoardOrganization = Organization & { partnerId?: string };

type ModalMode = 'closed' | 'add' | 'changeStatus' | 'archive' | 'merge';

export const ROW_HIGHLIGHT_MS = 2000;
/**
 * The restore route (`apps/api/src/routes/orgArchive.ts`) answers a purging
 * target with a bare `{ error: '<this text>' }, 410` and no machine `code`,
 * so this literal is the only handle `runAction`'s `friendly` lookup has. A
 * copy edit to that route must update this constant too, or the match falls
 * back to the raw (still correct, just unlocalized) backend text.
 */
export const RESTORE_PURGING_ERROR_TEXT = 'Organization is already purging and can no longer be restored';
const ADD_ORG_TITLE_ID = 'org-board-add-dialog-title';
const CHANGE_STATUS_TITLE_ID = 'org-board-change-status-dialog-title';
const noop = () => {};
const NO_ROWS: BoardRow[] = [];
const rowId = (row: BoardRow) => row.org.id;
const rowName = (row: BoardRow) => row.org.name;
const PARTNER_ORDER = { key: 'order', dir: 'asc' } as const;
/** What a click on a row leaves alone: everything that does something of its own. */
const CONTROL = 'a,button,input,select,label,[role="menu"]';
/** The marks `NameCell` puts on its row. */
const ROW_STYLES = [
  '[&_[data-focus-row]]:cursor-pointer',
  '[&_[data-focus-row][data-archived]]:opacity-70',
  '[&_[data-focus-row][data-dragging]]:opacity-50',
  '[&_[data-focus-row][data-drop-target]]:border-t-2 [&_[data-focus-row][data-drop-target]]:border-t-primary',
  '[&_[data-focus-row][data-highlighted]]:bg-primary/5 [&_[data-focus-row][data-highlighted]]:ring-1 [&_[data-focus-row][data-highlighted]]:ring-inset [&_[data-focus-row][data-highlighted]]:ring-primary/40',
].join(' ');

type OrganizationFormValues = {
  name: string;
  slug: string;
  type: 'customer' | 'internal';
  status: 'active' | 'trial' | 'suspended' | 'churned' | 'offboarding';
  contractStart?: string;
  contractEnd?: string;
};

const PRIMARY_BUTTON =
  'inline-flex h-9 items-center justify-center whitespace-nowrap rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition hover:opacity-90';
const SECONDARY_BUTTON =
  'inline-flex h-9 items-center justify-center whitespace-nowrap rounded-md border bg-background px-3 text-sm font-medium transition hover:bg-muted';

export default function OrganizationsBoardPage() {
  usePageHistory();
  // The list is of every organization, whichever is chosen: its page, filter and search still hold.
  useEffect(() => keepHashAcrossOrgSwitch(() => window.location.hash), []);
  const { t } = useTranslation('organizations');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { t: tSettings } = useTranslation('settings');
  // Merge is partner-scope only (the API's merge routes require partner/system
  // scope). `useJwtClaims()` so this stays reactive to the token landing after
  // cold load (#4013's lesson).
  const jwt = useJwtClaims();
  const { can } = usePermissions();
  // Add, archive, restore and merge all ask for organizations:write.
  const mayWriteOrgs = can('organizations', 'write');
  const canMergeOrgs = mayWriteOrgs && jwt.status === 'resolved' && jwt.claims.scope === 'partner';
  // The import creates organizations and their sites, for the whole partner.
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) === true;
  const canImportOrgs = mayWriteOrgs && can('sites', 'write') && canManagePartnerWide;
  // The order is the partner's: it asks for the same reach, and for partner scope.
  const mayReorder = canMergeOrgs && canManagePartnerWide;
  const workspaceOrgId = useOrgStore((s) => s.currentOrgId);
  const storeMode = useOrgStore((s) => s.serviceManagementMode);

  const [organizations, setOrganizations] = useState<BoardOrganization[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [denied, setDenied] = useState(false);
  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  /** The target status picked in the change-status dialog; reset when it opens. */
  const [statusTarget, setStatusTarget] = useState<string>('');
  const [targetOrg, setTargetOrg] = useState<Organization | null>(null);
  const [submitting, setSubmitting] = useState(false);
  /** A merge that goes on after its dialog closed without knowing the result. */
  const [mergeNotice, setMergeNotice] = useState<NoticedMerge | null>(null);
  const [showBulkImport, setShowBulkImport] = useState(false);
  const { query, ready, named, setNamed, showPageOf } = useBoardAddress();
  const [highlightedOrgId, setHighlightedOrgId] = useState<string | null>(null);
  const [focusHandleOf, setFocusHandleOf] = useState<string | null>(null);
  /** A move over the end of a page that was not saved, and the address it had led to. */
  const [refusedMove, setRefusedMove] = useState<{ orgId: string; hash: string } | null>(null);
  const [restoringOrgId, setRestoringOrgId] = useState<string | null>(null);

  const isSystem = jwt.status === 'resolved' && jwt.claims.scope === 'system';
  const [selectedPartnerId, setSelectedPartnerId] = useState<string>();
  const partnerIds = useMemo(() => [...new Set(organizations.flatMap((org) => org.partnerId ? [org.partnerId] : []))], [organizations]);
  const partnerId = isSystem ? (selectedPartnerId && partnerIds.includes(selectedPartnerId) ? selectedPartnerId : partnerIds[0]) : undefined;
  const boardOrganizations = useMemo(() => isSystem ? organizations.filter((org) => org.partnerId === partnerId) : organizations, [organizations, isSystem, partnerId]);
  useEffect(() => {
    useEventStreamScope.getState().setPartnerId(partnerId);
    return () => useEventStreamScope.getState().setPartnerId(undefined);
  }, [partnerId]);
  const orgIds = useMemo(() => jwt.status === 'unresolved' || (isSystem && !partnerId) ? [] : boardOrganizations.map((o) => o.id), [boardOrganizations, jwt.status, isSystem, partnerId]);
  const readiness = useAccountReadiness(orgIds, partnerId);
  const capabilities = readiness.capabilities;
  const mode = readiness.mode ?? storeMode;
  const supports = useMemo(() => boardFilterSupports(t, capabilities), [t, capabilities]);
  const held = query.unreadableFilter !== undefined || (query.filter !== null && !supports(query.filter).ok);
  const archivedAsked = !held && wantsArchived(query.filter);
  const archived = useArchivedOrganizations({ enabled: archivedAsked, search: query.search });
  /** Statuses the filter asks for beyond the default visible set; the board fetches them when asked. */
  const statusAsks = extraStatuses(query.filter);
  const statusAsked = !held && statusAsks.length > 0;
  const statusFiltered = useStatusFilteredOrganizations({ enabled: statusAsked, statuses: statusAsks, search: query.search });

  /**
   * `silent` keeps the rows on screen: a reorder reconciliation must not blank the list under its own error toast.
   * Resolves to the list, or to null when it could not be read.
   */
  const fetchOrganizations = useCallback(
    async (options?: { silent?: boolean }): Promise<BoardOrganization[] | null> => {
      const silent = options?.silent === true;
      try {
        if (!silent) setLoading(true);
        setError(undefined);
        const list = await fetchAllOrganizations<BoardOrganization>(async (page, limit) => {
          const response = await fetchWithAuth(`/orgs/organizations?page=${page}&limit=${limit}`);
          setDenied(response.status === 403);
          if (response.status === 403) return null;
          if (!response.ok) {
            if (response.status === 401) {
              // Idempotent: either no-ops into the redirect fetchWithAuth already
              // started, or performs the logout for a 401 that survived a refresh.
              handleSessionExpired();
              return null;
            }
            throw new Error(stableT('orgBoard.errors.fetchOrganizations'));
          }
          return response.json();
        }, { order: 'server' });
        if (list !== null) setOrganizations(list);
        return list;
      } catch (err) {
        setError(err instanceof Error ? err.message : stableT('orgBoard.errors.generic'));
        return null;
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [stableT],
  );
  const refetchSilently = useCallback(() => fetchOrganizations({ silent: true }), [fetchOrganizations]);
  const manualOrder = useManualOrder({ organizations, setOrganizations, refetch: refetchSilently });

  // Refresh both this list and the global org store (side nav / switcher).
  // allSettled so a store hiccup does not undo a create that already committed.
  const refreshOrgs = useCallback(async () => {
    const results = await Promise.allSettled([fetchOrganizations(), useOrgStore.getState().fetchOrganizations()]);
    const rejected = results.find((r) => r.status === 'rejected');
    if (rejected && rejected.status === 'rejected') console.warn('[OrganizationsBoardPage] org refresh partially failed', rejected.reason);
  }, [fetchOrganizations]);

  useEffect(() => {
    void fetchOrganizations();
  }, [fetchOrganizations]);

  // ---- Derived rows ----
  const rows: BoardRow[] = useMemo(() => {
    const now = new Date();
    return boardOrganizations.map((org) => {
      const r = readiness.byOrg.get(org.id);
      const state = readiness.rowState.get(org.id) ?? 'pending';
      return {
        org,
        readiness: r,
        state,
        chips: deriveReadinessChips(org, r, capabilities, mode, now),
        badges: state === 'ready' ? deriveIntegrationBadges(r, readiness.connectors, capabilities) : null,
      };
    });
  }, [boardOrganizations, readiness.byOrg, readiness.rowState, readiness.connectors, capabilities, mode]);

  const archivedRows: BoardRow[] = useMemo(
    () =>
      (archived.archivedOrgs as BoardOrganization[])
        .filter((org) => !isSystem || org.partnerId === undefined || org.partnerId === partnerId)
        .map((org) => ({ org, readiness: undefined, state: 'ready' as const, chips: null, badges: null })),
    [archived.archivedOrgs, isSystem, partnerId],
  );

  const statusRows: BoardRow[] = useMemo(
    () =>
      (statusFiltered.orgs as BoardOrganization[])
        .filter((org) => !isSystem || org.partnerId === undefined || org.partnerId === partnerId)
        .map((org) => ({ org, readiness: undefined, state: 'ready' as const, chips: null, badges: null })),
    [statusFiltered.orgs, isSystem, partnerId],
  );

  /** What the list holds; its filter and search leave the others out. */
  const listedRows = useMemo(() => {
    let held = rows;
    if (archivedAsked) {
      // Archived somewhere else since the live ones were read: the archive is right.
      const gone = new Set(archivedRows.map(rowId));
      // A system session finds them, without the mark, among the live ones too.
      held = [...rows.filter(({ org }) => !gone.has(org.id) && org.status !== 'archived'), ...archivedRows];
    }
    if (statusAsked) {
      // The status-filtered read is the right for its rows; the live ones never carry those statuses.
      const gone = new Set(statusRows.map(rowId));
      held = [...held.filter(({ org }) => !gone.has(org.id)), ...statusRows];
    }
    return held;
  }, [rows, archivedRows, archivedAsked, statusRows, statusAsked]);
  // The list leaves equal rows as they come: by any column but the order they come by name.
  const byColumn = query.sort !== null && query.sort.key !== PARTNER_ORDER.key;
  const sortedRows = useMemo(
    () => (byColumn ? [...listedRows].sort((a, b) => a.org.name.localeCompare(b.org.name)) : listedRows),
    [listedRows, byColumn],
  );

  /** By the partner's own order, all of it: only then does moving a row mean something, for a person who may. */
  const manualOrderActive =
    mayReorder && !held && query.filter === null && query.search === '' && query.sort?.key === PARTNER_ORDER.key && query.sort.dir === PARTNER_ORDER.dir;
  const uncheckedCount = useMemo(() => rows.filter((row) => row.state === 'failed').length, [rows]);
  // Not a single answer is no number at all, and never a zero.
  const readinessKnown = (readiness.status === 'ready' || readiness.status === 'partial') && uncheckedCount < rows.length;
  /** The figures of the check leave some organizations out. */
  const figuresPartial = readinessKnown && uncheckedCount > 0;
  /** Whether any row is shown, and the rows that may belong there, by whether their check failed or still runs. */
  const shown = useMemo(() => {
    const result = { any: false, failed: 0, pending: 0 };
    if (held) return result;
    for (const row of listedRows) {
      const verdict = boardVerdict(row, query);
      if (verdict) result.any = true;
      else if (verdict === null) result[row.state === 'failed' ? 'failed' : 'pending'] += 1;
    }
    return result;
  }, [listedRows, query, held]);

  // ---- Counts for the band and the filter chips (live, unfiltered list) ----
  const counts = useMemo(() => {
    const count = (field: CheckedField) => (readinessKnown ? rows.filter((r) => checkedAnswer(field, r)).length : null);
    return {
      trial: rows.filter((r) => r.org.status === 'trial').length,
      suspended: rows.filter((r) => r.org.status === 'suspended').length,
      setupIncomplete: count('setupIncomplete'),
      accountMissing: count('accountMissing'),
      unlinked: count('unlinked'),
      openTickets: count('openTickets'),
      slaBreached: rows.reduce((sum, r) => sum + (r.readiness?.tickets?.slaBreached ?? 0), 0),
      openTicketTotal: rows.reduce((sum, r) => sum + (r.readiness?.tickets?.open ?? 0), 0),
      active: boardOrganizations.filter((o) => o.status === 'active').length,
      deviceTotal: boardOrganizations.reduce((sum, o) => sum + (o.deviceCount ?? 0), 0),
    };
  }, [rows, boardOrganizations, readinessKnown]);

  /** A figure of the check: "12+" while some organizations are left out of it. */
  const checkedFigure = useCallback(
    (value: number) => (figuresPartial ? `${formatNumber(value)}+` : formatNumber(value)),
    [figuresPartial, t],
  );

  // The figures count whole organizations, so one opens exactly those: whatever else was chosen goes.
  const listRef = useRef<ListToolbarApi | null>(null);
  const bandCells = useMemo((): RollupCell[] => {
    const show = (field: CheckedField | null) => () => {
      listRef.current?.clearFilters();
      if (field) listRef.current?.setFilter({ operator: 'AND', conditions: [isYes(field)] });
    };
    const only = (field: CheckedField | null) =>
      !held && query.search === '' && JSON.stringify(query.filter) === JSON.stringify(field ? { operator: 'AND', conditions: [isYes(field)] } : null);
    return [
      { key: 'all', count: rows.length, sub: t('orgBoard.band.allSub', { trial: counts.trial, suspended: counts.suspended }), pressed: only(null), onPress: show(null) },
      ...CHECKED_FIELDS.filter((field) => hasFigures(field, capabilities)).map((key): RollupCell => ({
        key,
        count: counts[key],
        atLeast: figuresPartial,
        pressed: only(key),
        onPress: show(key),
        ...(key === 'openTickets' && {
          sub: readinessKnown ? t('orgBoard.band.openTicketsSub', { open: checkedFigure(counts.openTicketTotal), breached: checkedFigure(counts.slaBreached) }) : null,
          subTone: counts.slaBreached > 0 ? 'destructive' as const : 'muted' as const,
        }),
      })),
    ];
  }, [capabilities, held, query, rows.length, counts, readinessKnown, figuresPartial, checkedFigure, t]);

  // An organization to be shown: named in the address, or just added.
  useEffect(() => {
    if (!named || loading || error) return;
    const org = organizations.find((o) => o.id === named);
    if (org && isSystem && org.partnerId !== partnerId) {
      setSelectedPartnerId(org.partnerId);
      return;
    }
    setNamed(null);
    if (!org) return;
    showPageOf(boardOrganizations.indexOf(org), boardOrganizations.length, isSystem ? org.name : undefined);
    setHighlightedOrgId(named);
  }, [named, loading, error, organizations, boardOrganizations, isSystem, partnerId, setNamed, showPageOf]);
  useEffect(() => {
    if (!highlightedOrgId) return;
    const timer = window.setTimeout(() => setHighlightedOrgId(null), ROW_HIGHLIGHT_MS);
    return () => window.clearTimeout(timer);
  }, [highlightedOrgId]);

  // ---- The partner's own order ----
  const places = useMemo(() => new Map(boardOrganizations.map((org, index) => [org.id, index + 1])), [boardOrganizations]);
  const { move, reorderPending } = manualOrder;
  const moveRow = useCallback((org: Organization, delta: -1 | 1) => {
    const from = boardOrganizations.findIndex((o) => o.id === org.id);
    const to = from + delta;
    if (reorderPending || from === -1 || to < 0 || to >= boardOrganizations.length) return;
    const saving = move(org, delta);
    // Over the end of a page the list goes with it. Rows that stay on their page keep the focus by themselves.
    const size = query.pageSize ?? boardOrganizations.length;
    if (Math.floor(from / size) === Math.floor(to / size)) return;
    setFocusHandleOf(org.id);
    showPageOf(to, boardOrganizations.length);
    const { hash } = window.location;
    void saving.then((saved) => { if (!saved) setRefusedMove({ orgId: org.id, hash }); });
  }, [boardOrganizations, move, reorderPending, query.pageSize, showPageOf]);
  // Back to where the organization is, unless the person has gone on to something else meanwhile.
  useEffect(() => {
    if (!refusedMove) return;
    setRefusedMove(null);
    const index = boardOrganizations.findIndex((o) => o.id === refusedMove.orgId);
    if (index === -1 || window.location.hash !== refusedMove.hash) return;
    const active = document.activeElement;
    if (active === null || active === document.body || active.closest('tr[data-focus-row]')) setFocusHandleOf(refusedMove.orgId);
    showPageOf(index, boardOrganizations.length);
  }, [refusedMove, boardOrganizations, showPageOf]);
  // Once, by the handle drawn in the same commit.
  useEffect(() => setFocusHandleOf(null), [focusHandleOf]);
  const orgOf = (event: { target: EventTarget }) => {
    const id = (event.target as Element).closest('tr[data-focus-row]')?.getAttribute('data-focus-row');
    return boardOrganizations.find((org) => org.id === id);
  };
  const onRowDrag = (handler: (event: DragEvent<HTMLElement>, org: Organization) => void) => (event: DragEvent<HTMLElement>) => {
    const org = orgOf(event);
    if (org && !reorderPending) handler(event, org);
  };
  const dragHandlers = manualOrderActive && {
    onDragStart: onRowDrag(manualOrder.onDragStart),
    onDragOver: onRowDrag(manualOrder.onDragOver),
    onDragLeave: manualOrder.onDragLeave,
    onDrop: onRowDrag(manualOrder.onDrop),
    onDragEnd: manualOrder.onDragEnd,
  };
  /** The whole row opens the record for the mouse; its name is the link for the keyboard and for assistive technology. */
  const openRow = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as Element;
    const id = target.closest(CONTROL) ? null : target.closest('[data-focus-row]')?.getAttribute('data-focus-row');
    const row = listedRows.find(({ org }) => org.id === id);
    if (row) void navigateTo(`/organizations/${row.org.id}`);
  };

  // ---- Row actions ----
  const handleWorkHere = (org: Organization) => void applyOrgSwitch(org.id, t('orgRecord.actions.workHereToast', { orgName: org.name }));
  const handleArchive = (org: Organization) => {
    setTargetOrg(org);
    setModalMode('archive');
  };
  const handleMerge = (org: Organization) => {
    setTargetOrg(org);
    setModalMode('merge');
  };
  const handleOnChangeStatus = (org: Organization) => {
    setTargetOrg(org);
    // No preselected target: the dialog opens with nothing chosen and the
    // confirm button stays disabled until a choice is made.
    setStatusTarget('');
    setModalMode('changeStatus');
  };
  const handleCloseModal = () => setModalMode('closed');
  /** LIST-STATE UPDATE ONLY: the modal stays open on its own `done` phase. */
  const handleArchiveComplete = (archivedId: string) => {
    setOrganizations((prev) => prev.filter((o) => o.id !== archivedId));
    if (archived.loaded || archivedAsked) archived.retry(); // it is one of those now
    // Header org switcher reads the global store; without this it keeps listing the archived org (#8371).
    useOrgStore
      .getState()
      .fetchOrganizations()
      .catch((storeErr: unknown) => console.warn('[OrganizationsBoardPage] org store refresh failed after archive', storeErr));
  };
  const handleArchiveDoneClose = () => {
    setTargetOrg(null);
    handleCloseModal();
  };
  /** The job id is the same for every merge of one organization, so the notice of an earlier one must not outlive a new start. */
  const clearMergeNotice = (loserId: string) => setMergeNotice((prev) => (prev?.loser.id === loserId ? null : prev));
  /**
   * The switcher reads its list again after a merge. The selection moves BEFORE
   * that: the store selects the first organization of its list when the one it
   * had selected is gone, and that is another customer.
   */
  const refreshSwitcherAfterMerge = (loserId: string, survivor: { id: string; name: string } | undefined) => {
    const store = useOrgStore.getState();
    if (store.currentOrgId === loserId) {
      if (survivor) {
        store.selectOrganization(survivor.id);
        showToast({ type: 'success', message: t('common:layout.org.toast.switched', { name: survivor.name }) });
      } else store.selectAllOrgs();
    }
    return store.fetchOrganizations().catch((err: unknown) => console.warn('[OrganizationsBoardPage] org store refresh failed after merge', err));
  };
  /** Whether the merged organization is gone is not known here: the list says it. One whose merge failed comes back. */
  const refetchAfterMergeCheck = async (merge: UnknownMerge) => {
    const list = await fetchOrganizations({ silent: true });
    if (!list) return;
    const note = (next: (prev: NoticedMerge) => NoticedMerge) => setMergeNotice((prev) => (prev?.jobId === merge.jobId ? next(prev) : prev));
    if (list.some((org) => org.id === merge.loser.id && org.status !== 'merging')) {
      note((prev) => (prev.inList === 'left' ? { ...prev, inList: 'back' } : prev));
      await useOrgStore.getState().fetchOrganizations();
      return;
    }
    const wasSelected = useOrgStore.getState().currentOrgId === merge.loser.id;
    const movedTo = wasSelected ? merge.survivor?.name ?? t('common:layout.org.allOrganizations') : undefined;
    note((prev) => ({ ...prev, inList: 'left', selectionMovedTo: movedTo ?? prev.selectionMovedTo }));
    await refreshSwitcherAfterMerge(merge.loser.id, merge.survivor);
  };
  const handleMergeUnknown = (merge: UnknownMerge) => {
    setMergeNotice(merge);
    // The notice points to the list, so the list has to be the present one.
    if (merge.runNotFound) void refetchAfterMergeCheck(merge);
  };
  /** The rows are not read again: only the merged organization leaves them. */
  const handleMergeComplete = (loserId: string, survivorId: string) => {
    clearMergeNotice(loserId);
    void refreshSwitcherAfterMerge(loserId, organizations.find((o) => o.id === survivorId));
    setOrganizations((prev) => prev.filter((o) => o.id !== loserId));
  };
  const handleMergeDoneClose = () => {
    setTargetOrg(null);
    handleCloseModal();
  };

  const restoreFriendly = (code: string, name: string) => {
    if (code === 'MFA_REQUIRED') return t('orgBoard.restore.errors.mfaRequired');
    if (code === RESTORE_PURGING_ERROR_TEXT) return t('orgBoard.restore.errors.purging');
    return erasureRefusalText(code, name, t);
  };

  /** Optimistic: drop from the archived rows, add to the live list under the status the API reports; the global store hears about it separately. */
  const handleRestore = async (org: Organization) => {
    setRestoringOrgId(org.id);
    try {
      const data = await runAction<{ status: string; recreateRequired: string[]; erasureWithdrawn?: boolean }>({
        request: () => fetchWithAuth(`/orgs/organizations/${org.id}/restore`, { method: 'POST' }),
        errorFallback: t('orgBoard.restore.errors.restore'),
        friendly: (code) => restoreFriendly(code, org.name),
        onUnauthorized: handleSessionExpired,
      });
      const restoredStatus = data.status as Organization['status'];
      const restoredOrg: Organization = { ...org, status: restoredStatus, archived: undefined, purgeAt: undefined, offboardingTarget: undefined };
      archived.remove(org.id);
      setOrganizations((prev) => [...prev.filter((o) => o.id !== org.id), restoredOrg]);
      useOrgStore
        .getState()
        .fetchOrganizations()
        .catch((storeErr: unknown) => console.warn('[OrganizationsBoardPage] org store refresh failed after restore', storeErr));
      const parts = [t('orgBoard.restore.success', { name: org.name, status: tSettings(/* i18n-dynamic */ statusLabelKeys[restoredStatus]) })];
      if (data.recreateRequired.length > 0) parts.push(t('orgBoard.restore.recreateRequiredNote', { items: data.recreateRequired.join('; ') }));
      if (restoredStatus === 'suspended') parts.push(t('orgBoard.restore.suspendedNote'));
      if (data.erasureWithdrawn) parts.push(t('orgBoard.restore.erasureWithdrawnNote'));
      showToast({ message: parts.join(' '), type: data.erasureWithdrawn ? 'warning' : 'success' });
    } catch (err) {
      handleActionError(err, t('orgBoard.restore.errors.restore'));
    } finally {
      setRestoringOrgId(null);
    }
  };

  const handleSubmit = async (values: OrganizationFormValues) => {
    setSubmitting(true);
    try {
      // runAction, not setError: the page banner renders behind the dialog overlay.
      const createdOrg = await runAction<{ id?: string } | null>({
        request: () => fetchWithAuth('/orgs/organizations', { method: 'POST', body: JSON.stringify(values) }),
        errorFallback: t('orgBoard.errors.saveOrganization'),
        onUnauthorized: handleSessionExpired,
        parseSuccess: (data) => (data ?? null) as { id?: string } | null,
      });
      await refreshOrgs();
      handleCloseModal();
      if (createdOrg?.id) {
        // The new row's Setup chips ARE the "what next" — highlight it rather than
        // opening a site dialog here (sites are the record's job).
        setNamed(createdOrg.id);
        showToast({ type: 'success', message: t('orgBoard.add.created', { name: values.name }) });
      }
    } catch (err) {
      if (!(err instanceof ActionError)) {
        showToast({ message: err instanceof Error ? err.message : t('orgBoard.errors.generic'), type: 'error' });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitChangeStatus = async (status: string) => {
    if (!targetOrg) return;
    setSubmitting(true);
    try {
      // runAction, not setError: the page banner renders behind the dialog overlay.
      await runAction<unknown>({
        request: () => fetchWithAuth(`/orgs/organizations/${targetOrg.id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
        errorFallback: t('orgBoard.errors.saveStatus'),
        onUnauthorized: handleSessionExpired,
        parseSuccess: (data) => data,
      });
      await refreshOrgs();
      // The filtered list is a separate read: a reactivated org must leave the
      // Suspended filter too, not linger there under its old status.
      if (statusAsked) statusFiltered.retry();
      handleCloseModal();
      showToast({ type: 'success', message: t('orgBoard.changeStatus.updated', { name: targetOrg.name }) });
    } catch (err) {
      if (!(err instanceof ActionError)) {
        showToast({ message: err instanceof Error ? err.message : t('orgBoard.errors.generic'), type: 'error' });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const statusLabel = (status: string) => t(/* i18n-dynamic */ `settings:${statusLabelKeys[status as keyof typeof statusLabelKeys] ?? ''}`);
  /** The confirmation line for the picked target: what the choice does to this organization. */
  const statusConfirmText = (target: string) => {
    if (!targetOrg) return '';
    const name = targetOrg.name;
    if (target === 'suspended') return t('orgBoard.changeStatus.confirm.suspended', { name });
    if (target === 'offboarding') return t('orgBoard.changeStatus.confirm.offboarding', { name });
    if (targetOrg.status === 'suspended') return t('orgBoard.changeStatus.confirm.reactivate', { name });
    return t('orgBoard.changeStatus.confirm.move', { name, target: statusLabel(target) });
  };

  const actions = useBoardActions({
    rows: listedRows,
    mayCreateTickets: mode === 'native' && can('tickets', 'write'),
    mayWrite: mayWriteOrgs,
    mayMerge: canMergeOrgs,
    restoringOrgId,
    onWorkHere: handleWorkHere,
    onChangeStatus: handleOnChangeStatus,
    onArchive: handleArchive,
    onMerge: handleMerge,
    onRestore: handleRestore,
  });
  const columns = useBoardColumns({
    capabilities,
    connectors: readiness.connectors,
    workspaceOrgId,
    highlightedOrgId,
    places,
    hasOrder: !isSystem,
    manualOrder: manualOrderActive ? manualOrder : null,
    onMove: moveRow,
    focusHandleOf,
  });
  // Rows still to come would make the list look complete, and take a later page of it out of the address.
  const awaitsCheck = shown.pending > 0 && (!shown.any || query.page > 1);
  const awaitsArchive = archivedAsked && !archived.error && (!archived.loaded || (archived.loading && !shown.any));
  const source = useMemo((): ListSource<BoardRow, never> => ({
    kind: 'static',
    // Not "nothing matches" while an answer that decides it is on its way.
    rows: awaitsCheck || awaitsArchive ? NO_ROWS : sortedRows,
    loading: loading || awaitsCheck || awaitsArchive,
    error: archivedAsked && !shown.any && archived.error ? { kind: 'network', message: archived.error } : null,
    onRetry: archived.retry,
    supports,
    matches: (row, state) => boardVerdict(row, state) === true,
  }), [awaitsCheck, awaitsArchive, sortedRows, loading, archivedAsked, shown.any, archived.error, archived.retry, supports]);
  const sortAllowed = useCallback((key: string) => {
    if (key === 'tickets' || key === 'integrations') return capabilities === null || capabilities[key];
    if (key === PARTNER_ORDER.key) return !isSystem;
    return columns.some((column) => column.sortKey === key);
  }, [capabilities, isSystem, columns]);
  // The partner is part of what the list holds. Coming only after the list, it would look like
  // another set of rows, and the page the address names would go.
  const awaitsPartner = loading && partnerId === undefined && (isSystem || jwt.status === 'unresolved');

  // ---- Render ----
  if (denied) return <AccessDenied testId="org-board-denied" />;

  if (error && organizations.length === 0) {
    return (
      <div data-testid="org-board-error" className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button type="button" onClick={() => void fetchOrganizations()} className={`mt-4 ${PRIMARY_BUTTON}`}>
          {t('orgBoard.actions.tryAgain')}
        </button>
      </div>
    );
  }

  const footer = (
    <p data-testid="org-board-footer" className="text-xs text-muted-foreground">
      {capabilities?.tickets && readinessKnown
        ? t('orgBoard.footer.summaryWithTickets', {
            organizations: formatNumber(counts.active),
            devices: formatNumber(counts.deviceTotal),
            tickets: checkedFigure(counts.openTicketTotal),
          })
        : t('orgBoard.footer.summary', { organizations: formatNumber(counts.active), devices: formatNumber(counts.deviceTotal) })}
      {manualOrderActive && <> · {t('orgBoard.footer.manualHint')}</>}
    </p>
  );

  const toolbar = (list: ListToolbarApi) => {
    listRef.current = list;
    return (
      // The row's item is this box, so it sizes as the bar does by itself.
      <div className="min-w-0 flex-1 basis-3xl space-y-2">
        <OrganizationFilterBar
          state={list}
          supports={supports}
          capabilities={capabilities}
          rows={rows}
          archivedRows={archived.all && !archived.all.truncated && archived.all.count === archived.archivedOrgs.length ? archivedRows : null}
          allChecked={readiness.status === 'ready' && uncheckedCount === 0}
        />
        {shown.failed > 0 && (
          <ErrorState
            testId="org-board-unchecked"
            title={readiness.denied ? t('orgBoard.band.denied') : t('orgBoard.unchecked.title', { count: shown.failed })}
            hint={t('orgBoard.unchecked.hint')}
            onRetry={readiness.denied ? undefined : readiness.retry}
          />
        )}
        {archivedAsked && archived.error && shown.any && (
          <ErrorState testId="org-board-archived-error" title={archived.error} onRetry={archived.retry} />
        )}
        {archivedAsked && archived.truncated && (
          <p data-testid="org-board-archived-truncated-note" className="text-xs text-muted-foreground">
            {t('orgBoard.archived.truncatedNote', { count: archived.archivedOrgs.length })}
          </p>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-6" data-testid="org-board-page">
      <PageHeader
        title={t('orgBoard.title')}
        headingTestId="org-board-heading"
        description={t('orgBoard.description')}
        actions={(canImportOrgs || mayWriteOrgs) && <>
          {canImportOrgs && <button type="button" data-testid="bulk-org-import-toggle" onClick={() => setShowBulkImport((v) => !v)} className={SECONDARY_BUTTON}>
            {tSettings('bulkOrgImport.title')}
          </button>}
          {mayWriteOrgs && <button type="button" data-testid="org-board-add" onClick={() => setModalMode('add')} className={PRIMARY_BUTTON}>
            {t('orgBoard.actions.addOrganization')}
          </button>}
        </>}
      />

      {showBulkImport && canImportOrgs && (
        <BulkOrgImport onImported={() => void refreshOrgs()} onClose={() => setShowBulkImport(false)} onUnauthorized={handleSessionExpired} />
      )}

      {error && <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}

      {mergeNotice && (
        <MergeNotice
          key={mergeNotice.jobId}
          merge={mergeNotice}
          onChecked={() => void refetchAfterMergeCheck(mergeNotice)}
          onDismiss={() => setMergeNotice(null)}
        />
      )}

      {isSystem && partnerIds.length > 1 && (
        <div className="space-y-1">
          <label className="flex items-center gap-2 text-sm">
            {t('common:nav.partner')}
            <select data-testid="board-partner-select" aria-describedby="board-partner-scope-hint" value={partnerId} onChange={(event) => setSelectedPartnerId(event.target.value)} className="h-9 rounded-md border bg-background py-0 pl-2 pr-7 text-sm">
              {partnerIds.map((id) => (
                <option key={id} value={id}>
                  {t('orgBoard.partnerOption', { id: id.slice(0, 8), count: organizations.filter((org) => org.partnerId === id).length })}
                </option>
              ))}
            </select>
          </label>
          <p id="board-partner-scope-hint" data-testid="board-partner-scope-hint" className="text-xs text-muted-foreground">
            {t('orgBoard.partnerScopeHint')}
          </p>
        </div>
      )}

      <RollupBand cells={bandCells} status={readiness.status} onRetry={readiness.retry} denied={readiness.denied} connectors={readiness.connectors} />

      <p id={REORDER_HINT_ID} className="sr-only">
        {t('orgBoard.reorder.hint')}
      </p>
      <div data-testid="org-board-reorder-announcement" role="status" aria-live="polite" className="sr-only">
        {manualOrder.announcement}
      </div>

      <div className={ROW_STYLES} onClick={openRow} {...(dragHandlers || {})}>
        {ready && !awaitsPartner ? (
          <ObjectList<BoardRow, never>
            listId="organizations"
            label={t('orgBoard.title')}
            object={shown.failed > 0 ? t('orgBoard.unchecked.object') : t('common:stateParts.objects.organizations')}
            columns={columns}
            defaultColumns={DEFAULT_COLUMNS}
            defaultSort={isSystem ? undefined : PARTNER_ORDER}
            sortAllowed={sortAllowed}
            source={source}
            sourceKey={partnerId}
            getRowId={rowId}
            getRowLabel={rowName}
            rowSelection={false}
            actions={actions}
            toolbar={toolbar}
            states={{
              empty: (
                <EmptyState
                  title={t('orgBoard.empty.title')}
                  description={t('orgBoard.empty.description')}
                  testId="org-board-empty"
                  action={mayWriteOrgs && (
                    <button type="button" onClick={() => setModalMode('add')} className={PRIMARY_BUTTON}>
                      {t('orgBoard.actions.addOrganization')}
                    </button>
                  )}
                />
              ),
            }}
            testId="org-board"
          />
        ) : (
          <LoadingState layout="rows" columns={DEFAULT_COLUMNS.length} testId="org-board-state-loading" />
        )}
      </div>
      {organizations.length > 0 && !archivedAsked && footer}

      {modalMode === 'add' && (
        <Dialog open onClose={submitting ? noop : handleCloseModal} title={t('orgBoard.add.title')} labelledBy={ADD_ORG_TITLE_ID} maxWidth="2xl" alignTop>
          <div className="border-b px-6 py-4">
            <h2 id={ADD_ORG_TITLE_ID} className="text-lg font-semibold">
              {t('orgBoard.add.title')}
            </h2>
            <p className="text-sm text-muted-foreground">{t('orgBoard.add.description')}</p>
          </div>
          <OrganizationForm onSubmit={handleSubmit} onCancel={handleCloseModal} submitLabel={t('orgBoard.add.submit')} loading={submitting} className="space-y-6 p-6" />
        </Dialog>
      )}
      {modalMode === 'changeStatus' && targetOrg && (
        <Dialog open onClose={submitting ? noop : handleCloseModal} title={t('orgBoard.changeStatus.title')} labelledBy={CHANGE_STATUS_TITLE_ID} maxWidth="lg">
          <div className="border-b px-6 py-4">
            <h2 id={CHANGE_STATUS_TITLE_ID} className="text-lg font-semibold">
              {t('orgBoard.changeStatus.title')}
            </h2>
            <p className="text-sm text-muted-foreground">{t('orgBoard.changeStatus.description', { name: targetOrg.name })}</p>
          </div>
          <div className="space-y-4 p-6">
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">
                {t('orgBoard.changeStatus.currentTarget', { status: statusLabel(targetOrg.status) })}
              </legend>
              {(CHANGE_STATUS_TARGETS[targetOrg.status] ?? []).map((target) => (
                <label key={target} className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="org-status-target"
                    value={target}
                    checked={statusTarget === target}
                    onChange={() => setStatusTarget(target)}
                    data-testid={`org-status-target-${target}`}
                  />
                  {statusLabel(target)}
                </label>
              ))}
            </fieldset>
            <p className="text-sm text-muted-foreground" data-testid="org-status-confirm-text">
              {statusConfirmText(statusTarget)}
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={handleCloseModal} disabled={submitting} className={SECONDARY_BUTTON}>
                {t('common:actions.cancel')}
              </button>
              <button type="button" onClick={() => handleSubmitChangeStatus(statusTarget)} disabled={submitting || !statusTarget} className={PRIMARY_BUTTON}>
                {submitting ? t('common:states.saving') : t('orgBoard.changeStatus.submit')}
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {modalMode === 'archive' && targetOrg && (
        <ArchiveOrgModal org={targetOrg} onClose={handleCloseModal} onArchived={handleArchiveComplete} onDoneClose={handleArchiveDoneClose} />
      )}
      {modalMode === 'merge' && targetOrg && (
        <MergeOrgModal loserOrg={targetOrg} orgs={organizations} onClose={handleCloseModal} onMerged={handleMergeComplete} onDoneClose={handleMergeDoneClose} onMergeStarted={clearMergeNotice} onProgressUnknown={handleMergeUnknown} />
      )}
    </div>
  );
}
