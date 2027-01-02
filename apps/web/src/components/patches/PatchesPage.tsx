import { useMemo, useState, useEffect, useCallback, useRef } from 'react';
import { isGatewayStatus } from '@/lib/unknownOutcome';
import { usePermissions } from '../../lib/permissions';
import { Layers, FileCog, BarChart3, Plus, Loader2, RefreshCw, ClipboardList, Factory, PackageX, PauseCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { patchOutcomesReleased } from '@breeze/shared';
import PatchList, {
  type Patch,
  type PatchApprovalStatus,
} from './PatchList';
import PatchDetailsDrawer from './PatchDetailsDrawer';
import PatchApprovalModal, { type PatchApprovalAction } from './PatchApprovalModal';
import { PatchComplianceDeviceList } from './PatchComplianceDeviceList';
import type { DeclineScope } from './PatchBulkDeclineDialog';
import { PatchInstallChoice } from './PatchInstallChoice';
import { queuePatchScan } from './patchBulkRequests';
import VendorUpdatesView from './VendorUpdatesView';
import MissingAppsTab from './MissingAppsTab';
import HeldVersionsTab from './HeldVersionsTab';
import PatchJobsList from './PatchJobsList';
import PatchJobDetail from './PatchJobDetail';
import UpdateRingList, { type RingHeldCount, type UpdateRingItem } from './UpdateRingList';
import RingEditor from './RingEditor';
import type { UpdateRingFormValues } from './UpdateRingForm';
import RingSelector, { type UpdateRing } from './RingSelector';
import type { LoadPatchDevices } from './PatchDevicesPopover';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { useOrgStore } from '../../stores/orgStore';
import { useJwtClaims } from '../../lib/authScope';
import { normalizeRing } from './patchHelpers';
import { namedLines } from '../shared/list/refusedRows';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { PageHeader } from '../shared/PageHeader';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { runAction, ActionError } from '@/lib/runAction';
import { asList, hasList } from '@/lib/asList';
import { useHashState } from '@/lib/useHashState';
import { usePageHistory } from '@/lib/usePageHistory';
import { useVendorUpdatesGate } from '../../stores/featuresStore';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { replaceUrl, seedRouterHistoryState } from '../../lib/replaceUrl';
import { LoadErrorState, LoadingState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, readBody, type LoadError } from '../shared/states';
import ReadFailed from '../shared/ReadFailed';
import { keepHashAcrossOrgSwitch } from '../../lib/orgSwitch';
import {
  NEW_RING, carriesRing, openJobFromHash, orgAgnosticPatchesHash, parsePatchesHash, ringEditorFromHash,
  withOpenJob, withOpenPatch, withPatchesTab, withRing, withRingEditor, type PatchesTab,
} from './patchesHash';
import { titlesApart } from './patchTellApart';
import { usePatchCatalog, usePatchListView, type PatchDecision, type TickedPatch } from './usePatchCatalog';
import { usePatchListLinks } from './usePatchListLinks';
import RingWithoutPolicyNote from './RingWithoutPolicyNote';

type TabKey = PatchesTab;
const TAB_PREFIX = 'patch-tab-';

// Tab state lives in window.location.hash (`#patches`) per the project
// convention for transient UI state (CLAUDE.md); DiscoveryPage and DeviceDetails
// follow the same convention, but note that neither gates its hash-derived tab
// on a permission — this page is the only one that does, which is what made the
// #4010 ordering bug possible here and nowhere else. The default `compliance`
// tab keeps the hash empty so the URL stays clean.
//
// `#patches/<patchId>` deep-links the read-only patch details drawer (#9544): the
// tab is the segment before the first `/`, the drawer's patch id the rest.
// `#rings/<ringId>` is the ring's editor, a view of its own in place of the tabs.
//
// Tabs are read through the shared hash grammar (#9791 C, patchesHash.ts), so
// `#compliance&status=failed` and a bare `#status=failed` (no tab token) both
// select the default compliance tab and leave the filter to the compliance view.
function getTabFromHash(): TabKey {
  if (typeof window === 'undefined') return 'compliance';
  return parsePatchesHash(window.location.hash).tab ?? 'compliance';
}

function parsePatchIdFromHash(hash: string): string | null {
  const { tab, selection } = parsePatchesHash(hash);
  return tab === 'patches' ? selection : null;
}

function setTabInHash(tab: TabKey, ringId: string | null) {
  if (typeof window === 'undefined') return;
  // Already there: keep the hash, which holds the search, filter, sort and page of the tab's list.
  if (tab === getTabFromHash()) return;
  writeHash(withPatchesTab(window.location.hash, tab, ringId));
}

function writeHash(hash: string) {
  replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
}

// Resolve a hash-derived tab against the user's access. Rings are partner-scoped:
// an org user landing on #rings (a stale bookmark, a hand-edited URL, or browser
// back/forward) can't see the rings body, so fall back to compliance.
//
// This answers "which tab do we RENDER", never "may we rewrite the URL". Its
// boolean is deliberately fail-closed and so is false both for a real denial and
// for a scope that hasn't resolved yet; a caller that acts destructively on the
// downgrade must consult ringAccess instead (see the sync effect below, #4010).
function resolveTab(tab: TabKey, canManageRings: boolean): TabKey {
  return tab === 'rings' && !canManageRings ? 'compliance' : tab;
}

const DEVICE_SCAN_PAGE_LIMIT = 100;

// Ids per POST /patches/bulk-approve request. The route upserts sequentially,
// one awaited round trip per id, so request duration scales with batch size —
// and "Select all N matching" can hand us the whole catalog. Batching
// keeps any single request short enough to finish well inside an edge-proxy
// timeout, and gives each batch its own audit entry.
const BULK_APPROVE_BATCH_SIZE = 200;
/** A bulk decline stops after this many requests in a row without an answer. */
const MAX_UNANSWERED_DECLINES = 3;

interface LinkedPolicy { id: string; name: string; orgId: string | null }

export default function PatchesPage() {
  const { t } = useTranslation('patches');
  const { can, permissions } = usePermissions();
  const canScan = can('devices', 'execute'); // UX gate; POST /patches/scan requires devices.execute
  const { organizations, currentOrgId } = useOrgStore();
  // Reactive claims, not the one-shot getJwtClaims(): access tokens are never
  // persisted, so on a cold load the store is empty at first paint and only
  // fills once the refresh cookie has been exchanged (#4010).
  //
  // Rings + approvals are partner-scoped: only partner/system users manage them.
  // Keep all THREE access states rather than collapsing to a boolean — 'denied'
  // and 'unresolved' both have to hide the rings UI, but only 'denied' may
  // destroy the #rings deep link. Collapsing them is the bug.
  const jwt = useJwtClaims();
  const ringAccess: 'unresolved' | 'allowed' | 'denied' =
    jwt.status === 'unresolved'
      ? 'unresolved'
      : jwt.claims.scope === 'partner' || jwt.claims.scope === 'system'
        ? 'allowed'
        : 'denied';
  // Fail closed for everything that only HIDES or DISABLES ui.
  const canManageRings = ringAccess === 'allowed';
  // Creating, changing and deleting a ring need devices.write (UX gate; the API checks it).
  const canWriteRings = can('devices', 'write');
  const RING_SCOPE_HINT = t('patchesPage.ringScopeHint');
  // #14047: approvals and ring writes are partner-wide, which the API allows only
  // for system scope or partner scope with org access "all"
  // (canManagePartnerWidePolicies). /users/me reports that same answer as
  // canManagePartnerWide. Absent (not loaded yet, or a session persisted before
  // the field) stays enabled, as the auth store documents: the server enforces
  // the rule regardless. Reads stay open, matching the API: a "selected
  // organizations" partner user still sees the patch list and the rings.
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const partnerWideDenied = canManageRings && !canManagePartnerWide;
  const APPROVALS_ACCESS_HINT = t('patchesPage.partnerWideAccess.approvals');
  const RINGS_ACCESS_HINT = t('patchesPage.partnerWideAccess.rings');
  // #14309: approve, bulk approve, decline and defer all require devices.execute.
  // A view-only role (Partner Viewer) was offered them and got a bare 403. Like
  // ConnectDesktopButton, it is denied only once the permissions are known, so
  // no reason is claimed while /users/me is still loading. UX only; the API
  // enforces the grant regardless.
  const approvalPermissionDenied = permissions !== undefined && !can('devices', 'execute');
  const APPROVALS_PERMISSION_HINT = t('patchesPage.approvalsPermissionRequired');
  // The approval routes take no organization session, whatever its role grants: no permission would help.
  const approvalScopeDenied = ringAccess === 'denied';
  const PARTNER_LEVEL_HINT = t('patchesPage.errors.partnerLevel');
  const approvalDisabledReason = approvalScopeDenied
    ? PARTNER_LEVEL_HINT
    : partnerWideDenied
      ? APPROVALS_ACCESS_HINT
      : approvalPermissionDenied
        ? APPROVALS_PERMISSION_HINT
        : undefined;

  // The Update Rings tab is gated on the client-only JWT scope (canManageRings),
  // which is absent during SSR, so the server renders two tabs and the client
  // three. Render the tab list from an SSR-stable value until after mount so the
  // first client render matches the server markup — companion to the #2421
  // active-tab fix below.
  //
  // `mounted` is NOT a stand-in for "scope known". It flips on the first client
  // effect, which is still well before the access token lands; the tab list is
  // simply allowed to be briefly two-tabbed. What used to be wrong here was the
  // assumption that canManageRings stayed accurate everywhere else — it does not
  // during the pre-token window, and the hash-resolution effect below acting on
  // that assumption is exactly what #4010 was. Anything that DESTROYS state on a
  // falsy canManageRings must branch on ringAccess === 'denied'; anything that
  // merely hides UI (this tab list, the ring action guards) is safe to fail
  // closed on canManageRings.
  const [mounted, setMounted] = useState(false);

  // The Vendor updates tab exists only while the server's BREEZE_OEM_UPDATES_ENABLED
  // is on (GET /config, #11249). Closed until /config answers, so SSR and the first
  // client render agree and no fleet query runs for an install that has the feature off.
  const { enabled: vendorUpdatesEnabled } = useVendorUpdatesGate();
  useEffect(() => setMounted(true), []);

  // Before every hook that reads the hash: what they read is the form the page keeps.
  usePatchListLinks();
  // Back out of a ring or a job stays on the page as it is.
  usePageHistory();
  // The search, filter, order and page of the patches list, which the server applies.
  const listView = usePatchListView();
  const { resync: resyncListView } = listView;

  // Start from the SSR-safe default; the hash (with the org-scope guard) is
  // applied post-mount by the sync effect below, avoiding an SSR hydration
  // mismatch (#2421).
  const [activeTab, setActiveTabState] = useState<TabKey>('compliance');
  // The ring lives in the hash (`&ring=`, or the held filter's `&held=`), so a
  // reload keeps it. Used only once the user is known to be let near the rings.
  // The address of a tab that is not narrowed to a ring names none, and says nothing of the
  // chosen one: a job or the ring editor is opened and left without a new read of the patches.
  const hashRingRef = useRef<string | null>(null);
  const [hashRingId, setHashRingId] = useHashState<string | null>(null, (hash) =>
    carriesRing(parsePatchesHash(hash).tab) ? parsePatchesHash(hash).ringId : hashRingRef.current);
  const selectedRingId = canManageRings ? hashRingId : null;
  hashRingRef.current = hashRingId;
  // `&job=<job id>`: a patch job, open over the Jobs or the Compliance tab.
  const [selectedJobId, setSelectedJobId] = useHashState<string | null>(null, openJobFromHash);
  const openJob = useCallback((jobId: string | null) => {
    setSelectedJobId(jobId);
    window.location.hash = withOpenJob(window.location.hash, jobId);
    seedRouterHistoryState();
  }, [setSelectedJobId]);
  const [ringEditorTarget, setRingEditorTarget] = useHashState<string | null>(null, ringEditorFromHash);
  const setActiveTab = useCallback((tab: TabKey) => {
    setActiveTabState(tab);
    // Another tab's address names neither.
    setSelectedJobId(null);
    setRingEditorTarget(null);
    setTabInHash(tab, hashRingRef.current);
    // The address of the tab names no page of the list, which starts again.
    if (tab === 'patches') resyncListView();
    // No `t` dependency: this never translates, and a `t` dep re-ran the hash
    // sync effect below on every locale change (#3632).
  }, [setSelectedJobId, setRingEditorTarget, resyncListView]);

  // Sync the active tab from the hash on mount and on every hashchange — browser
  // back/forward and manual hash edits re-select the tab, mirroring DiscoveryPage.
  // The org-scope guard is re-applied on each sync (resolveTab): a #rings hash an
  // org user can't access falls back to compliance.
  //
  // Only a *denial* may clear the hash — never an unresolved scope (#4010). The
  // first paint of a cold load always has an empty auth store, so clearing on
  // any falsy canManageRings deletes the `#rings` this very effect needs to
  // re-read when the token lands a beat later, and the deep link can never
  // survive a reload, for anyone. While the scope is unresolved we render the
  // fallback tab but leave the URL untouched, so the re-run (ringAccess is a
  // dep) recovers the requested tab. An org user is unaffected: their downgrade
  // is deferred to the moment it is real, and the rings body is never rendered
  // in the meantime.
  //
  // Deferring on the resolved -> unresolved transition (a token going away) is
  // deliberate too: while /auth/refresh is rate limited the session is valid and
  // yet tokenless for up to 90s (#3696), and wiping the hash there would be
  // #4010 again in slow motion. Logout also lands here, and leaves `#rings`
  // behind — harmless, because every logout path navigates away from the page.
  //
  // Back or Forward to another page changes the address while this page is still
  // mounted. That hash names no tab of ours: following it would mount another
  // tab's list, which writes its own keys into the other page's address.
  const pagePath = useRef<string | null>(null);
  useEffect(() => {
    pagePath.current ??= window.location.pathname;
    const syncFromHash = () => {
      if (window.location.pathname !== pagePath.current) return;
      const raw = getTabFromHash();
      const resolved = resolveTab(raw, ringAccess === 'allowed');
      if (resolved === raw) {
        // Vendor updates off (or /config not answered yet): show the default tab
        // and leave the hash alone, so a deep link survives until the answer lands
        // and the re-run (vendorUpdatesEnabled is a dep) re-selects it (#11249).
        setActiveTabState(raw === 'vendor-updates' && !vendorUpdatesEnabled ? 'compliance' : resolved);
      } else if (ringAccess === 'denied') {
        setActiveTab(resolved); // real denial — also clears the stale hash
      } else {
        setActiveTabState(resolved); // scope unknown — downgrade the view, keep the hash
      }
    };
    syncFromHash();
    window.addEventListener('hashchange', syncFromHash);
    return () => window.removeEventListener('hashchange', syncFromHash);
  }, [ringAccess, setActiveTab, vendorUpdatesEnabled]);
  const [selectedPatch, setSelectedPatch] = useState<Patch | null>(null);
  // Read-only details drawer (#9544): the patch id lives in the hash.
  const [detailsPatchId, setDetailsPatchId] = useHashState<string | null>(null, parsePatchIdFromHash);
  // `#patches&held=<ring id>` (#13079): that ring, narrowed to the patches it
  // holds with no end date. Choosing another ring, or none, ends the filter.
  const [heldRingId, setHeldRingId] = useHashState<string | null>(null, (hash) => parsePatchesHash(hash).heldRingId);
  const heldOnly = heldRingId !== null && heldRingId === selectedRingId;
  const writeRing = useCallback((ringId: string | null) => {
    setHeldRingId(null);
    setHashRingId(ringId);
    writeHash(withRing(window.location.hash, ringId));
    // Its page of rows was one of the other list.
    resyncListView();
  }, [setHashRingId, setHeldRingId, resyncListView]);
  const clearHeldFilter = useCallback(() => writeRing(selectedRingId), [writeRing, selectedRingId]);
  const selectRing = (ringId: string | null) => {
    if (ringId !== selectedRingId) writeRing(ringId);
  };
  const openPatchDetails = useCallback((patch: Patch) => {
    setDetailsPatchId(patch.id);
    window.location.hash = withOpenPatch(window.location.hash, patch.id);
  }, [setDetailsPatchId]);
  // The drawer is gated on the patches tab; drop the id when leaving it so a
  // return to the tab (tab switches replaceUrl without a hashchange) doesn't
  // resurrect a drawer the URL no longer names.
  // Only a patches -> other transition clears: the cold-load default tab is
  // 'compliance' until the hash syncs, and must not wipe a deep-linked id.
  const prevTabRef = useRef(activeTab);
  useEffect(() => {
    if (prevTabRef.current === 'patches' && activeTab !== 'patches') {
      setDetailsPatchId(null);
      setHeldRingId(null);
    }
    prevTabRef.current = activeTab;
  }, [activeTab, setDetailsPatchId, setHeldRingId]);
  const closePatchDetails = useCallback(() => {
    setDetailsPatchId(null);
    window.location.hash = withOpenPatch(window.location.hash, null);
  }, [setDetailsPatchId]);
  // #10083: a header org switch re-renders this page in place. Keep the tab and
  // the compliance status filter (same meaning in every org); never the patch id
  // the drawer selected, which belongs to the org being left. Read at switch
  // time, so it follows tab changes that replaceUrl made without a hashchange.
  useEffect(() => keepHashAcrossOrgSwitch(() => orgAgnosticPatchesHash(window.location.hash)), []);
  const [modalOpen, setModalOpen] = useState(false);
  // Which tab the approval modal opens on: 'approve' from Review (the default,
  // for not-yet-decided rows), 'decline' from the Unapprove row action on an
  // already-approved row (#5585).
  const [modalInitialAction, setModalInitialAction] = useState<PatchApprovalAction>('approve');
  const [pendingRingDelete, setPendingRingDelete] = useState<{ ring: UpdateRingItem; linked: LinkedPolicy[] } | null>(null);
  const [ringDeleting, setRingDeleting] = useState(false);
  // Data
  const [rings, setRings] = useState<UpdateRingItem[]>([]);
  const [ringsLoading, setRingsLoading] = useState(true);
  const [ringsFailure, setRingsFailure] = useState<LoadError | null>(null);
  const ringsReadSeq = useRef(0);
  // Per ring id; null until read, or when the read failed.
  const [heldByRing, setHeldByRing] = useState<Record<string, RingHeldCount> | null>(null);
  const [heldFailure, setHeldFailure] = useState<LoadError | null>(null);
  const heldReadSeq = useRef(0);
  const [scanLoading, setScanLoading] = useState(false);
  const [pendingScan, setPendingScan] = useState<{ deviceIds: string[]; orgNames: string[] } | null>(null);

  const tabs = useMemo(
    () => [
      { id: 'compliance' as TabKey, label: t('patchesPage.tabs.compliance'), icon: <BarChart3 className="h-4 w-4" /> },
      { id: 'patches' as TabKey, label: t('patchesPage.tabs.patches'), icon: <FileCog className="h-4 w-4" /> },
      { id: 'held-versions' as TabKey, label: t('patchesPage.tabs.heldVersions'), icon: <PauseCircle className="h-4 w-4" /> },
      ...(vendorUpdatesEnabled ? [{ id: 'vendor-updates' as TabKey, label: t('patchesPage.tabs.vendorUpdates'), icon: <Factory className="h-4 w-4" /> }] : []),
      { id: 'jobs' as TabKey, label: t('patchesPage.tabs.jobs'), icon: <ClipboardList className="h-4 w-4" /> },
      // Always empty until a released agent reports missing apps; its address still opens it.
      ...(patchOutcomesReleased() || activeTab === 'missing-apps' ? [{ id: 'missing-apps' as TabKey, label: t('patchesPage.tabs.missingApps'), icon: <PackageX className="h-4 w-4" /> }] : []),
      ...(mounted && canManageRings ? [{ id: 'rings' as TabKey, label: t('patchesPage.tabs.updateRings'), icon: <Layers className="h-4 w-4" /> }] : [])
    ],
    [mounted, canManageRings, vendorUpdatesEnabled, activeTab, t]
  );

  // Ring selector data (simplified for dropdown)
  const ringSelectorItems: UpdateRing[] = useMemo(
    () =>
      rings.map((r) => ({
        id: r.id,
        name: r.name,
        ringOrder: r.ringOrder,
        deferralDays: r.deferralDays,
        enabled: r.enabled,
      })),
    [rings]
  );

  // ---- Data Fetching ----

  const fetchRings = useCallback(async () => {
    const seq = ++ringsReadSeq.current;
    try {
      setRingsLoading(true);
      const response = await fetchWithAuth('/update-rings');
      if (seq !== ringsReadSeq.current) return;
      if (!response.ok) {
        if (response.status === 401) { void navigateTo('/login', { replace: true }); return; }
        throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      }
      const data = await response.json();
      if (seq !== ringsReadSeq.current) return;
      if (!hasList(data)) throw new Error('update rings: malformed response');
      const ringData = asList(data);
      const normalized = Array.isArray(ringData)
        ? ringData.map((r: Record<string, unknown>) => normalizeRing(r))
        : [];
      setRings(normalized);
      setRingsFailure(null);
      setRingsLoading(false);
    } catch (err) {
      if (seq !== ringsReadSeq.current) return;
      const failure = loadErrorFromThrown(err);
      if (failure?.kind === 'forbidden') setRings([]);
      setRingsFailure(failure);
      // Null: the session ended. It stays loading until the auth redirect, and never says "none".
      if (failure) setRingsLoading(false);
    }
  }, []);

  // The held counts scan the rings' pending patches, so they are read only while
  // the rings tab shows them, and again on each return: approving there releases
  // a patch. A failed read says so, leaves the counts unknown and the rings usable.
  const fetchHeldCounts = useCallback(async () => {
    const seq = ++heldReadSeq.current;
    try {
      const body = await readBody<{ data?: unknown } | null>(await fetchWithAuth('/update-rings/held-indefinitely'));
      // Without its list the answer would read as "every ring holds nothing".
      if (!Array.isArray(body?.data)) throw new Error('held-indefinitely: malformed response');
      if (seq !== heldReadSeq.current) return;
      const rows = body.data as Array<RingHeldCount & { ringId: string }>;
      setHeldByRing(Object.fromEntries(rows.map(({ ringId, patchCount, deviceCount }) => [ringId, { patchCount, deviceCount }])));
      setHeldFailure(null);
    } catch (err) {
      if (seq === heldReadSeq.current) setHeldFailure(loadErrorFromThrown(err));
    }
  }, []);
  useEffect(() => {
    if (activeTab !== 'rings' || rings.length === 0) return;
    setHeldByRing(null);
    setHeldFailure(null);
    void fetchHeldCounts();
    return () => { heldReadSeq.current++; };
  }, [activeTab, rings, fetchHeldCounts]);
  const ringRows = useMemo(
    // A disabled ring is left out of the answer: it holds nothing.
    () => heldByRing === null
      ? rings
      : rings.map((ring) => ({ ...ring, heldIndefinitely: heldByRing[ring.id] ?? { patchCount: 0, deviceCount: 0 } })),
    [rings, heldByRing]
  );

  const previewHeld = useCallback(async (ringId: string, values: UpdateRingFormValues): Promise<RingHeldCount> => {
    // runaction-exempt: read-only count for unsaved ring settings; changes nothing
    const response = await fetchWithAuth(`/update-rings/${ringId}/held-indefinitely/preview`, {
      method: 'POST',
      body: JSON.stringify({
        deferralDays: values.deferralDays,
        autoApprove: values.autoApprove,
        categoryRules: values.categoryRules,
        appRules: values.appRules,
        featureUpdates: values.featureUpdates,
      }),
    });
    const held = (await readBody<{ data?: Partial<RingHeldCount> } | null>(response))?.data;
    if (typeof held?.patchCount !== 'number' || typeof held.deviceCount !== 'number') {
      throw new Error('held patches preview: malformed response');
    }
    return { patchCount: held.patchCount, deviceCount: held.deviceCount };
  }, []);

  // One list for each ring, and one for the patches a ring holds; both routes take the same view.
  // Its numbers count the header's organization, which can settle after the first read.
  const patchesUrl = selectedRingId
    ? `/update-rings/${selectedRingId}/patches?view=catalog${heldOnly ? '&held=indefinitely' : ''}`
    : '/patches?view=catalog';
  const catalog = usePatchCatalog({
    listUrl: patchesUrl,
    scope: JSON.stringify([currentOrgId, patchesUrl]),
    view: listView,
    active: activeTab === 'patches',
  });
  const { patches, reload: reloadPatches, decide } = catalog;

  useEffect(() => {
    fetchRings();
  }, [fetchRings]);

  // One for each time a list is chosen, so that a ring that was left and chosen
  // again is not taken for the list that work was started in.
  const [chosen, setChosen] = useState({ url: patchesUrl, turn: 0 });
  if (chosen.url !== patchesUrl) setChosen({ url: patchesUrl, turn: chosen.turn + 1 });
  const { turn } = chosen;
  const listTurn = useRef(turn);
  listTurn.current = turn;

  // A review is about a patch in the ring it was opened in.
  useEffect(() => {
    setModalOpen(false);
    setSelectedPatch(null);
  }, [patchesUrl]);

  // The patches “Choose devices to patch” was pressed on, and the ring they are approved in (null: for the whole partner).
  const [installChoice, setInstallChoice] = useState<{ ringId: string | null; patches: TickedPatch[] }>({ ringId: null, patches: [] });

  // ---- Handlers ----

  /** Shows a decision made in the list on screen, or in one that was left since; either way the rows are read again. */
  const applyDecision = useCallback((decision: PatchDecision) => {
    // One that is not approved any more is not installed either.
    if (decision.change.approvalStatus !== 'approved') {
      setInstallChoice((prev) => ({ ...prev, patches: prev.patches.filter((patch) => !decision.ids.has(patch.id)) }));
    }
    // Decided in a list that was left: what it means in this one is for the server to say.
    if (listTurn.current === turn) decide(decision);
    else reloadPatches();
  }, [decide, reloadPatches, turn]);

  const handleReview = (patch: Patch) => {
    setSelectedPatch(patch);
    setModalInitialAction('approve');
    setModalOpen(true);
  };

  // Unapprove/decline an already-approved row (#5585) — same modal as Review,
  // opened straight into the 'decline' tab (which also offers "clear all ring
  // approvals").
  const handleUnapprove = (patch: Patch) => {
    setSelectedPatch(patch);
    setModalInitialAction('decline');
    setModalOpen(true);
  };

  const handleApprovalSubmit = async (patchId: string, action: PatchApprovalAction, _notes: string, deferUntil?: string) => {
    const nextStatus: PatchApprovalStatus =
      action === 'approve' ? 'approved' : action === 'decline' ? 'declined' : 'deferred';

    applyDecision({ ids: new Set([patchId]), change: { approvalStatus: nextStatus, deferUntil: deferUntil ?? null, approvedByRing: false } });
  };

  const showApproved = (ids: string[]) => {
    if (ids.length > 0) applyDecision({ ids: new Set(ids), change: { approvalStatus: 'approved' } });
  };
  /** `line`, which says how many, with their names: those of the page on screen are known. */
  const named = (line: string, ids: string[]) => namedLines([{
    line: line.replace(/\.$/, ''), names: patches.filter(({ id }) => ids.includes(id)).map(({ title }) => title), total: ids.length,
  }])[0]!;
  /** What the list says of a bulk decision that did not work for `left` patches, as one message. They stay ticked unless the list was left. */
  const partlyDone = (said: (string | undefined)[], left: number): Error => {
    const ticked = listTurn.current === turn ? t('patchesPage.errors.stillSelected', { count: left }) : undefined;
    return new Error([...said, ticked].flatMap((text) => (text ? [text.replace(/\.?$/, '.')] : [])).join(' '));
  };

  // NOTE: bulk-approve/decline and update-ring mutations intentionally use the inline bulkError
  // feedback pattern (aggregate/partial-success semantics + PatchList-owned error UI) rather than
  // runAction's per-call toast; what worked is reported once, in the same message as what did not. This is a deliberate, valid feedback pattern — not a silent failure.
  // See spec 2026-05-15-ws-a-action-feedback-design.md (targeted scope; sweeping migration is a non-goal).
  const handleBulkApprove = async (patchIds: string[]) => {
    // Partner/system users can approve partner-wide (the API derives the partner
    // from auth.partnerId) or ring-scoped (when selectedRingId is set). Org-scoped
    // users cannot manage approvals — those are governed at the partner level.
    if (!canManageRings) {
      throw new Error(t('patchesPage.errors.partnerLevel'));
    }
    if (approvalDisabledReason) throw new Error(approvalDisabledReason); // #14047/#14309: defence in depth, the controls are disabled
    // Submit in batches. The API applies approvals one awaited upsert at a time
    // (routes/patches/approvals.ts), so a single request for the whole
    // selection scales linearly with it — and "Select all N matching" can now
    // put thousands of ids behind one click. An edge-proxy timeout on such a
    // request would abandon a batch that had already partly committed, and the
    // route's audit entry is written after its loop, so those approvals would
    // land with no audit record. Batching bounds each request, gives each one
    // its own audit row, and keeps partial success attributable.
    const approvedIds: string[] = [];
    const failedIds: string[] = [];
    // Commit what earlier batches achieved, then report the abort — but don't
    // drop per-id rejections those batches already reported, or "40 of your
    // first 200 were refused" vanishes behind the generic abort message.
    const abortError = (message: string): Error => {
      // Without an answer it can still have been done: the rows are read again.
      if (approvedIds.length === 0) reloadPatches();
      showApproved(approvedIds);
      const why = failedIds.length > 0
        ? t('patchesPage.errors.approveAbortedWithFailures', { message, count: failedIds.length })
        : message;
      if (approvedIds.length === 0) return new Error(why);
      return partlyDone([t('patchesPage.toast.bulkApproved', { count: approvedIds.length }), why], patchIds.length - approvedIds.length);
    };
    for (let i = 0; i < patchIds.length; i += BULK_APPROVE_BATCH_SIZE) {
      const batch = patchIds.slice(i, i + BULK_APPROVE_BATCH_SIZE);
      let response: Response;
      try {
        // runaction-exempt: aggregate/partial-success — inline bulkError UI (see NOTE above)
        response = await fetchWithAuth('/patches/bulk-approve', {
          method: 'POST',
          body: JSON.stringify({
            patchIds: batch,
            ringId: selectedRingId ?? undefined
          })
        });
      } catch (err) {
        // The session is over and the page is on its way to /login.
        if (err instanceof Error && err.name === 'AuthSessionExpiredError') return;
        // No answer: this batch may have been applied or not.
        console.error('[patches] bulk approval got no answer', err);
        throw abortError(t('patchesPage.errors.approveUnknown'));
      }
      if (!response.ok) {
        if (response.status === 401) { void navigateTo('/login', { replace: true }); return; }
        // A gateway answered in place of the server: the batch may have been applied or not.
        if (isGatewayStatus(response.status)) throw abortError(t('patchesPage.errors.approveUnknown'));
        // A 403 carries the API's reason (e.g. partner org access is not "all");
        // show it instead of the generic failure so the user knows it is a permission gap.
        if (response.status === 403) {
          const denied = await response.json().catch(() => null) as { error?: unknown } | null;
          if (typeof denied?.error === 'string' && denied.error.length > 0) {
            throw abortError(denied.error);
          }
        }
        throw abortError(t('patchesPage.errors.approvePatches'));
      }
      const body = await response.json().catch(() => null) as {
        approved?: string[];
        failed?: string[];
      } | null;
      if (body === null || !Array.isArray(body.approved)) {
        // A 200 whose body we can't read is NOT evidence the approvals landed.
        // Optimistically flipping the rows to "approved" here would assert a
        // result we don't have; report it as indeterminate instead.
        throw abortError(t('patchesPage.errors.approveUnknown'));
      }
      approvedIds.push(...body.approved);
      if (Array.isArray(body.failed)) failedIds.push(...body.failed);
    }

    // The server named no patch at all: that is no evidence of an approval.
    if (approvedIds.length === 0 && failedIds.length === 0) {
      throw new Error(t('patchesPage.errors.approveUnknown'));
    }
    showApproved(approvedIds);
    const approved = approvedIds.length > 0 ? t('patchesPage.toast.bulkApproved', { count: approvedIds.length }) : undefined;
    if (failedIds.length > 0) {
      const failed = t(
        /* i18n-dynamic */ failedIds.length === 1
          ? 'patchesPage.errors.approveCountOne'
          : 'patchesPage.errors.approveCountMany',
        { count: failedIds.length }
      );
      throw partlyDone([approved, named(failed, failedIds)], failedIds.length);
    }
    if (approved) showToast({ type: 'success', message: approved });
  };

  // #8728: hostnames behind a row's outstanding device count, one page at a
  // time. fetchWithAuth adds the selected org as ?orgId=, so the names are
  // scoped exactly like the count on the list.
  const loadPatchDevices = useCallback<LoadPatchDevices>(async (patchId, page) => {
    const response = await fetchWithAuth(`/patches/${patchId}/devices?limit=50&page=${page}`);
    if (!response.ok) {
      if (response.status === 401) void navigateTo('/login', { replace: true });
      throw new Error(`Failed to load devices (${response.status})`);
    }
    const body = await response.json();
    return {
      devices: Array.isArray(body?.data) ? body.data : [],
      total: Number(body?.pagination?.total) || 0
    };
  }, []);

  const handleBulkDecline = async (patchIds: string[], scope: DeclineScope) => {
    // Same partner-level scope requirement as approve (see handleBulkApprove).
    if (!canManageRings) {
      throw new Error(t('patchesPage.errors.partnerLevel'));
    }
    if (approvalDisabledReason) throw new Error(approvalDisabledReason); // #14047/#14309: defence in depth, the controls are disabled
    // #5585: an approved patch can carry a blanket approval AND ring-specific
    // ones, and a scoped decline clears only the scope in view. The confirmation
    // says so and asks which of the two is meant.
    const failed: string[] = [];
    const done: string[] = [];
    // No answer: these may have been declined or not.
    const unknown: string[] = [];
    // A 403 carries the API's reason (partner org access is not "all"); keep it
    // so the user sees a permission gap rather than a generic failure count.
    let deniedReason: string | undefined;
    // Requests in a row that got no answer (network, timeout, a gateway in its
    // place). A refusal is an answer. After a few of them the server is out of reach, and each further
    // one would only wait for its timeout.
    let unanswered = 0;
    let sent = 0;
    for (const id of patchIds) {
      if (unanswered >= MAX_UNANSWERED_DECLINES) break;
      sent += 1;
      let response: Response;
      try {
        // runaction-exempt: aggregate/partial-success — inline bulkError UI (see NOTE above)
        response = await fetchWithAuth(`/patches/${id}/decline`, {
          method: 'POST',
          body: JSON.stringify(scope)
        });
      } catch (err) {
        // The session is over and the page is on its way to /login.
        if (err instanceof Error && err.name === 'AuthSessionExpiredError') return;
        // One lost request must not keep the rest from being sent.
        console.error(`[patches] declining ${id} got no answer`, err);
        unknown.push(id);
        unanswered += 1;
        continue;
      }
      if (isGatewayStatus(response.status)) {
        unknown.push(id);
        unanswered += 1;
        continue;
      }
      unanswered = 0;
      if (!response.ok) {
        if (response.status === 401) { void navigateTo('/login', { replace: true }); return; }
        if (response.status === 403 && deniedReason === undefined) {
          const denied = await response.json().catch(() => null) as { error?: unknown } | null;
          if (typeof denied?.error === 'string' && denied.error.length > 0) deniedReason = denied.error;
        }
        failed.push(id);
        continue;
      }
      // Clearing all rings answers 200 with success:false when some ring was not cleared.
      const answer = await response.json().catch(() => null) as { success?: unknown } | null;
      if (answer?.success === false) failed.push(id);
      else done.push(id);
    }
    const declined = done.length;
    const notSent = patchIds.length - sent;
    // An unanswered decline may have worked: its row shows what the server has now.
    applyDecision({ ids: new Set(done), change: { approvalStatus: 'declined', deferUntil: null, approvedByRing: false } });
    if (failed.length > 0 || unknown.length > 0) {
      const parts = [named(t('patchesPage.errors.declineResult', { declined, failed: failed.length }), failed)];
      if (unknown.length > 0) parts.push(named(t('patchesPage.errors.declineNotKnown', { unknown: unknown.length }), unknown));
      if (notSent > 0) parts.push(t('patchesPage.errors.declineStopped', { notSent }));
      if (deniedReason !== undefined) parts.push(deniedReason);
      throw partlyDone(parts, patchIds.length - declined);
    }
    showToast({ type: 'success', message: t('patchesPage.toast.bulkDeclined', { count: declined }) });
  };

  // Gather device IDs across all pages, then surface a scope-naming confirmation
  // before POSTing /patches/scan. The pagination pass is read-only GETs so it
  // is safe to run before the user confirms.
  const handleScan = async () => {
    setScanLoading(true);
    try {
      const ids = new Set<string>();
      // Collect the distinct orgIds reported by the device payloads so the
      // confirmation message names the action's TRUE targets, not the shell
      // selection (currentOrgId is stale on the global /patches route).
      const seenOrgIds = new Set<string>();
      let page = 1;
      let totalPages = 1;

      while (page <= totalPages) {
        const devResponse = await fetchWithAuth(`/devices?limit=${DEVICE_SCAN_PAGE_LIMIT}&page=${page}`);
        if (!devResponse.ok) {
          if (devResponse.status === 401) { void navigateTo('/login', { replace: true }); return; }
          throw new Error(`devices for the scan: ${devResponse.status}`);
        }

        const devBody = await devResponse.json();
        const devices = asList(devBody, 'devices', 'items');
        for (const device of Array.isArray(devices) ? devices : []) {
          const rawDevice = device && typeof device === 'object' ? device as Record<string, unknown> : null;
          const rawId = rawDevice?.id ?? rawDevice?.deviceId;
          const id = rawId ? String(rawId) : '';
          if (id) {
            ids.add(id);
            const rawOrgId = rawDevice?.orgId ?? rawDevice?.org_id;
            if (rawOrgId) seenOrgIds.add(String(rawOrgId));
          }
        }

        const total = Number(devBody?.pagination?.total ?? ids.size);
        totalPages = total > 0 ? Math.ceil(total / DEVICE_SCAN_PAGE_LIMIT) : page;
        page += 1;
      }

      const deviceIds = [...ids];
      if (deviceIds.length === 0) {
        showToast({ type: 'error', message: t('patchesPage.errors.noDevicesForScan') });
        return;
      }

      // Derive org names from the actual device payloads so the confirmation
      // always names the true scope. Map known orgIds to store names; if an
      // orgId has no match (e.g. store not yet loaded) we still count it so
      // scopeConfirmMessage falls through to "across N organizations (...)".
      const orgNamesFromDevices: string[] = [];
      for (const oid of seenOrgIds) {
        const org = organizations.find(o => o.id === oid);
        orgNamesFromDevices.push(org ? org.name : oid);
      }
      // If the device API didn't expose orgId fields at all (older API), fall
      // back to listing all accessible orgs — still better than a stale single org.
      const orgNames = orgNamesFromDevices.length > 0
        ? orgNamesFromDevices
        : organizations.map(o => o.name);

      setPendingScan({ deviceIds, orgNames });
    } catch (err) {
      // The devices could not be read. What was thrown is no text for the user: it is always English.
      console.error('[patches] the devices for the scan could not be read', err);
      showToast({ type: 'error', message: t('patchesPage.errors.loadDevicesForScan') });
    } finally {
      setScanLoading(false);
    }
  };

  const executeScan = async (deviceIds: string[]) => {
    setPendingScan(null);
    setScanLoading(true);
    try {
      const outcome = await queuePatchScan(deviceIds, t);
      if (outcome !== 'queued') return;
      reloadPatches();
    } catch (err) {
      // The scan call above surfaces its own outcome and never throws; a 401
      // from the scan POST already redirected and returned before reaching here.
      console.error('[patches] the scan failed', err);
      showToast({ type: 'error', message: t('patchesPage.scan.failedFallback') });
    } finally {
      setScanLoading(false);
    }
  };

  const saveRing = async (ring: UpdateRingItem | null, values: UpdateRingFormValues): Promise<boolean> => {
    const isEditing = ring !== null;
    // Rings are partner-scoped: only partner/system users can create/edit them.
    // The UI already hides the rings tab and disables New Ring for org users, but
    // guard here too in case the form is somehow reachable.
    if (!canManageRings || partnerWideDenied) {
      showToast({ message: canManageRings ? RINGS_ACCESS_HINT : RING_SCOPE_HINT, type: 'error' });
      return false;
    }
    try {
      const url = isEditing ? `/update-rings/${ring.id}` : '/update-rings';
      await runAction({
        request: () =>
          fetchWithAuth(url, {
            method: isEditing ? 'PATCH' : 'POST',
            body: JSON.stringify({
              name: values.name,
              description: values.description,
              ringOrder: values.ringOrder,
              deferralDays: values.deferralDays,
              deadlineDays: values.deadlineDays,
              gracePeriodHours: values.gracePeriodHours,
              autoApprove: values.autoApprove,
              categoryRules: values.categoryRules,
              appRules: values.appRules,
              featureUpdates: values.featureUpdates,
              holdFailingVersions: values.holdFailingVersions,
              restorePreviousOnMissing: values.restorePreviousOnMissing,
            }),
          }),
        errorFallback: isEditing ? t('patchesPage.errors.updateRing') : t('patchesPage.errors.createRing'),
        successMessage: isEditing ? t('patchesPage.toast.ringSaved') : t('patchesPage.toast.ringCreatedNoPolicy'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
    } catch (err) {
      // runAction already toasted (and 401 already redirected). The form stays open.
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: isEditing ? t('patchesPage.errors.updateRing') : t('patchesPage.errors.createRing') });
      }
      return false;
    }
    // Not waited for: the ring is saved, whatever comes of this.
    void fetchRings();
    return true;
  };

  const executeRingDelete = async (ring: UpdateRingItem) => {
    try {
      await runAction({
        request: () => fetchWithAuth(`/update-rings/${ring.id}`, { method: 'DELETE' }),
        errorFallback: t('patchesPage.errors.deleteRing'),
        successMessage: t('patchesPage.toast.ringDeleted'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      // Otherwise the page keeps reading and deciding for a ring that is gone.
      setHashRingId((current) => (current === ring.id ? null : current));
      await fetchRings();
    } catch (err) {
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('patchesPage.errors.deleteRing') });
    }
  };

  const openRingEditor = (target: string) => {
    window.location.hash = withRingEditor(target, window.location.hash);
    seedRouterHistoryState();
  };

  // In place of the editor's entry: Back must not open the form that was just saved.
  const closeSavedRing = () => {
    writeHash(withPatchesTab(window.location.hash, 'rings', null));
    setRingEditorTarget(null);
  };

  // #8909: a deleted ring strands every config policy linked to it (patching is
  // held until another ring is chosen). Ask the API who is affected BEFORE the
  // destructive call, then always confirm by name: even an unlinked ring carries
  // its whole approval rule set and a delete has no undo.
  const handleRingDelete = async (ring: UpdateRingItem) => {
    if (partnerWideDenied) return; // #14047: defence in depth, the controls are disabled
    let linked: LinkedPolicy[];
    try {
      const response = await fetchWithAuth(`/update-rings/${ring.id}/linked-policies`);
      if (response.status === 401) { void navigateTo('/login', { replace: true }); return; }
      if (!response.ok) throw new Error(`linked-policies ${response.status}`);
      const body = await response.json();
      if (!Array.isArray(body?.linkedPolicies)) throw new Error('linked-policies: malformed response');
      linked = body.linkedPolicies;
    } catch {
      // Fail closed: without the linked-policy list we cannot warn, so do not delete.
      showToast({ message: t('patchesPage.errors.checkRingLinks'), type: 'error' });
      return;
    }
    setPendingRingDelete({ ring, linked });
  };

  const confirmRingDelete = async () => {
    if (!pendingRingDelete) return;
    const { ring } = pendingRingDelete;
    setRingDeleting(true);
    try {
      await executeRingDelete(ring);
    } finally {
      setRingDeleting(false);
      setPendingRingDelete(null);
    }
  };

  // "Choose devices to patch" on approved patches: installing happens on the Compliance tab
  // (select devices → Install), so go there and keep the chosen patches in view.
  // Nothing has been installed yet, hence the neutral toast.
  const handleDeploy = useCallback((chosen: TickedPatch[]) => {
    if (chosen.length === 0) return;
    setInstallChoice({ ringId: selectedRingId, patches: chosen });
    setActiveTab('compliance');
    showToast({
      message: t('patchesPage.toast.chooseDevicesForInstall'),
      type: 'info',
    });
  }, [setActiveTab, selectedRingId, t]);
  // What is approved in one ring, or for the whole partner, can be declined in another ring.
  const chosenForInstall = useMemo(() => {
    if (installChoice.ringId !== selectedRingId) return [];
    const current = new Map<string, TickedPatch>(patches.map((patch) => [patch.id, patch]));
    return installChoice.patches
      .map((patch) => current.get(patch.id) ?? patch)
      .filter((patch) => patch.approvalStatus === 'approved');
  }, [installChoice, patches, selectedRingId]);

  // The open patch can leave the page, by a decision or another page of rows; its details
  // stay. Another ring, or organization, can say something else of it: that one is read anew.
  const detailsOf = JSON.stringify([currentOrgId, selectedRingId]);
  const openedPatch = useRef<{ of: string; patch: Patch } | null>(null);
  const openedRow = detailsPatchId === null ? undefined : patches.find((patch) => patch.id === detailsPatchId);
  if (openedRow) openedPatch.current = { of: detailsOf, patch: openedRow };
  else if (openedPatch.current?.of !== detailsOf || openedPatch.current.patch.id !== detailsPatchId) openedPatch.current = null;

  // ---- Derived ----

  if (activeTab === 'rings' && ringEditorTarget !== null) {
    return (
      <RingEditor
        key={ringEditorTarget}
        target={ringEditorTarget}
        rings={rings}
        loading={ringsLoading}
        failure={ringsFailure}
        onRetry={fetchRings}
        mayEdit={permissions === undefined ? undefined : canWriteRings && !partnerWideDenied}
        deniedReason={partnerWideDenied ? RINGS_ACCESS_HINT : undefined}
        onSave={saveRing}
        onSaved={closeSavedRing}
        previewHeld={previewHeld}
      />
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader title={t('patchesPage.title')} description={t('patchesPage.description')} actions={
        <>
          {canScan && (activeTab === 'compliance' || activeTab === 'patches') && (
            <button
              type="button"
              onClick={handleScan}
              disabled={scanLoading}
              data-testid="patch-run-scan"
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              {scanLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              {scanLoading ? t('patchesPage.actions.scanning') : t('patchesPage.actions.runScan')}
            </button>
          )}
          {activeTab === 'rings' && canWriteRings && (
            <button
              type="button"
              onClick={() => openRingEditor(NEW_RING)}
              disabled={!canManageRings || partnerWideDenied}
              title={!canManageRings ? RING_SCOPE_HINT : partnerWideDenied ? RINGS_ACCESS_HINT : undefined}
              data-testid="patch-new-ring"
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-4 w-4" />
              {t('patchesPage.actions.newRing')}
            </button>
          )}
        </>
      } />

      <OverflowTabs tabs={tabs} activeTab={activeTab} onTabChange={(id) => setActiveTab(id as TabKey)} testIdPrefix={TAB_PREFIX} mobileMode="scroll" ariaLabel={t('patchesPage.title')} />

      <div role="tabpanel" id={overflowPanelId(activeTab, TAB_PREFIX)} aria-labelledby={overflowTabId(activeTab, TAB_PREFIX)} className="space-y-6">
      {/* Ring selector — visible on Patches & Compliance tabs */}
      {(activeTab === 'patches' || activeTab === 'compliance') && (
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <RingSelector
            rings={ringSelectorItems}
            selectedRingId={selectedRingId}
            onChange={selectRing}
            loading={ringsLoading}
            // The API refuses the rings to an organization user every time: for them "all rings" is the whole choice.
            failure={ringAccess === 'denied' ? null : ringsFailure}
            onRetry={fetchRings}
          />
        </div>
      )}

      {/* Update Rings tab */}
      {activeTab === 'rings' && (
        <div>
          {partnerWideDenied && (
            <div
              data-testid="rings-partner-wide-notice"
              className="mb-4 rounded-md border border-border bg-muted/40 px-4 py-2 text-sm text-muted-foreground"
            >
              {RINGS_ACCESS_HINT}
            </div>
          )}
          <StateRegion label={t('patchesPage.tabs.updateRings')} className="space-y-4">
          {ringsLoading && rings.length === 0 ? (
            <LoadingState layout="rows" label={t('patchesPage.loadingRings')} testId="update-rings-loading" />
          ) : ringsFailure && rings.length === 0 ? (
            <LoadErrorState
              error={ringsFailure}
              onRetry={() => void fetchRings()}
              title={t('patchesPage.errors.fetchRingsSentence')}
              testId="update-rings-failed"
            />
          ) : (
            <>
            {ringsFailure && (
              <ReadFailed
                variant="warning"
                message={t('patchList.errors.staleList', { message: t('patchesPage.errors.fetchRingsSentence') })}
                onRetry={fetchRings}
                testId="update-rings-stale"
              />
            )}
            {heldFailure?.kind === 'forbidden' ? (
              <p role="alert" className="text-sm text-muted-foreground" data-testid="update-rings-held-denied">
                {t('updateRingList.heldIndefinitelyFailed')} {t('common:shared.accessDenied.message')}
              </p>
            ) : heldFailure ? (
              <ReadFailed
                variant="warning"
                message={t('updateRingList.heldIndefinitelyFailed')}
                onRetry={fetchHeldCounts}
                testId="update-rings-held-failed"
              />
            ) : null}
            <UpdateRingList
              rings={ringRows}
              onEdit={canWriteRings ? (ring) => openRingEditor(ring.id) : undefined}
              onDelete={canWriteRings ? handleRingDelete : undefined}
              manageDisabledReason={partnerWideDenied ? RINGS_ACCESS_HINT : undefined}
              onSelect={(ring) => {
                setHashRingId(ring.id);
                hashRingRef.current = ring.id; // the tab writes it into the hash now
                setActiveTab('patches');
              }}
            />
            </>
          )}
          </StateRegion>
        </div>
      )}

      {/* Patches tab */}
      {activeTab === 'patches' && (
        <>
          {approvalScopeDenied && (
            <div
              data-testid="patches-partner-level-notice"
              className="mt-4 rounded-md border border-border bg-muted/40 px-4 py-2 text-sm text-muted-foreground"
            >
              {PARTNER_LEVEL_HINT}
            </div>
          )}
          {partnerWideDenied && (
            <div
              data-testid="patches-partner-wide-notice"
              className="mt-4 rounded-md border border-border bg-muted/40 px-4 py-2 text-sm text-muted-foreground"
            >
              {APPROVALS_ACCESS_HINT}
            </div>
          )}
          {!approvalScopeDenied && !partnerWideDenied && approvalPermissionDenied && (
            <div
              data-testid="patches-approval-permission-notice"
              className="mt-4 rounded-md border border-border bg-muted/40 px-4 py-2 text-sm text-muted-foreground"
            >
              {APPROVALS_PERMISSION_HINT}
            </div>
          )}
          {heldOnly && (
            <div
              data-testid="patches-held-notice"
              className="mt-4 rounded-md border border-border bg-muted/40 px-4 py-2 text-sm text-muted-foreground"
            >
              {t('patchesPage.heldNotice.message')}
            </div>
          )}
          {/* An empty ring has no device reports of its own, so device-derived
              severity reads Unrated until devices are assigned (#9930). */}
          {selectedRingId && rings.find((r) => r.id === selectedRingId)?.deviceCount === 0 && (
            <div
              data-testid="patches-empty-ring-notice"
              className="mt-4 rounded-md border border-border bg-muted/40 px-4 py-2 text-sm text-muted-foreground"
            >
              {t('patchesPage.emptyRingSeverityNotice')}
              {rings.find((r) => r.id === selectedRingId)?.usedByPolicy === false && <RingWithoutPolicyNote className="mt-1" />}
            </div>
          )}
          <PatchList
            catalog={catalog}
            view={listView}
            hostFilter={heldOnly ? { label: t('patchFilters.held'), testId: 'patches-held-chip', clear: clearHeldFilter } : undefined}
            onScan={canScan ? () => void handleScan() : undefined}
            scanning={scanLoading}
            onReview={handleReview}
            onView={openPatchDetails}
            // It leads to POST /patches/install, which requires devices.execute as well.
            onDeploy={can('devices', 'execute') ? handleDeploy : undefined}
            onUnapprove={handleUnapprove}
            onBulkApprove={handleBulkApprove}
            onBulkDecline={handleBulkDecline}
            ring={selectedRingId ? { id: selectedRingId, name: rings.find(r => r.id === selectedRingId)?.name ?? null } : null}
            approvalDisabledReason={approvalDisabledReason}
            loadPatchDevices={loadPatchDevices}
          />
        </>
      )}

      {/* Compliance tab — merged device view with summary */}
      {activeTab === 'compliance' && (
        <>
          {chosenForInstall.length > 0 && (
            <PatchInstallChoice
              patches={chosenForInstall}
              loadDevices={loadPatchDevices}
              onDismiss={() => setInstallChoice({ ringId: null, patches: [] })}
            />
          )}
          <PatchComplianceDeviceList
            ringId={selectedRingId}
            onOpenJob={openJob}
            chosenPatchTitles={titlesApart(t, chosenForInstall)}
          />
        </>
      )}

      {/* Vendor updates tab: the fleet view of each maker's own update tool (#11074) */}
      {activeTab === 'vendor-updates' && vendorUpdatesEnabled && <VendorUpdatesView />}

      {/* Jobs tab — read-only list of patch_jobs (policy/ring/AI/API-created), #2606 */}
      {activeTab === 'jobs' && <PatchJobsList onSelectJob={openJob} />}
      {/* Missing apps tab: devices with an app missing after an update (#14129) */}
      {activeTab === 'missing-apps' && <MissingAppsTab />}

      {activeTab === 'held-versions' && <HeldVersionsTab />}
      </div>
      {selectedJobId && <PatchJobDetail jobId={selectedJobId} onClose={() => openJob(null)} />}

      {/* Read-only patch details (#9544) */}
      {activeTab === 'patches' && (
        <PatchDetailsDrawer
          patchId={detailsPatchId}
          patch={openedPatch.current?.patch ?? null}
          rings={rings}
          ringsLoading={ringsLoading}
          ringsFailure={ringsFailure}
          onRetryRings={fetchRings}
          onClose={closePatchDetails}
        />
      )}

      {/* Approval modal — passes ringId and org context for confirmation */}
      <PatchApprovalModal
        open={modalOpen}
        patch={selectedPatch}
        ringId={selectedRingId}
        ringName={selectedRingId ? (rings.find(r => r.id === selectedRingId)?.name ?? null) : null}
        ringDeviceCount={selectedRingId ? (rings.find(r => r.id === selectedRingId)?.deviceCount ?? null) : null}
        initialAction={modalInitialAction}
        partnerWideDeniedReason={canManageRings ? approvalDisabledReason : undefined}
        onClose={() => {
          setModalOpen(false);
          setSelectedPatch(null);
        }}
        onSubmit={handleApprovalSubmit}
      />

      {/* Ring delete confirmation — names the ring and lists any linked config policies (#8909) */}
      <ConfirmDialog
        open={pendingRingDelete !== null}
        onClose={() => { if (!ringDeleting) setPendingRingDelete(null); }}
        onConfirm={() => void confirmRingDelete()}
        title={t('patchesPage.ringDelete.title', { name: pendingRingDelete?.ring.name ?? '' })}
        message={
          pendingRingDelete
            ? t(
                /* i18n-dynamic */ pendingRingDelete.linked.length === 0
                  ? 'patchesPage.ringDelete.messageNone'
                  : pendingRingDelete.linked.length === 1
                    ? 'patchesPage.ringDelete.messageOne'
                    : 'patchesPage.ringDelete.messageMany',
                { count: pendingRingDelete.linked.length }
              )
            : ''
        }
        confirmLabel={t('patchesPage.ringDelete.confirm')}
        variant="destructive"
        isLoading={ringDeleting}
        confirmTestId="confirm-delete-ring"
      >
        {pendingRingDelete && pendingRingDelete.linked.length > 0 && (
          <ul className="mt-3 max-h-48 list-disc space-y-1 overflow-y-auto pl-5 text-sm">
            {pendingRingDelete.linked.map((p) => (
              <li key={p.id}>{p.name}</li>
            ))}
          </ul>
        )}
      </ConfirmDialog>

      {/* Scan confirmation — names the scope before POSTing /patches/scan */}
      <ConfirmDialog
        open={pendingScan !== null}
        onClose={() => setPendingScan(null)}
        onConfirm={() => { if (pendingScan) void executeScan(pendingScan.deviceIds); }}
        title={t('patchesPage.scan.confirmTitle')}
        message={
          pendingScan
            ? pendingScan.orgNames.length <= 1
              ? t(
                  /* i18n-dynamic */ pendingScan.deviceIds.length === 1
                    ? 'patchesPage.scan.confirmMessageOne'
                    : 'patchesPage.scan.confirmMessageMany',
                  {
                    count: pendingScan.deviceIds.length,
                    org: pendingScan.orgNames[0] ?? t('patchesPage.scan.selectedOrganization'),
                  }
                )
              : t('patchesPage.scan.confirmMessageMultiOrg', {
                  count: pendingScan.deviceIds.length,
                  orgCount: pendingScan.orgNames.length,
                  orgNames: pendingScan.orgNames.join(', '),
                })
            : ''
        }
        confirmLabel={t('patchesPage.actions.scan')}
        variant="warning"
        isLoading={scanLoading}
        confirmTestId="confirm-fleet-action"
      />
    </div>
  );
}
