import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { admissionReasonsSummary } from '../scripts/admissionReason';
import { useEventStream } from '../../hooks/useEventStream';
import { List, Grid, Plus, ChevronDown, RefreshCw, Upload } from 'lucide-react';
import { showToast } from '../shared/Toast';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { usePermissions } from '@/lib/permissions';
import { DEVICE_BULK_ACTIONS, DEVICE_STANDARD_BULK_ACTION_IDS } from '@breeze/shared';
import { type Device } from './deviceTypes';
import DeviceCard from './DeviceCard';
import ScriptPickerModal, { type Script, type ScriptRunAsSelection } from './ScriptPickerModal';
import SendMessageDialog from '../endpointMessages/SendMessageDialog';
import RemoveDeviceDialog from './RemoveDeviceDialog';
import { BulkPurgeDialog } from './BulkPurgeDialog';
import AddDeviceModal from './AddDeviceModal';
import ManualAssetModal from './ManualAssetModal';
import AddNetworkAssetModal from './AddNetworkAssetModal';
import RmmCustomFieldImport from './RmmCustomFieldImport';
import LinkVmHostModal from './LinkVmHostModal';
import { addToLinkGroupInit, deviceLabel, MAX_LINK_GROUP_ADD_PER_REQUEST, planLinkSelection, type LinkGroupKind, type LinkSelectionPlan } from './linkGroupSelection';
import { useOrgIdFromHash } from './orgHash';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { runAction, ActionError } from '../../lib/runAction';
import { fetchAllSites } from '@/lib/fetchAllSites';
import { useOrgStore } from '../../stores/orgStore';
import { orgScopeKey as orgScopeKeyOf, useOrgScope, type OrgScopeState } from '@/hooks/useOrgScope';
import { OrgLoadFailedState } from '../shared/OrgLoadFailedState';
import { sendDeviceCommand, sendBulkCommand, executeScript, exitMaintenanceMode, decommissionDevice, bulkDecommissionDevices, requestWakeCommand, requestBulkWakeCommand, type WakeResponse, type BulkWakeSummary, summarizeBulkWakeFailures, summarizeBulkCommandFailures, watchWakeOutcome, wakeFriendlyErrorMessage, linkDevicesMultiboot, linkDevicesVmHost, bulkRestoreDevices, startBulkPurge, fetchPurgeRun, PURGE_POLL_INTERVAL_MS } from '../../services/deviceActions';
import type { BulkMaintenanceResponse, RestartBitLockerOptions } from '../../services/deviceActions';
import RestartBitLockerChoiceBox from './RestartBitLockerChoiceBox';
import { isRestartAction, isWindowsOs, restartBitLockerAnswer, restartBitLockerOptions, restartReachesWindows } from './restartBitLockerChoice';
import MaintenanceModeDialog from './MaintenanceModeDialog';
import { isInMaintenance } from '../../lib/maintenanceResource';
import { navigateTo } from '@/lib/navigation';
import { useHashState } from '@/lib/useHashState';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { useFeatureAvailable } from '@/lib/featureMaturity';
import type { DeviceRow } from '@/lib/deviceList/types';
import type { DeviceListContext } from '@/lib/deviceList/deviceListClient';
import {
  DeviceListView,
  type DeviceListViewProps,
  type DeviceLiveEvent,
  type DeviceLiveSource,
  type DeviceMatchingHandler,
  type DeviceRowsHandler,
} from './list/DeviceListView';
import { ActionMenu } from '../shared/ActionMenu';
import { useCollapseLinkedProfilesItem } from './list/collapseLinkedProfilesItem';
import { DEVICES_DIALOG_TOKENS, dialogInHash, dialogSiteInHash, setDevicesDialogHash } from './devicesDialogHash';
import { gatingActionId, type DeviceActionId } from './list/deviceActions';
import { deviceRowToLegacyDevice } from './list/deviceRowToLegacyDevice';
import { fetchManualAssetForEdit } from './list/manualAssetForEdit';
import ProgressBar from '../shared/ProgressBar';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import ForcePermanentDeleteDialog, { permanentDeleteRequest, uninstallNotConfirmedState, type UninstallState } from './ForcePermanentDeleteDialog';
import { scopeConfirmMessage } from '@/lib/scopeConfirmMessage';
import { BULK_GROUP_MEMBERSHIP_CAP, BULK_SITE_MOVE_CAP, CONFIRM_REQUIRED_BULK_COMMANDS, DECOMMISSION_BLOCKED_BULK_ACTIONS, QUEUEING_BULK_COMMANDS, bulkGroupMembershipBlock, bulkMoveSiteAgents, bulkMoveSiteBlock, isCommandQueueable } from './bulkActionGating';
import {
  LOCK_OFFLINE_WAIT_MINUTES,
  lockSkipCountsFromResult,
  lockSkipReasons,
  lockSkipTotal,
  partitionLockTargets,
} from './lockEligibility';
import ChangeSiteModal from './ChangeSiteModal';
import { useDeviceConnect } from '../remote/useDeviceConnect';
import BulkGroupMembershipDialog, { type BulkGroupMembershipMode } from './BulkGroupMembershipDialog';
import { summarizeBulkSiteMove, type BulkSiteMoveFailureOutcome, type BulkSiteMoveResponse } from './bulkSiteMove';
import { asList } from '@/lib/asList';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

type ViewMode = 'list' | 'grid';

// Grid view is kept in the hash as `view=grid` (absent: list), beside the
// list's keys and a dialog token, so it survives a reload (#14316). A key/value
// pair, not a bare token, so the hash grammar never reads it as a tab.
const VIEW_HASH_KEY = 'view';

function viewModeInHash(hash: string): ViewMode {
  return parseHashGrammar(hash, DEVICES_DIALOG_TOKENS).params[VIEW_HASH_KEY]?.[0] === 'grid' ? 'grid' : 'list';
}

type Org = {
  id: string;
  name: string;
};

type Site = {
  id: string;
  name: string;
  /** Present on every `/orgs/sites` row; declared so the manual-asset modal
   *  (#4622 W04) can filter to the selected org's sites. */
  orgId?: string;
};

type DeviceGroup = {
  id: string;
  name: string;
  orgId?: string | null;
  type: 'static' | 'dynamic';
  deviceCount: number;
  deviceIds?: string[];
};

// Compact, bounded summary of which devices failed in a per-item bulk loop, so
// a 50-device batch with failures yields one readable toast (not 50 toasts or
// an opaque "some failed"). Caps the named list to avoid an unbounded string.
function summarizeFailedDevices(names: string[]): string {
  const shown = names.slice(0, 3);
  const rest = names.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ');
}

// #3698: destructive single-device actions, confirm-gated to match the device
// detail page. `lock` is deliberately NOT here: it is reversible and does not
// disconnect the machine, which is where DeviceActions.tsx draws the same line.
// `restore` fails the same test and then some: it UNDOES a decommission, so
// gating it would put a dialog in front of the recovery path.
//
// #4009: `decommission` belongs here and was missed by #3698. The dialog copy
// it needs (deviceActions.confirm.decommission.*) already shipped for the
// detail page, which has always gated it; only the list and grid kebabs fired
// it on a single click. A kebab in a dense row/card grid is easier to hit by
// accident than the detail page's own button, so it was the wrong one to leave
// ungated.
// Module scope — these are constant, so there is no reason to rebuild them on
// every render.
//
// #5023: `permanent-delete` belongs here for a stronger reason than any of the
// others. Bulk purge has always made the operator type the device count
// (BulkPurgeDialog), while the single row/card kebab fired the same
// irreversible operation on one click — and unlike `decommission` there is no
// Restore afterwards. The 5s undo toast is not a substitute for a gate: it
// starts a countdown the operator has to NOTICE to stop.
const CONFIRM_REQUIRED_ACTIONS = new Set(['reboot', 'reboot_safe_mode', 'shutdown', 'decommission', 'permanent-delete', 'delete-manual']);

// ConfirmDialog encodes severity by SHAPE as well as colour (stop-octagon vs
// caution-triangle), so the grading has to match the detail page rather than
// drift from it: DeviceActions.tsx marks shutdown and decommission
// `destructive` and every other confirm `warning`. A manual-asset delete
// (#4622 W04) is a hard delete with no undo, so it's graded the same as
// permanent-delete.
const DESTRUCTIVE_CONFIRM_ACTIONS = new Set(['shutdown', 'decommission', 'permanent-delete', 'delete-manual']);

// The command name is snake_case / kebab-case; the locale keys are camelCase.
const CONFIRM_KEY_OVERRIDES: Record<string, string> = {
  reboot_safe_mode: 'rebootSafeMode',
  'permanent-delete': 'permanentDelete',
  'delete-manual': 'deleteManual',
};
const confirmKeyFor = (action: string): string => CONFIRM_KEY_OVERRIDES[action] ?? action;

/**
 * The Devices page's "Add" control (#4622 W04). What was a single "Install
 * agent" button (opens AddDeviceModal — enrollment, creates no row) is now a
 * split menu: *Install agent…* (unchanged) and *Add asset manually…* (new,
 * opens ManualAssetModal). Used in both the header and the empty-state
 * duplicate so the two never drift.
 *
 * The THIRD item — *Add network asset…* (#5213 W02, hand-entered
 * discovered_assets rows, opens AddNetworkAssetModal) — landed on `main` in
 * parallel as its own inline split menu; this merge folds it into this shared
 * component so there is exactly ONE Add control on the page, and so the two
 * instances no longer share a single open/closed flag (main's did, which made
 * the header and empty-state menus open together).
 */
function AddAssetMenu({
  onInstallAgent,
  onAddManualAsset,
  onAddNetworkAsset,
  variant,
  menuAlignment,
  testIdPrefix,
}: {
  onInstallAgent: () => void;
  onAddManualAsset: () => void;
  onAddNetworkAsset: () => void;
  variant: 'primary' | 'secondary';
  menuAlignment: 'left' | 'right';
  /** Distinguishes the header instance from the empty-state duplicate for testids. */
  testIdPrefix: string;
}) {
  const { t } = useTranslation('devices');
  // Installing an agent mints an enrollment key, which the API gates on
  // organizations:write. A role without it (Org Viewer, Partner Technician)
  // used to get the menu item, then "Permission denied" on every button in
  // the modal (#7217). UX only — the API still enforces the grant.
  const { can } = usePermissions();
  const canInstallAgent = can('organizations', 'write');
  // #14309: POST /devices/manual and POST /devices/network require devices:write.
  const canAddAsset = can('devices', 'write');
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!canInstallAgent && !canAddAsset) return null;

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        data-testid={`${testIdPrefix}-trigger`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={
          variant === 'primary'
            ? 'flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90'
            : 'flex items-center gap-2 rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted'
        }
      >
        <Plus className="h-4 w-4" />
        {t('devicesPage.addMenu.trigger')}
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
      {open && (
        <div
          role="menu"
          data-testid={testIdPrefix}
          className={`absolute ${menuAlignment === 'left' ? 'left-0' : 'right-0'} z-50 mt-1 w-56 rounded-md border bg-card shadow-lg`}
        >
          {canInstallAgent && (
            <button
              type="button"
              role="menuitem"
              data-testid={`${testIdPrefix}-install-agent`}
              onClick={() => {
                setOpen(false);
                onInstallAgent();
              }}
              className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-muted"
            >
              {t('devicesPage.addMenu.installAgent')}
            </button>
          )}
          {canAddAsset && (
          <>
          <button
            type="button"
            role="menuitem"
            data-testid={`${testIdPrefix}-add-manual-asset`}
            onClick={() => {
              setOpen(false);
              onAddManualAsset();
            }}
            className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-muted"
          >
            {t('devicesPage.addMenu.addManualAsset')}
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid={`${testIdPrefix}-network-asset`}
            onClick={() => {
              setOpen(false);
              onAddNetworkAsset();
            }}
            className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-muted"
          >
            {t('devicesPage.addMenu.addNetworkAsset')}
          </button>
          </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The Devices page. The list (`DeviceListView`, one page at a time from
 * POST /devices/query) is the only list since #13852 W3b.
 */
export default function DevicesPage() {
  // The server render knows no client state: nothing is drawn until mounted.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  if (!mounted) return null;
  return <DevicesPageContent />;
}

/**
 * One organization's devices inside another page (an organization record's
 * Devices tab, #14310), with this page's row and bulk actions, dialogs and
 * filter value pickers. The list, and the reads its pickers and dialogs make,
 * run in `orgId` whatever the organization switcher points at. The page's own
 * header and empty states are not drawn.
 */
export interface PinnedDeviceListProps {
  orgId: string;
  orgName: string;
  /** The host's list settings and empty state. */
  list: Pick<DeviceListViewProps, 'listId' | 'hashPrefix' | 'defaultColumns' | 'emptyState' | 'testId' | 'preset' | 'defaultClass'>;
}

/** The host's own list props, less those this page combines with its own (refresh, rows, denial). */
function hostedListProps(hosted: HostedDeviceListProps | undefined): Partial<DeviceListViewProps> {
  if (!hosted) return {};
  const { refreshKey: _refreshKey, onRowsLoaded: _onRowsLoaded, onAccessDenied: _onAccessDenied, ...own } = hosted.list;
  return own;
}

export function PinnedDeviceList(props: PinnedDeviceListProps) {
  return <DevicesPageContent pinned={props} />;
}

/**
 * Another page's own list of devices (Encryption, Firewall, Password policy,
 * Antivirus, OneDrive; #13852) with this page's bulk and row actions: the same
 * handlers, permission checks, confirmations, caps and result reporting as the
 * Devices list, and "all matching" resolved with the host's projection and
 * locked preset, so an action acts on exactly the rows the host shows. The list
 * runs in the host's `context`; this page's filter value pickers and dialogs
 * read for the organization switcher's scope, as on the Devices page. The
 * page's header, empty states, group review and event stream are not
 * drawn or opened.
 */
export interface HostedDeviceListProps {
  /** The host's list context (the switcher's scope). */
  context: DeviceListContext;
  /** The host's list: its settings, projection, preset, columns, filters and own actions. */
  list: Pick<
    DeviceListViewProps,
    | 'listId'
    | 'hashPrefix'
    | 'label'
    | 'preset'
    | 'agentOnly'
    | 'include'
    | 'extraColumns'
    | 'defaultColumns'
    | 'defaultSort'
    | 'filterFields'
    | 'quickFilters'
    | 'pageActions'
    | 'emptyState'
    | 'testId'
  > & {
    /** Bumped by the host's own refresh; the list also reads again after an action. */
    refreshKey?: number;
    onRowsLoaded?(rows: DeviceRow[]): void;
    onAccessDenied?(denied: boolean): void;
  };
  /**
   * After an action changed devices, when the list has been asked to read
   * again: the host reloads what it counts (its tiles).
   */
  onDevicesChanged?(): void;
}

export function HostedDeviceList(props: HostedDeviceListProps) {
  return <DevicesPageContent hosted={props} />;
}

interface DevicesPageContentProps {
  pinned?: PinnedDeviceListProps;
  hosted?: HostedDeviceListProps;
}

function DevicesPageContent({ pinned, hosted }: DevicesPageContentProps) {
  const { t } = useTranslation('devices');
  // #9036: the empty-org state offers "Install agent" only to a role that can
  // mint enrollment keys — the same UX gate as the Add menu item (#7217).
  const { can } = usePermissions();
  const connect = useDeviceConnect();
  // #14309: the asset adds and both custom-field import routes require
  // devices:write. UX only; the API enforces it. Also closes their dialogs
  // when a deep link (#add-manual-asset, #import-definitions, …) names one.
  const canWriteDevices = can('devices', 'write');
  // Org scope is shown by the top-bar switcher and, since #9035, as a muted
  // suffix in this page's heading (ContextScopeLine skips /devices). orgStoreOrgs
  // is still used to name orgs in the run-script confirm dialog.
  const { organizations: orgStoreOrgs } = useOrgStore();

  // #4147 — the list fetch carries no orgId of its own: fetchWithAuth injects
  // the org store's selection synchronously at call time. Logout wipes the
  // persisted `breeze-org` key, so on the FIRST load after a login the store is
  // empty and only resolves once the shell's OrgSwitcher finishes its async
  // fetchOrganizations. A fetch fired at mount therefore went out with no
  // orgId — the API reads that as "every accessible org" — and nothing ever
  // refetched, so the list stayed fleet-wide while the switcher pill showed a
  // single org. (Re-picking an org only "fixed" it because applyOrgSwitch
  // re-navigates — historically a full window.location.reload, now a soft
  // remount of the page island — by which point the org IS in the store.)
  //
  // So key the fetch on the RESOLVED scope rather than on mount: hold while the
  // context is still loading, then fetch — and refetch — whenever the scope
  // changes. Deliberately keyed, not merely gated: a gate alone would still
  // leave a resolved-later change unobserved.
  const ambientOrgScope = useOrgScope();
  // A pinned list (#14310) works in its own organization, whatever the switcher says.
  const pinnedOrgId = pinned?.orgId ?? null;
  const pinnedOrgName = pinned?.orgName ?? '';
  const orgScope: OrgScopeState = pinnedOrgId
    ? { ready: true, status: 'resolved', scope: 'org', orgId: pinnedOrgId, org: null, error: null }
    : ambientOrgScope;
  // Reads for the pinned list's pickers name its organization; none otherwise (the switcher's).
  const pinnedReadInit = useMemo(() => (pinnedOrgId ? { orgIdOverride: pinnedOrgId } : {}), [pinnedOrgId]);
  const switcherOrgId = useOrgStore((s) => s.currentOrgId);
  // Pinned or hosted, the list sits inside another page, which has its own header.
  const inHost = Boolean(pinned || hosted);
  // Read when an action has changed devices (refreshDevices), so it is the host's latest.
  const onHostDevicesChanged = useRef(hosted?.onDevicesChanged);
  onHostDevicesChanged.current = hosted?.onDevicesChanged;
  const orgScopeResolving = orgScope.status === 'loading';
  // 'error' gets its own render branch (see OrgLoadFailedState below) rather
  // than an unscoped fetch. 'empty' — list loaded, this partner genuinely has
  // zero orgs — is terminal and harmless: there is nothing to scope to, so it
  // fetches and settles instead of spinning.
  const orgContextFailed = orgScope.status === 'error';
  // The same key keys the toolbar's Groups menu (useMenuGroups).
  const orgScopeKey = orgScopeKeyOf(orgScope);

  const [devices, setDevices] = useState<Device[]>([]);
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  // Issue #5285: each visible org's effective agent-version target (pin or
  // promoted fallback), resolved once per page load — see the fetch below.
  // Absent until it resolves; DeviceList treats a missing entry as "not
  // resolved yet" and renders the column unchanged (no tint).
  const [effectiveAgentVersionByOrgId, setEffectiveAgentVersionByOrgId] =
    useState<Record<string, string | null>>({});
  const [deviceGroups, setDeviceGroups] = useState<DeviceGroup[]>([]);
  // A pinned or hosted list draws at once; its pickers fill in when their reads land.
  const [loading, setLoading] = useState(!pinnedOrgId && !hosted);
  // Inside another page the hash is the host's and there is no toggle: always the list.
  const [viewMode, setViewMode] = useHashState<ViewMode>('list', (h) => (inHost ? 'list' : viewModeInHash(h)));
  const chooseViewMode = (mode: ViewMode) => {
    setViewMode(mode);
    const next = writeHashKeys(window.location.hash, { [VIEW_HASH_KEY]: mode === 'grid' ? ['grid'] : null }, DEVICES_DIALOG_TOKENS);
    if (next !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + next);
  };
  // The new list (#13852) reads one page at a time from POST /devices/query.
  // The grid view draws the new list's page as cards.

  // Bumped to make the new list read again (header Refresh, after an action).
  const [listV2RefreshKey, setListV2RefreshKey] = useState(0);
  // The new list answered with a permission denial: the header drops its
  // actions, as the old list's AccessDenied page has none (#14049).
  const [listV2Denied, setListV2Denied] = useState(false);
  // Ids the server resolved for the last confirmed "all matching" action of the
  // new list: those devices may be on pages the list never showed, so they
  // count as listed for this page's handlers (canActOnDevices).
  const listV2MatchingIds = useRef<Set<string>>(new Set());
  const { available: compareAvailable } = useFeatureAvailable('device_compare');
  const [actionInProgress, setActionInProgress] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<{ current: number; total: number; label: string } | null>(null);
  // The three hash-seeded states below adopt the hash post-mount via
  // useHashState so the first client render matches the SSR markup (#2421).
  // Inside another page (pinned or hosted) the hash is the host's: no dialog
  // token opens a Devices page dialog there, and the hash is left as it is.
  const dialogTokenIn = (h: string) => (inHost ? null : dialogInHash(h));
  const [showAddDevice, setShowAddDevice] = useHashState<boolean>(false, (h) => (dialogTokenIn(h) === 'add-device' ? true : undefined));
  // `#add-device&site=<id>` (a site record's Add device) opens the dialog on that site.
  const [addDeviceSiteId] = useHashState<string | null>(null, (h) => (inHost ? null : dialogSiteInHash(h)));
  // Manual asset add/edit modal (#4622 W04). Add is hash-seeded like every
  // other modal on this page; editing an EXISTING asset carries the full row
  // (needed for the form fields) so it is plain component state, not hash —
  // the hash only needs to say "the add flow is open", never which asset.
  const [showAddManualAsset, setShowAddManualAsset] = useHashState<boolean>(false, (h) => (dialogTokenIn(h) === 'add-manual-asset' ? true : undefined));
  const [editingManualAsset, setEditingManualAsset] = useState<Device | null>(null);
  // Manual network asset (#5213 W02) — the third item of the shared
  // AddAssetMenu below. Its own hash entry (not nested under showAddDevice),
  // same shape as the manual-asset flow above.
  const [showAddNetworkAsset, setShowAddNetworkAsset] = useHashState<boolean>(false, (h) =>
    dialogTokenIn(h) === 'add-network-asset' ? true : undefined,
  );
  // "Import from another RMM" (#3257 W09): the wizard owns its OWN step hash
  // (#import-definitions / #import-values) internally, so this only tracks
  // whether either of those hashes means the wizard is open at all.
  const [showRmmImport, setShowRmmImport] = useHashState<boolean>(false, (h) =>
    dialogTokenIn(h) === 'import-definitions' || dialogTokenIn(h) === 'import-values' ? true : undefined,
  );
  const [scriptPickerOpen, setScriptPickerOpen] = useState(false);
  // Non-null = MaintenanceModeDialog is open for exactly these devices. Holding
  // the SET (not just a flag) is what lets the completion handler name the
  // devices the server reported back on.
  const [maintenanceDialogDevices, setMaintenanceDialogDevices] = useState<Device[] | null>(null);
  // vm_host link creation (#2308): the bulk action opens a host-picker modal
  // over the selected devices; null = closed.
  const [vmHostPickerDevices, setVmHostPickerDevices] = useState<Device[] | null>(null);
  const [scriptTargetDevices, setScriptTargetDevices] = useState<Device[]>([]);
  type PendingScriptRun = { script: Script; runAs: ScriptRunAsSelection; parameters?: Record<string, unknown>; devices: Device[] };
  const [pendingScriptRun, setPendingScriptRun] = useState<PendingScriptRun | null>(null);
  // #2465: a bulk agent command whose selection included decommissioned devices
  // (the one status the API refuses). `devices` is the eligible subset the action
  // will actually run on — offline devices stay IN, since their command queues
  // and runs on reconnect. The dialog reports what is being dropped so the user
  // confirms the reduced target set rather than having part of their selection
  // silently discarded.
  type PendingDecommissionedSkip = { action: string; devices: Device[]; skippedCount: number; totalCount: number };
  const [pendingDecommissionedSkip, setPendingDecommissionedSkip] = useState<PendingDecommissionedSkip | null>(null);
  // #9032: bulk agent commands that fire immediately (reboot/shutdown/lock/
  // wake/maintenance-off) ask once, naming verb, online/queued split and org(s).
  // #13204: `skipBitLockerSuspend` is the confirm's "Don't suspend BitLocker
  // this time" box. It lives in the pending object, so every opening (a new
  // object) starts unticked and the answer cannot reach another command.
  const [pendingBulkCommand, setPendingBulkCommand] = useState<{ action: string; devices: Device[]; skipBitLockerSuspend?: boolean } | null>(null);
  // #3698: single-device destructive actions from the row kebab. The device
  // DETAIL page has always confirmed these (DeviceActions.tsx); the list did
  // not, so whether rebooting a production box asked "are you sure?" depended
  // on which screen you were on — and the list is the dense, easy-to-mis-click
  // one, with Reboot sitting next to Run Script and Wake.
  // #11153: the API refused a permanent delete because the agent never confirmed its uninstall.
  const [forceDelete, setForceDelete] = useState<{ device: Device; state: UninstallState } | null>(null);
  // #13204: `skipBitLockerSuspend` as on pendingBulkCommand.
  const [pendingDeviceAction, setPendingDeviceAction] = useState<{ action: string; device: Device; skipBitLockerSuspend?: boolean } | null>(null);
  const singleRestartBitLockerBoxVisible = pendingDeviceAction !== null
    && isRestartAction(pendingDeviceAction.action)
    && isWindowsOs(pendingDeviceAction.device.os);
  // #3987: bulk Remove asks the agent question ONCE for the whole selection,
  // then runBulkRemove runs the per-device DELETE loop with that one answer.
  const [pendingBulkRemove, setPendingBulkRemove] = useState<Device[] | null>(null);
  // Manual asset bulk delete (#4622 W04): hard delete, no undo, so it asks
  // once for the whole (already manual-only) selection before the per-item
  // DELETE loop in runBulkDeleteManual.
  const [pendingBulkDeleteManual, setPendingBulkDeleteManual] = useState<Device[] | null>(null);
  // Endpoint messaging: the agent devices a technician is composing a message for.
  const [messageDevices, setMessageDevices] = useState<Device[] | null>(null);
  // "Move to site" (#9796): one device → ChangeSiteModal's PATCH variant; a
  // bulk selection → its POST /devices/bulk/site variant.
  const [moveSiteTarget, setMoveSiteTarget] = useState<
    { kind: 'single'; device: Device } | { kind: 'bulk'; devices: Device[] } | null
  >(null);
  // Bulk "Add to group" / "Remove from group" (#9866): agents of one org.
  const [groupMembershipTarget, setGroupMembershipTarget] = useState<
    { mode: BulkGroupMembershipMode; devices: Device[] } | null
  >(null);
  // #2787: bulk Delete permanently. The dialog asks for the count to be typed;
  // runBulkPurge then starts the async job and polls it.
  const [pendingBulkPurge, setPendingBulkPurge] = useState<Device[] | null>(null);
  const purgePollTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped whenever a poll chain is superseded (a new run, or unmount), so a
  // tick already in flight cannot land its result over a newer run's.
  const purgePollTokenRef = useRef(0);
  // #3205 W06: a coverage-notice deep link pins the org in the hash. A hosted
  // list's page has no organization deep link of its own.
  // Pinned by DevicesPage.deepLink.test.tsx.
  useOrgIdFromHash(!pinnedOrgId && !hosted);

  // #1459 — distinct software names for the filter picker, fetched server-side
  // (debounced) as the user types so the picker searches the real inventory
  // instead of falling back to free-text. Passing a defined array also flips
  // SoftwareMultiSelect out of its `noBackend` CSV fallback.
  const [softwareOptions, setSoftwareOptions] = useState<string[]>([]);
  const softwareSearchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const softwareSearchAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    if (softwareSearchTimerRef.current) clearTimeout(softwareSearchTimerRef.current);
    softwareSearchAbortRef.current?.abort();
  }, []);
  const handleSoftwareSearch = useCallback((q: string) => {
    if (softwareSearchTimerRef.current) clearTimeout(softwareSearchTimerRef.current);
    const term = q.trim();
    if (!term) {
      setSoftwareOptions([]);
      return;
    }
    softwareSearchTimerRef.current = setTimeout(async () => {
      softwareSearchAbortRef.current?.abort();
      const ctrl = new AbortController();
      softwareSearchAbortRef.current = ctrl;
      try {
        const res = await fetchWithAuth(
          `/software-inventory/names?q=${encodeURIComponent(term)}`,
          { signal: ctrl.signal, ...pinnedReadInit }
        );
        if (!res.ok) return;
        const body = await res.json();
        setSoftwareOptions(Array.isArray(body.data) ? body.data : []);
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        console.warn('Failed to fetch software names:', err);
      }
    }, 250);
  }, [pinnedReadInit]);

  // Track every in-flight wake watcher so navigating away aborts the
  // long-running poll loop. Without this, each wake fired on this page
  // keeps polling /devices/:id for up to 4 minutes after unmount and
  // attempts setState (via showToast + refreshDevices) on a dead component.
  // (Todd's #789 review.) A user can wake several rows in quick
  // succession, hence a Set rather than a single controller.
  const wakeWatchersRef = useRef<Set<AbortController>>(new Set());
  useEffect(() => {
    const watchers = wakeWatchersRef.current;
    return () => {
      for (const ctrl of watchers) ctrl.abort();
      watchers.clear();
    };
  }, []);

  const scriptTargetLabel =
    scriptTargetDevices.length === 1
      ? scriptTargetDevices[0].hostname
      : scriptTargetDevices.length > 1
        ? `${scriptTargetDevices.length} devices`
        : 'selected devices';

  const scriptTargetOs = useMemo(() => {
    // A device the new list resolved but never showed has no OS here (#13860).
    const unique = [...new Set(scriptTargetDevices.map(d => d.os).filter(Boolean))];
    return unique.length > 0 ? unique : undefined;
  }, [scriptTargetDevices]);

  // The new list filters on the server, so its rows are checked against the
  // rows it handed over (`devices` holds them), not this page's filters.
  const canActOnDevices = (targets: Device[]) =>
    targets.length > 0 && targets.every(target =>
      listV2MatchingIds.current.has(target.id) || devices.some(device => device.id === target.id));
  useEffect(() => {
    listV2MatchingIds.current = new Set();
    setPendingBulkRemove(null);
    setPendingBulkPurge(null);
    setPendingDecommissionedSkip(null);
    setPendingScriptRun(null);
    setScriptPickerOpen(false);
    setScriptTargetDevices([]);
    setMaintenanceDialogDevices(null);
    setVmHostPickerDevices(null);
  }, [orgScopeKey]);

  /**
   * With the new list the page reads only what its filter
   * toolbar and Agent Version column need: organizations, sites and groups
   * (without memberships). The rows themselves are the list's own reads.
   */
  const fetchListV2Support = useCallback(async (signal: AbortSignal) => {
    try {
      const [orgsResponse, sitesResult, groupsResponse] = await Promise.all([
        // A pinned list names its one organization itself.
        pinnedOrgId ? null : fetchWithAuth('/orgs', { signal }),
        fetchAllSites<Site>('/orgs/sites', { signal, ...pinnedReadInit }).catch((err) => {
          if (err instanceof Error && err.name === 'AbortError') throw err;
          console.warn('Failed to fetch sites:', err);
          return [] as Site[];
        }),
        fetchWithAuth('/device-groups', { signal, ...pinnedReadInit }).catch((err) => {
          if (err instanceof Error && err.name === 'AbortError') throw err;
          console.warn('Failed to fetch device groups:', err);
          return null;
        }),
      ]);
      let orgsList: Org[] = [];
      if (!orgsResponse) orgsList = pinnedOrgId ? [{ id: pinnedOrgId, name: pinnedOrgName }] : [];
      else if (orgsResponse.ok) orgsList = asList(await orgsResponse.json(), 'orgs');
      else console.warn('Failed to fetch orgs:', orgsResponse.status);
      let groupsList: DeviceGroup[] = [];
      if (groupsResponse?.ok) {
        const groupsData = await groupsResponse.json();
        groupsList = groupsData.data ?? groupsData.groups ?? [];
      } else if (groupsResponse) {
        console.warn('Failed to fetch device groups:', groupsResponse.status);
      }
      if (signal.aborted) return;
      setOrgs(orgsList);
      setSites(sitesResult);
      setDeviceGroups(groupsList);
      const orgIdsForVersions = [...new Set(orgsList.map((o) => o.id))];
      if (orgIdsForVersions.length > 0) {
        const res = await fetchWithAuth(`/agent-versions/effective?orgIds=${orgIdsForVersions.join(',')}`, { signal, ...pinnedReadInit });
        const data = res.ok ? (await res.json())?.data : null;
        if (!signal.aborted && data && typeof data === 'object' && !Array.isArray(data)) setEffectiveAgentVersionByOrgId(data);
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      // The list still loads; only the toolbar's value pickers and the version tint go without.
      console.warn('Failed to load the device list filter options:', err);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [pinnedOrgId, pinnedOrgName, pinnedReadInit]);

  /**
   * The post-change refresh: use this anywhere something has just altered the
   * fleet. The list reads its own page again and a host that counts devices is
   * told to reload what it counts (#5023).
   */
  const refreshDevices = useCallback(async () => {
    setListV2RefreshKey((k) => k + 1);
    onHostDevicesChanged.current?.();
  }, []);

  useEffect(() => {
    // Org context not usable for scoping yet (#4147). A request now would go
    // out unscoped: `loading` is the sub-second window before the shell's
    // OrgSwitcher resolves the org list (the page already shows its initial
    // loading state, so nothing is gained by racing it), and `error` renders
    // OrgLoadFailedState instead of a misleading fleet-wide list. Both clear
    // via orgScopeKey, which re-runs this effect.
    if (orgScopeResolving || orgContextFailed) return;
    const controller = new AbortController();
    void fetchListV2Support(controller.signal);
    return () => controller.abort();
  }, [fetchListV2Support, orgScopeResolving, orgContextFailed, orgScopeKey]);

  // The new list hears this page's device events and decides
  // itself what to patch in place and when to offer a refresh.
  const listV2LiveListeners = useRef(new Set<(event: DeviceLiveEvent) => void>());
  const listV2LiveEvents = useMemo<DeviceLiveSource>(
    () => ({
      subscribe(listener) {
        listV2LiveListeners.current.add(listener);
        return () => {
          listV2LiveListeners.current.delete(listener);
        };
      },
    }),
    [],
  );

  const handleDeviceEvent = useCallback((event: { type: string; payload: Record<string, unknown> }) => {
    for (const listener of listV2LiveListeners.current) listener(event);
  }, []);

  // The stream follows the switcher's organization, so a pinned list (#14310) does not open it;
  // a hosted list's page reads again on its own refresh and after an action, as before.
  const { subscribe } = useEventStream({ onEvent: handleDeviceEvent, enabled: !pinnedOrgId && !hosted });

  useEffect(() => {
    subscribe(['device.online', 'device.offline', 'device.updated', 'device.enrolled']);
  }, [subscribe]);

  // A list row lacks fields the edit dialog saves (notes, purchase date, contact),
  // so the dialog opens on the asset's full record, never on the row (#14531).
  const openManualAsset = async (device: Device) => {
    let full: Partial<Device> | null = null;
    try {
      full = await fetchManualAssetForEdit(device);
    } catch (err) {
      console.error('[DevicesPage] manual asset read failed:', err);
    }
    if (!full) {
      showToast({ type: 'error', message: t('deviceCompare.failedToLoadDeviceDetails') });
      return;
    }
    setEditingManualAsset({ ...device, ...full });
  };

  const handleSelectDevice = (device: Device) => {
    // A manual asset has no detail page in v1 (#4622 W04 — #1424 owns the
    // full three-class detail-page story); it edits in the same modal it was
    // created from.
    if ((device.deviceClass ?? 'agent') === 'manual') {
      void openManualAsset(device);
      return;
    }
    // Network-discovered assets get a native, read-only detail/overview page in
    // the Devices section (#1424 slice 2) instead of bouncing out to Discovery.
    if ((device.deviceClass ?? 'agent') === 'network') {
      void navigateTo(`/devices/network/${device.id}`);
      return;
    }
    void navigateTo(`/devices/${device.id}`);
  };

  const openScriptPicker = (targetDevices: Device[]) => {
    if (targetDevices.length === 0) {
      showToast({ type: 'error', message: t('devicesPage.toasts.selectDeviceForScript') });
      return;
    }
    setScriptTargetDevices(targetDevices);
    setScriptPickerOpen(true);
  };

  const closeScriptPicker = () => {
    setScriptPickerOpen(false);
    setScriptTargetDevices([]);
  };

  const handleScriptSelect = (script: Script, runAs: ScriptRunAsSelection, parameters?: Record<string, unknown>, _targetSessionId?: number) => {
    if (!canActOnDevices(scriptTargetDevices)) return;
    // Gate script execution behind a scope-naming confirm dialog. Capture the
    // target devices now: ScriptPickerModal calls onClose() right after
    // onSelect(), and closeScriptPicker() resets scriptTargetDevices to [] —
    // so doExecuteScript can't read that state later or it sends an empty
    // deviceIds array (API 400 "Array must contain at least one item").
    setPendingScriptRun({ script, runAs, parameters, devices: scriptTargetDevices });
  };

  const doExecuteScript = async (pending: PendingScriptRun) => {
    if (!canActOnDevices(pending.devices)) return;
    if (actionInProgress) return;
    try {
      setActionInProgress(true);
      const { script, runAs, parameters, devices } = pending;
      const deviceIds = devices.map(d => d.id);
      const result = await executeScript(script.id, deviceIds, parameters, runAs);
      const admitted = result.targets.filter(target => target.admission === 'admitted');
      const refused = result.targets.filter(target => target.admission !== 'admitted');

      if (admitted.length === 0) {
        const reasons = admissionReasonsSummary(t, refused);
        showToast({ type: 'error', message: `${t('devicesPage.toasts.scriptQueueFailed')}: ${reasons}` });
        return;
      }

      if (refused.length > 0) {
        const reasons = admissionReasonsSummary(t, refused);
        showToast({
          type: 'warning',
          message: t('deviceGroupsPage.bulkScriptPartiallyQueued', {
            admitted: admitted.length,
            total: result.targets.length,
            refused: refused.length,
            reasons,
          }),
        });
      } else if (devices.length === 1) {
        // #11553: an offline device only picks the script up on reconnect; say so.
        const queuedParams = { script: script.name, hostname: devices[0].hostname };
        showToast({
          type: 'success',
          message: admitted[0]?.delivery === 'queued_offline'
            ? t('devicesPage.toasts.scriptQueuedOneOffline', queuedParams)
            : t('devicesPage.toasts.scriptQueuedOne', queuedParams),
        });
      } else {
        showToast({ type: 'success', message: t('devicesPage.toasts.scriptQueuedMany', { script: script.name, count: admitted.length }) });
      }

      closeScriptPicker();
    } catch (err) {
      showToast({ type: 'error', message: err instanceof Error ? err.message : t('devicesPage.toasts.scriptQueueFailed') });
    } finally {
      setActionInProgress(false);
    }
  };

  // #11153: `force` is only ever true when the operator chose "Delete anyway"
  // in the force dialog after the API refused with UNINSTALL_NOT_CONFIRMED.
  const runPermanentDelete = async (device: Device, force: boolean) => {
    try {
      await permanentDeleteRequest(device.id, {
        force,
        errorFallback: t('devicesPage.toasts.deleteFailed', { hostname: device.hostname }),
        onUnauthorized: handleSessionExpired,
      });
      // No warning branch: the API returns `{ success: true }` and nothing else since #2787.
      showToast({ type: 'success', message: t('devicesPage.toasts.permanentlyDeleted', { hostname: device.hostname }) });
      await refreshDevices();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      const state = uninstallNotConfirmedState(err);
      if (state) {
        setForceDelete({ device, state });
        return;
      }
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('devicesPage.toasts.deleteFailed', { hostname: device.hostname }) });
      }
    }
  };

  const handleDeviceAction = async (action: string, device: Device) => {
    // A session is no command of this page: one that is still being sent does not hold it back.
    const connects = action === 'connect' || action === 'connect-with';
    if (actionInProgress && !connects) return;
    // #4014: every branch of runDeviceAction below addresses an enrolled agent
    // through a `/devices/:id` endpoint, but a network row's `id` is a
    // `discovered_assets.id`, NOT a `devices.id` (#1322) — it matches no device
    // row and 404s. handleBulkAction has filtered these out since #1322.
    //
    // Stated as an invariant rather than as a claim about today's UI: this
    // funnel must refuse network AND manual rows on its own, because nothing
    // guarantees that every present and future caller hides the actions
    // first. #4014 was exactly that failure — DeviceList hid them, DeviceCard
    // did not, and the handler trusted its callers. A guard here cannot be
    // re-opened by adding a third surface — which is precisely what adding
    // the manual class did, so the guard is widened alongside it. A manual
    // asset's `id` is a `manual_assets.id`, same foreign-id problem as
    // network. `delete-manual` is the one manual-eligible action and is
    // carved out explicitly rather than by omission.
    if ((device.deviceClass ?? 'agent') === 'network') {
      showToast({ type: 'error', message: t('devicesPage.toasts.agentOnlyAction') });
      return;
    }
    if ((device.deviceClass ?? 'agent') === 'manual' && action !== 'delete-manual') {
      showToast({ type: 'error', message: t('devicesPage.toasts.agentOnlyActionManual') });
      return;
    }
    if (connects) {
      connect.open(device, action === 'connect' ? 'start' : 'choose');
      return;
    }
    if (CONFIRM_REQUIRED_ACTIONS.has(action)) {
      setPendingDeviceAction({ action, device });
      return;
    }
    await runDeviceAction(action, device);
  };

  const runDeviceAction = async (
    action: string,
    device: Device,
    // #3987: the Remove dialog's agent answer. Absent for every other
    // action, and absent means UNINSTALL — the web default, deliberately
    // stricter than the API's back-compat `false`.
    // #13204: the restart confirm's BitLocker answer, used only for a restart.
    opts?: { uninstallAgent?: boolean } & RestartBitLockerOptions,
  ) => {
    if (actionInProgress) return;

    try {
      setActionInProgress(true);

      switch (action) {
        case 'reboot':
        case 'reboot_safe_mode':
        case 'shutdown':
        case 'lock': {
          const restartOptions = restartBitLockerOptions(action, opts);
          const result = await (restartOptions
            ? sendDeviceCommand(device.id, action, undefined, restartOptions)
            : sendDeviceCommand(device.id, action));
          const label = action === 'reboot_safe_mode'
            ? t('devicesPage.actions.rebootSafeMode')
            : t(/* i18n-dynamic */ `devicesPage.actions.${action}`, { defaultValue: action.charAt(0).toUpperCase() + action.slice(1) });
          // These commands are QUEUED, and #2630 opened them to non-online
          // devices. A 201 means "a row was inserted", not "the machine acted":
          // there is no dispatch step, and for a disconnected device the agent
          // claims it on its next poll (or staleCommandReaper fails it later).
          // Saying "sent" for that is a false success — the user walks away
          // believing it happened. Name the queue explicitly instead.
          //
          // #5128 W2 — `result.delivery` is the dispatch core's own outcome,
          // not the pre-request device.status snapshot: a device that came
          // online between page load and click is reported correctly either
          // way, where the old status heuristic could be stale.
          //
          // 'queued_live' means the device IS online — the immediate socket
          // push just didn't land (no live session, or preferHeartbeat), so
          // the next heartbeat (seconds away) claims it. That is NOT the
          // "wait for it to reconnect" story `queued_offline` tells; treat it
          // as sent, same as 'delivered', or an online device gets told it's
          // offline.
          // 'cancelled' — the server refused it before delivery (e.g. the
          // requester's access changed); it will never run, so never "sent".
          if (result.delivery === 'cancelled') {
            showToast({
              type: 'error',
              message: t('devicesPage.toasts.commandCancelled', {
                action: label,
                hostname: device.hostname,
                reason: result.cancelReason ?? 'unknown',
              }),
            });
            break;
          }
          showToast({
            type: 'success',
            message: result.delivery !== 'queued_offline'
              ? t('devicesPage.toasts.commandSent', { action: label, hostname: device.hostname })
              : result.deliverBy
                ? t('devicesPage.toasts.runsWhenOnline', { date: formatDateTime(result.deliverBy) })
                : t('devicesPage.toasts.runsWhenOnlineNoExpiry'),
          });
          break;
        }

        case 'wake': {
          try {
            const wake = await runAction<WakeResponse>({
              request: () => requestWakeCommand(device.id),
              onUnauthorized: handleSessionExpired,
              errorFallback: t('devicesPage.toasts.actionFailed', { action: 'wake', hostname: device.hostname }),
              friendly: (code, message) => `${device.hostname}: ${wakeFriendlyErrorMessage(code) ?? message}`,
            });
            const hostname = device.hostname;
            showToast({
              type: 'success',
              message: t('devicesPage.toasts.wakeSentWatching', {
                hostname,
                relay: wake.relay.hostname,
                broadcast: wake.broadcast,
              }),
            });
            const wakeController = new AbortController();
            wakeWatchersRef.current.add(wakeController);
            void watchWakeOutcome(device.id, { signal: wakeController.signal })
              .then(async (outcome) => {
                if (outcome === 'online') {
                  showToast({ type: 'success', message: t('devicesPage.toasts.deviceOnline', { hostname }) });
                  await refreshDevices();
                } else if (outcome === 'timeout') {
                  showToast({
                    type: 'error',
                    message: t('devicesPage.toasts.wakeTimeout', { hostname }),
                  });
                }
                // 'aborted' is silent — user navigated away or page reloaded.
              })
              .finally(() => {
                wakeWatchersRef.current.delete(wakeController);
              });
          } catch (err) {
            if (err instanceof ActionError) break; // runAction already handled feedback, including 401.
            throw err;
          }
          break;
        }

        case 'refresh': {
          await sendDeviceCommand(device.id, 'refresh_inventory');
          showToast({
            type: 'success',
            message: t('devicesPage.toasts.inventoryRefreshRequested', { hostname: device.hostname }),
          });
          break;
        }

        case 'maintenance':
          // RMM-QA-176 D10: exit is a one-click, un-gated operation; ENTRY
          // needs a reason, a duration and possibly a step-up factor, so it
          // opens MaintenanceModeDialog instead of firing a request here.
          if (!isInMaintenance(device)) {
            setMaintenanceDialogDevices([device]);
            break;
          }
          await exitMaintenanceMode(device.id);
          showToast({
            type: 'success',
            message: t('devicesPage.toasts.maintenanceOff', { hostname: device.hostname }),
          });
          // Refetch rather than assume: exit returns the device to its REAL
          // liveness state, never a blind 'online'.
          await refreshDevices();
          break;

        case 'deploy-software':
          // Carry the device into the deploy wizard via the hash (#2866).
          void navigateTo(`/software#deploy=${device.id}`);
          return;

        case 'terminal':
          void navigateTo(`/remote/terminal/${device.id}`);
          return;

        case 'files':
          void navigateTo(`/remote/files/${device.id}`);
          return;

        case 'run-script':
          openScriptPicker([device]);
          break;

        case 'edit-details':
          // A device's record is edited on its Details tab, the one place for it.
          void navigateTo(`/devices/${device.id}#details`);
          return;

        case 'move-site':
          // The dialog does the PATCH (expectedSiteId-guarded) and reports back via onSaved.
          setMoveSiteTarget({ kind: 'single', device });
          break;

        case 'decommission': {
          // Deferred execution with undo — gives the user 5 seconds to cancel
          let cancelled = false;
          showToast({
            type: 'undo',
            message: t('devicesPage.toasts.decommissioning', { hostname: device.hostname }),
            duration: 5000,
            onUndo: () => {
              cancelled = true;
              showToast({ type: 'success', message: t('devicesPage.toasts.decommissionCancelled'), duration: 2000 });
            }
          });
          setTimeout(async () => {
            if (cancelled) return;
            try {
              await decommissionDevice(device.id, { uninstallAgent: opts?.uninstallAgent ?? true });
              showToast({ type: 'success', message: t('devicesPage.toasts.decommissioned', { hostname: device.hostname }) });
              await refreshDevices();
            } catch (err) {
              showToast({ type: 'error', message: err instanceof Error ? err.message : t('devicesPage.toasts.decommissionFailed', { hostname: device.hostname }) });
            }
          }, 5000);
          break;
        }

        // runAction surfaces the API's own refusal — e.g. "Device limit
        // reached" when the partner is at its device limit — rather than a
        // generic failure.
        case 'restore': {
          try {
            await runAction({
              request: () => fetchWithAuth(`/devices/${device.id}/restore`, { method: 'POST' }),
              errorFallback: t('devicesPage.toasts.actionFailed', { action, hostname: device.hostname }),
              friendly: (code) => (code === 'MFA_REQUIRED' ? t('devicesPage.toasts.mfaRequired') : undefined),
              onUnauthorized: handleSessionExpired,
              successMessage: t('devicesPage.toasts.restored', { hostname: device.hostname }),
            });
            await refreshDevices();
          } catch {
            // runAction already toasted (or handled the 401 redirect).
          }
          break;
        }

        case 'permanent-delete': {
          // Deferred execution with undo — gives the user 5 seconds to cancel
          let pdCancelled = false;
          showToast({
            type: 'undo',
            message: t('devicesPage.toasts.permanentDeleting', { hostname: device.hostname }),
            duration: 5000,
            onUndo: () => {
              pdCancelled = true;
              showToast({ type: 'success', message: t('devicesPage.toasts.permanentDeleteCancelled'), duration: 2000 });
            }
          });
          setTimeout(() => {
            if (pdCancelled) return;
            void runPermanentDelete(device, false);
          }, 5000);
          break;
        }

        // Manual asset delete (#4622 W04) — hard delete, no undo (the API's
        // own contract; unlike permanent-delete's device-purge flow, there is
        // no soft-decommission step in between for a manual row). The route
        // carries `requireMfa()` like every manual-asset mutator, so the
        // MFA_REQUIRED 403 gets the same friendly copy other MFA-gated device
        // mutations use (ArchiveOrgModal/MergeOrgModal precedent).
        case 'delete-manual': {
          try {
            await runAction({
              request: () => fetchWithAuth(`/devices/manual/${device.id}`, { method: 'DELETE' }),
              errorFallback: t('devicesPage.toasts.deleteManualFailed', { hostname: device.hostname }),
              friendly: (code) => (code === 'MFA_REQUIRED' ? t('devicesPage.toasts.mfaRequired') : undefined),
              onUnauthorized: handleSessionExpired,
              successMessage: t('devicesPage.toasts.manualDeleted', { hostname: device.hostname }),
            });
            await refreshDevices();
          } catch {
            // runAction already toasted (or handled the 401 redirect).
          }
          break;
        }

        default:
          showToast({ type: 'error', message: t('devicesPage.toasts.unknownAction', { action }) });
      }
    } catch (err) {
      showToast({ type: 'error', message: err instanceof Error ? err.message : t('devicesPage.toasts.actionFailed', { action, hostname: device.hostname }) });
    } finally {
      setActionInProgress(false);
    }
  };

  // vm_host (#2308): the picker chose a host — create the group. Mirrors the
  // multiboot bulk path's toast/refetch handling.
  const handleVmHostConfirm = async (hostDeviceId: string) => {
    const targets = vmHostPickerDevices;
    if (!targets || actionInProgress || !canActOnDevices(targets)) return;
    try {
      setActionInProgress(true);
      await linkDevicesVmHost(hostDeviceId, targets.map(d => d.id));
      const host = targets.find(d => d.id === hostDeviceId);
      showToast({
        type: 'success',
        message: `Linked ${targets.length - 1} guest VM${targets.length - 1 === 1 ? '' : 's'} under ${host?.displayName || host?.hostname || 'the host server'}.`,
      });
      setVmHostPickerDevices(null);
      await refreshDevices();
    } catch (err) {
      showToast({ type: 'error', message: err instanceof Error ? err.message : 'Failed to link devices' });
    } finally {
      setActionInProgress(false);
    }
  };

  // #13493: a link action over a selection that already touches a link group.
  // The plan is decided client-side from the rows' linkGroupId/linkGroupRole:
  // one group + unlinked devices extends that group, anything else is refused
  // here by device NAME (the API's 409 names only ids).
  const linkSelectionErrorMessage = (
    plan: Extract<LinkSelectionPlan, { action: 'error' }>,
    kind: LinkGroupKind,
  ): string => {
    const names = plan.names.join(', ');
    switch (plan.code) {
      case 'spans_groups':
        return t('devicesPage.linkGroup.spansGroups', { names });
      case 'kind_mismatch':
        return kind === 'vm_host'
          ? t('devicesPage.linkGroup.alreadyMultiboot', { names })
          : t('devicesPage.linkGroup.alreadyVmHost', { names });
      case 'nothing_to_add':
        return t('devicesPage.linkGroup.nothingToAdd');
      case 'too_many':
        return t('devicesPage.linkGroup.tooMany', { max: MAX_LINK_GROUP_ADD_PER_REQUEST });
    }
  };

  // PATCH addDeviceIds onto the existing group. The API makes every added
  // member of a vm_host group a guest, so the group's host stays the host.
  // The caller owns actionInProgress.
  const addSelectionToLinkGroup = async (
    plan: Extract<LinkSelectionPlan, { action: 'add' }>,
    kind: LinkGroupKind,
  ) => {
    const count = plan.addDeviceIds.length;
    const host = devices.find(d => d.linkGroupId === plan.groupId && d.linkGroupRole === 'host');
    const errorFallback = t('devicesPage.linkGroup.addFailed');
    try {
      await runAction({
        request: () => fetchWithAuth(`/devices/link-groups/${plan.groupId}`, addToLinkGroupInit(plan.addDeviceIds)),
        errorFallback,
        onUnauthorized: handleSessionExpired,
        successMessage: kind === 'vm_host'
          ? t('devicesPage.linkGroup.guestsAdded', { count, host: host ? deviceLabel(host) : t('devicesPage.linkGroup.theHost') })
          : t('devicesPage.linkGroup.profilesAdded', { count }),
      });
    } catch (err) {
      // runAction already toasted an ActionError (or redirected on 401).
      if (!(err instanceof ActionError)) {
        console.error('Adding devices to link group failed:', err);
        showToast({ type: 'error', message: errorFallback });
      }
      return;
    }
    await refreshDevices();
  };

  /**
   * Report the outcome of a maintenance ENTRY (RMM-QA-176 D2/D10).
   *
   * `POST /devices/bulk/maintenance` answers **200 even when every device
   * failed preflight** (not found / site denied / decommissioned / state
   * conflict) — an empty eligible set is a legitimate 200 with an all-`failed`
   * body and the grant left unspent. So `succeeded`/`failed`, never the HTTP
   * status, decides whether this was a success: reporting the resolved promise
   * as success would tell the technician N devices are suppressed when none
   * are, and they would find out from the alert storm.
   */
  const reportMaintenanceEntryOutcome = (targets: Device[], result: unknown) => {
    const hostnameFor = (deviceId: string) =>
      targets.find(d => d.id === deviceId)?.hostname || deviceId;
    const bulk = result as Partial<BulkMaintenanceResponse> | null;
    if (bulk && Array.isArray(bulk.succeeded) && Array.isArray(bulk.failed)) {
      const verb = t('devicesPage.maintenanceVerb.on');
      const failedNames = bulk.failed.map(f => hostnameFor(f.deviceId));
      if (failedNames.length === 0) {
        showToast({
          type: 'success',
          message: t('devicesPage.toasts.bulkMaintenanceSuccess', { count: bulk.succeeded.length, verb }),
        });
      } else if (bulk.succeeded.length === 0) {
        showToast({
          type: 'error',
          message: t('devicesPage.toasts.bulkMaintenanceAllFailed', {
            count: failedNames.length,
            devices: summarizeFailedDevices(failedNames),
          }),
        });
      } else {
        showToast({
          type: 'error',
          message: t('devicesPage.toasts.bulkMaintenanceSomeFailed', {
            count: bulk.succeeded.length,
            verb,
            failed: failedNames.length,
            devices: summarizeFailedDevices(failedNames),
          }),
        });
      }
      return;
    }
    // Single device: every failure arrived as a REJECTED promise inside the
    // dialog (the single route uses status codes, not a failed[] list), so
    // reaching here means that one device entered maintenance.
    showToast({
      type: 'success',
      message: t('devicesPage.toasts.maintenanceOn', { hostname: targets[0]?.hostname ?? '' }),
    });
  };

  /**
   * Report a bulk site move (#9796). The route answers 200 with one outcome per
   * device even when none moved, so the BODY decides: all at the target →
   * success; some moved → warning "Moved N of M" naming the rest; none moved →
   * error. (Whole-batch 400/403s never get here: runAction toasted them.)
   *
   * Each refused device is named with WHY (#10082), grouped by outcome, so the
   * user can tell a retryable `conflict` (the list is refreshed after every
   * bulk move) from a `forbidden` a retry will not fix.
   */
  const reportBulkSiteMove = (devices: Device[], result: BulkSiteMoveResponse, site: string) => {
    const summary = summarizeBulkSiteMove(result, devices);
    if (summary.tone === 'success') {
      showToast({ type: 'success', message: t('devicesPage.toasts.bulkMoveSiteSuccess', { count: summary.total, site }) });
      return;
    }
    const notMoved = (outcome: BulkSiteMoveFailureOutcome, names: string[]): string => {
      const list = summarizeFailedDevices(names);
      switch (outcome) {
        case 'conflict': return t('devicesPage.toasts.bulkMoveSiteNotMovedConflict', { devices: list });
        case 'forbidden': return t('devicesPage.toasts.bulkMoveSiteNotMovedForbidden', { devices: list });
        case 'not_found': return t('devicesPage.toasts.bulkMoveSiteNotMovedNotFound', { devices: list });
        case 'error': return t('devicesPage.toasts.bulkMoveSiteNotMovedError', { devices: list });
      }
    };
    const failedDevices = summary.failed.map((group) => notMoved(group.outcome, group.names)).join('; ');
    if (summary.tone === 'warning') {
      showToast({
        type: 'warning',
        message: t('devicesPage.toasts.bulkMoveSiteSomeFailed', {
          moved: summary.moved, total: summary.total, site, devices: failedDevices,
        }),
      });
    } else {
      showToast({
        type: 'error',
        message: t('devicesPage.toasts.bulkMoveSiteAllFailed', { site, devices: failedDevices }),
      });
    }
  };

  const handleBulkAction = async (action: string, allSelectedDevices: Device[]) => {
    if (!canActOnDevices(allSelectedDevices)) return;
    if (actionInProgress || allSelectedDevices.length === 0) return;

    // Manual asset delete (#4622 W04) is the mirror image of every action
    // below: it is MANUAL-only, so it must be handled BEFORE the agent-only
    // allowlist a few lines down strips every manual row out. Skipped
    // (non-manual) rows are reported the same "N of M eligible" way the
    // agent-only actions already do, never silently.
    if (action === 'delete-manual') {
      const manualOnly = allSelectedDevices.filter(d => (d.deviceClass ?? 'agent') === 'manual');
      const skippedCount = allSelectedDevices.length - manualOnly.length;
      if (manualOnly.length === 0) {
        showToast({ type: 'error', message: t('devicesPage.toasts.manualOnlyAction') });
        return;
      }
      if (skippedCount > 0) {
        showToast({ type: 'warning', message: t('devicesPage.toasts.manualSkipped', { count: skippedCount }) });
      }
      setPendingBulkDeleteManual(manualOnly);
      return;
    }

    // Every bulk action below talks to an enrolled agent (reboot/shutdown/lock,
    // maintenance, decommission, wake, run-script, deploy-software). A network
    // row's `id` is a `discovered_assets.id`, NOT a `devices.id` — feeding it
    // into an agent-only endpoint 404s (e.g. PATCH /devices/:id/maintenance),
    // and an unhandled throw mid-loop would silently skip every real device
    // after it. So drop network rows up front for these actions and tell the
    // user, rather than letting them flow into the per-device loops (#1322).
    // Explicit agent-only allowlist (#4622 W04): `=== 'agent'` already drops
    // BOTH network and manual rows correctly (the class union now has three
    // members) — the toast wording below is what needs to stay honest, since
    // "N network devices skipped" would mislabel a skipped manual asset.
    let selectedDevices = allSelectedDevices.filter(d => (d.deviceClass ?? 'agent') === 'agent');
    const skippedManualCount = allSelectedDevices.filter(d => (d.deviceClass ?? 'agent') === 'manual').length;
    const skippedNonAgentCount = allSelectedDevices.length - selectedDevices.length;
    const skippedNetworkCount = skippedNonAgentCount - skippedManualCount;
    if (selectedDevices.length === 0) {
      showToast({
        type: 'error',
        message: t('devicesPage.toasts.agentOnlyAction'),
      });
      return;
    }
    if (skippedNonAgentCount > 0) {
      showToast({
        type: 'warning',
        message: skippedManualCount > 0
          ? t('devicesPage.toasts.nonAgentSkipped', { count: skippedNonAgentCount })
          : t('devicesPage.toasts.networkSkipped', { count: skippedNetworkCount }),
      });
    }

    if (action === 'send-message') {
      setMessageDevices(selectedDevices);
      return;
    }

    // Compare is navigation, not an agent command — nothing queues, so the
    // decommissioned gate below doesn't apply (comparing a decommissioned
    // device's last-known data is legitimate). The menu gates on a 2-4
    // selection, but that invariant isn't enforced here: the network-row
    // filter above can shrink the set below 2 (a 1-device "comparison" is
    // useless — refuse it with an explanation), and the slice caps at
    // DeviceCompare's 4-device limit rather than trusting the caller.
    if (action === 'compare') {
      if (selectedDevices.length < 2) {
        showToast({ type: 'error', message: t('devicesPage.toasts.compareNeedsTwo') });
        return;
      }
      const ids = selectedDevices.slice(0, 4).map(d => d.id);
      void navigateTo(`/devices/compare?ids=${ids.join(',')}`);
      return;
    }

    // #14375: Lock acts only where the agent can lock the signed-in session.
    // macOS and agents older than the helper-based lock are skipped, with the
    // reason, before the confirm, so its count is the devices that will lock.
    // The API applies the same rule and reports any it skips in the result.
    if (action === 'lock') {
      const { eligible, skipped } = partitionLockTargets(selectedDevices);
      const skippedCount = lockSkipTotal(skipped);
      if (eligible.length === 0) {
        showToast({
          type: 'error',
          message: t('devicesPage.toasts.lockNoneSupported', { reasons: lockSkipReasons(skipped, t) }),
        });
        return;
      }
      if (skippedCount > 0) {
        showToast({
          type: 'warning',
          message: t('devicesPage.toasts.lockSkipped', { count: skippedCount, reasons: lockSkipReasons(skipped, t) }),
        });
      }
      selectedDevices = eligible;
    }

    // Decommissioned gate (#2465). For the agent-command actions in this Set,
    // commands are QUEUED, not delivered live: the API refuses exactly one
    // status — `decommissioned` — and any other device (offline included) has
    // its command stored `pending` and run on its next check-in. So gate on
    // `decommissioned` ONLY. Filtering to `status === 'online'` here would look
    // like the obvious fix and would in fact discard commands the backend
    // would have honoured — see the verified API contract in
    // bulkActionGating.ts before "tightening" this.
    //
    // `decommission` (bulk Remove) is ALSO in this Set, but not for a queued-
    // command reason — it dispatches an immediate `DELETE`, not an agent
    // command. It is gated here to skip devices that are already removed, so
    // they don't 400 the batch. See the full explanation on
    // DECOMMISSION_BLOCKED_BULK_ACTIONS in bulkActionGating.ts.
    //
    // Decommissioned rows are hidden by default, but a status filter that
    // includes them (or the #2251 "show" hint) puts them back in reach of a
    // select-all, which is how they land in a mixed batch.
    if (DECOMMISSION_BLOCKED_BULK_ACTIONS.has(action)) {
      const eligibleDevices = selectedDevices.filter(d => isCommandQueueable(d.status));
      const skippedDecommissionedCount = selectedDevices.length - eligibleDevices.length;

      if (eligibleDevices.length === 0) {
        showToast({
          type: 'error',
          message: t('devicesPage.toasts.bulkAllDecommissioned', { count: selectedDevices.length }),
        });
        return;
      }
      if (skippedDecommissionedCount > 0) {
        setPendingDecommissionedSkip({
          action,
          devices: eligibleDevices,
          skippedCount: skippedDecommissionedCount,
          totalCount: selectedDevices.length,
        });
        return;
      }
    }

    if (CONFIRM_REQUIRED_BULK_COMMANDS.has(action)) {
      setPendingBulkCommand({ action, devices: selectedDevices });
      return;
    }

    await runBulkAction(action, selectedDevices);
  };

  // Executes a bulk action against an already-vetted device set (network rows
  // dropped, decommissioned targets filtered + confirmed). Offline devices are
  // deliberately still IN this set: for the queued agent-command actions, an
  // offline device's command queues and runs on reconnect; for bulk Remove
  // (`decommission`), an offline device is removed immediately (`DELETE`, not
  // a queued command) — see DECOMMISSION_BLOCKED_BULK_ACTIONS in
  // bulkActionGating.ts. Entered either directly from handleBulkAction
  // (nothing to skip) or from the decommissioned-skip confirm. `restartAnswer`
  // is the confirm's "Don't suspend BitLocker this time" (#13204), sent only
  // with a restart.
  const runBulkAction = async (action: string, selectedDevices: Device[], restartAnswer?: RestartBitLockerOptions) => {
    if (!canActOnDevices(selectedDevices)) return;
    if (actionInProgress || selectedDevices.length === 0) return;

    const deviceIds = selectedDevices.map(d => d.id);
    const deviceCount = selectedDevices.length;

    if (action === 'run-script') {
      openScriptPicker(selectedDevices);
      return;
    }

    // #9796: the bulk bar already disables this item for a mixed-org or
    // over-cap selection (bulkMoveSiteBlock); re-checked here because this
    // funnel must not trust its callers. Never chunked past the cap — that
    // would be the client loop spec Decision 5 rejected.
    if (action === 'move-site') {
      const block = bulkMoveSiteBlock(selectedDevices);
      if (block === 'mixed_org') {
        showToast({ type: 'error', message: t('deviceList.moveSiteMixedOrgs') });
        return;
      }
      if (block === 'over_cap') {
        showToast({ type: 'error', message: t('deviceList.moveSiteOverCap', { count: BULK_SITE_MOVE_CAP }) });
        return;
      }
      if (block === 'no_agents') {
        showToast({ type: 'error', message: t('devicesPage.toasts.agentOnlyAction') });
        return;
      }
      setMoveSiteTarget({ kind: 'bulk', devices: bulkMoveSiteAgents(selectedDevices) });
      return;
    }

    // #9866: same defence-in-depth as move-site — the bulk bar disables these
    // for a mixed-org / over-cap selection; re-checked because this funnel
    // must not trust its callers. Never chunked past the cap.
    if (action === 'add-to-group' || action === 'remove-from-group') {
      const block = bulkGroupMembershipBlock(selectedDevices);
      if (block === 'mixed_org') {
        showToast({ type: 'error', message: t('deviceList.moveSiteMixedOrgs') });
        return;
      }
      if (block === 'over_cap') {
        showToast({ type: 'error', message: t('deviceList.groupMembershipOverCap', { count: BULK_GROUP_MEMBERSHIP_CAP }) });
        return;
      }
      if (block === 'no_agents') {
        showToast({ type: 'error', message: t('devicesPage.toasts.agentOnlyAction') });
        return;
      }
      setGroupMembershipTarget({
        mode: action === 'add-to-group' ? 'add' : 'remove',
        devices: bulkMoveSiteAgents(selectedDevices),
      });
      return;
    }

    if (action === 'deploy-software') {
      // Carry the bulk selection into the deploy wizard via the hash (#2866);
      // SoftwareCatalog consumes #deploy=<id>,... and opens the wizard with
      // those devices pre-selected. Cap at 200 ids for URL-length safety —
      // 200 UUIDs is ~7.4 KB, close to common ~8 KB URL limits.
      let deployIds = deviceIds;
      if (deployIds.length > 200) {
        console.warn(
          `deploy-software: truncating selection from ${deployIds.length} to 200 devices (URL-length safety)`,
        );
        deployIds = deployIds.slice(0, 200);
      }
      void navigateTo(`/software#deploy=${deployIds.join(',')}`);
      return;
    }

    // vm_host (#2308): needs a host decision first — open the picker modal;
    // the POST happens in handleVmHostConfirm once a host is chosen.
    if (action === 'link-vm-host') {
      if (deviceIds.length < 2) {
        showToast({ type: 'error', message: 'Select at least two devices — one host server and its guest VMs.' });
        return;
      }
      // #13493: when the selection extends an existing group, its host is
      // already fixed — add the rest as guests without offering a host choice.
      const plan = planLinkSelection(selectedDevices, 'vm_host');
      if (plan.action === 'error') {
        showToast({ type: 'error', message: linkSelectionErrorMessage(plan, 'vm_host') });
        return;
      }
      if (plan.action === 'add') {
        setActionInProgress(true);
        try {
          await addSelectionToLinkGroup(plan, 'vm_host');
        } finally {
          setActionInProgress(false);
        }
        return;
      }
      setVmHostPickerDevices(selectedDevices);
      return;
    }

    try {
      setActionInProgress(true);

      switch (action) {
        case 'link-multiboot': {
          if (deviceIds.length < 2) {
            showToast({ type: 'error', message: t('devicesPage.toasts.selectTwoForMultiboot') });
            break;
          }
          // #13493: extend an existing multiboot group instead of a create
          // the API would refuse with 409.
          const plan = planLinkSelection(selectedDevices, 'multiboot');
          if (plan.action === 'error') {
            showToast({ type: 'error', message: linkSelectionErrorMessage(plan, 'multiboot') });
            break;
          }
          if (plan.action === 'add') {
            await addSelectionToLinkGroup(plan, 'multiboot');
            break;
          }
          await linkDevicesMultiboot(deviceIds);
          showToast({
            type: 'success',
            message: t('devicesPage.toasts.multibootLinked', { count: deviceCount }),
          });
          await refreshDevices();
          break;
        }

        case 'reboot':
        case 'reboot_safe_mode':
        case 'shutdown':
        case 'lock': {
          const restartOptions = restartBitLockerOptions(action, restartAnswer);
          const result = await (restartOptions
            ? sendBulkCommand(deviceIds, action, undefined, restartOptions)
            : sendBulkCommand(deviceIds, action));
          const successCount = result.commands?.length ?? 0;
          const failedCount = result.failed?.length ?? 0;
          // #14375: lock's skips (unsupported OS or agent) are reported apart
          // from refresh-style "already pending" ones, each with its reason.
          const lockSkips = lockSkipCountsFromResult(result.skipped);
          const lockSkippedCount = lockSkipTotal(lockSkips);
          const skippedCount = (result.skipped?.length ?? 0) - lockSkippedCount;
          // #5128 W2 — queuedOffline is a subset of `commands`: those devices
          // were offline, so the command was persisted but not delivered yet.
          const queuedCount = result.queuedOffline?.length ?? 0;
          const bulkLabel = action === 'reboot_safe_mode'
            ? t('devicesPage.actions.rebootSafeMode')
            : t(/* i18n-dynamic */ `devicesPage.actions.${action}`, { defaultValue: action.charAt(0).toUpperCase() + action.slice(1) });
          const skippedTail = (skippedCount > 0 ? t('devicesPage.toasts.alreadyPendingTail', { count: skippedCount }) : '')
            + (lockSkippedCount > 0
              ? t('devicesPage.toasts.lockUnsupportedTail', { count: lockSkippedCount, reasons: lockSkipReasons(lockSkips, t) })
              : '');
          const queuedTail = queuedCount === 0
            ? ''
            : action === 'lock'
              // #14375: an offline lock waits a few minutes, then expires.
              ? t('devicesPage.toasts.lockQueuedOfflineTail', { count: queuedCount, minutes: LOCK_OFFLINE_WAIT_MINUTES })
              : t('devicesPage.toasts.queuedOfflineTail', { count: queuedCount });

          if (failedCount === 0) {
            showToast({
              // Nothing sent because every device was skipped is not a success.
              type: successCount === 0 && lockSkippedCount > 0 ? 'warning' : 'success',
              message: t('devicesPage.toasts.bulkCommandSent', { action: bulkLabel, count: successCount, queuedTail, skippedTail }),
            });
          } else {
            const failureSummary = summarizeBulkCommandFailures(result.failed ?? []);
            showToast({
              type: 'error',
              message: t('devicesPage.toasts.bulkCommandPartialFailed', {
                action: bulkLabel,
                count: successCount,
                queuedTail,
                skippedTail,
                failed: failedCount,
                failureSummary,
              }),
            });
          }
          break;
        }

        // RMM-QA-176 D2/D10: the two halves are no longer symmetric, so they
        // no longer share a case. ENTRY is ONE server-side call under ONE
        // step-up grant (POST /devices/bulk/maintenance) — the old N-single-
        // calls loop would demand N grants and 403 on every one of them, and
        // it had no way to collect the now-required reason. EXIT is un-gated
        // and stays a loop, because there is no bulk exit route (ending
        // suppression needs no batching).
        case 'maintenance-on': {
          setMaintenanceDialogDevices(selectedDevices);
          break;
        }

        case 'maintenance-off': {
          const mLabel = t('devicesPage.progress.disablingMaintenance');
          setBulkProgress({ current: 0, total: deviceCount, label: mLabel });
          let mDone = 0;
          const mFailed: string[] = [];
          // Per-device try/catch: one device 404'ing/erroring must NOT abort
          // the batch and silently skip every device after it. Collect the
          // failures and report them in a single summary toast (#1322).
          for (const device of selectedDevices) {
            try {
              await exitMaintenanceMode(device.id);
            } catch {
              mFailed.push(device.hostname || device.id);
            }
            mDone++;
            setBulkProgress({ current: mDone, total: deviceCount, label: mLabel });
          }
          setBulkProgress(null);
          const mSucceeded = deviceCount - mFailed.length;
          const mVerb = t('devicesPage.maintenanceVerb.off');
          if (mFailed.length === 0) {
            showToast({ type: 'success', message: t('devicesPage.toasts.bulkMaintenanceSuccess', { count: mSucceeded, verb: mVerb }) });
          } else if (mSucceeded === 0) {
            showToast({ type: 'error', message: t('devicesPage.toasts.bulkMaintenanceAllFailed', { count: mFailed.length, devices: summarizeFailedDevices(mFailed) }) });
          } else {
            showToast({ type: 'error', message: t('devicesPage.toasts.bulkMaintenanceSomeFailed', { count: mSucceeded, verb: mVerb, failed: mFailed.length, devices: summarizeFailedDevices(mFailed) }) });
          }
          await refreshDevices();
          break;
        }

        case 'decommission': {
          // Ask the agent question once for the whole selection (#3987). The
          // actual DELETE loop runs in runBulkRemove once the dialog confirms.
          // `return` inside `try` still runs the `finally` that clears
          // actionInProgress, so the dialog's own Confirm is not dead on arrival.
          setPendingBulkRemove(selectedDevices);
          return;
        }

        case 'restore': {
          // #2787. Synchronous: the API returns the final per-device outcome,
          // so there is nothing to poll. Emitted by the bulk bar ONLY for an
          // all-removed selection (REMOVED_ONLY_BULK_ACTIONS).
          const result = await bulkRestoreDevices(deviceIds);
          const dispatched = result.succeeded.filter(r => r.uninstallAlreadyDispatched).length;
          // Devices refused at the partner device limit: say so, in the API's
          // own words, instead of leaving only a failure count.
          const limitRefusal = result.failed.find(f => f.code === 'DEVICE_LIMIT_REACHED');
          const failureDetail = limitRefusal ? { detail: limitRefusal.message } : {};
          if (result.failed.length === 0) {
            showToast({ type: 'success', message: t('devicesPage.toasts.bulkRestored', { count: result.succeeded.length }) });
          } else if (result.succeeded.length === 0) {
            showToast({ type: 'error', message: t('devicesPage.toasts.bulkRestoreAllFailed', { count: result.failed.length }), ...failureDetail });
          } else {
            showToast({ type: 'error', message: t('devicesPage.toasts.bulkRestoreSomeFailed', { count: result.succeeded.length, failed: result.failed.length }), ...failureDetail });
          }
          // A SEPARATE toast, deliberately: the device row came back, but those
          // machines had already been handed the uninstall and may be gone.
          // Folding it into the success line would let it read as "all fine".
          if (dispatched > 0) {
            showToast({ type: 'warning', message: t('devicesPage.toasts.bulkRestoreUninstallAlreadySent', { count: dispatched }) });
          }
          await refreshDevices();
          break;
        }

        case 'permanent-delete': {
          // Confirm first — this is the only irreversible bulk action, and the
          // dialog makes the operator type the count. runBulkPurge starts the
          // job. Prune to rows still present in the current fetch: the
          // selection persists across filter changes, so a stale id would be
          // rejected by the API and counted against the typed total.
          const present = new Set([...devices.map(d => d.id), ...listV2MatchingIds.current]);
          setPendingBulkPurge(selectedDevices.filter(d => present.has(d.id)));
          return;
        }

        case 'wake': {
          // One round-trip; server iterates per-device with relay-pick per LAN
          // and returns per-device outcome. We render one summary toast
          // grouped by failure code so a 50-device bulk doesn't spam 50
          // toasts.
          // #10838: the server decided which devices may show Wake; a device
          // with `wakeAvailability.show === false` is never sent, and the toast
          // says how many were left out for policy.
          const wakeEligible = selectedDevices.filter(d => d.wakeAvailability?.show !== false);
          // A device whose policy lookup failed is hidden too, but that is a
          // transient failure (retry), not a policy decision: count it apart.
          const lookupFailed = selectedDevices.filter(d => d.wakeAvailability?.state === 'lookup_failed').length;
          const policySkipped = selectedDevices.length - wakeEligible.length - lookupFailed;
          if (wakeEligible.length === 0) {
            const blocked = [
              policySkipped > 0 ? t('devicesPage.toasts.bulkWakeAllBlockedByPolicy', { count: policySkipped }) : '',
              lookupFailed > 0 ? t('devicesPage.toasts.bulkWakeAllLookupFailed', { count: lookupFailed }) : '',
            ].filter(Boolean);
            showToast({ type: 'warning', message: blocked.join('. ') });
            break;
          }
          try {
            const wakeIds = wakeEligible.map(d => d.id);
            const summary = await runAction<BulkWakeSummary>({
              request: () => requestBulkWakeCommand(wakeIds),
              onUnauthorized: handleSessionExpired,
              errorFallback: t('devicesPage.toasts.bulkActionFailed', { action: 'wake' }),
            });
            const baseMessage = t('devicesPage.toasts.bulkWakeResult', {
              sent: summary.succeeded.length,
              skipped: summary.failed.length,
            });
            const policyNote = [
              policySkipped > 0 ? t('devicesPage.toasts.bulkWakePolicySkipped', { count: policySkipped }) : '',
              lookupFailed > 0 ? t('devicesPage.toasts.bulkWakeLookupFailedSkipped', { count: lookupFailed }) : '',
            ].filter(Boolean).join('. ');
            const message = summary.failed.length
              ? `${baseMessage}: ${summarizeBulkWakeFailures(summary.failed)}`
              : baseMessage;
            const failedType = summary.failed.some(failure => failure.code !== 'TARGET_ONLINE')
              ? (summary.succeeded.length ? 'warning' : 'error')
              : 'success';
            showToast({
              type: failedType === 'success' && (policySkipped > 0 || lookupFailed > 0) ? 'warning' : failedType,
              message: policyNote ? `${message}. ${policyNote}` : message,
            });
          } catch (err) {
            if (err instanceof ActionError) break; // runAction already handled feedback, including 401.
            throw err;
          }
          break;
        }

        default:
          showToast({ type: 'error', message: t('devicesPage.toasts.unknownBulkAction', { action }) });
      }
    } catch (err) {
      showToast({ type: 'error', message: err instanceof Error ? err.message : t('devicesPage.toasts.bulkActionFailed', { action }) });
    } finally {
      setActionInProgress(false);
    }
  };

  // -------------------------------------------------------------------------
  // #2787: the second half of bulk Delete permanently.
  //
  // The API returns 202 the moment the job is queued, so the only way the
  // operator learns the outcome is this poll. It is deliberately shaped like
  // MergeOrgModal's: a token ref invalidates a superseded chain so a tick
  // already in flight cannot land its result over a newer run's (or after
  // unmount), and every terminal state stops the chain explicitly rather than
  // relying on the next tick not being scheduled.
  // -------------------------------------------------------------------------
  // One sentence per refusal code, each already carrying its count and the
  // "skipped" wording, so the toast templates never repeat or nest it.
  const describePurgeSkips = useCallback(
    (byCode: Record<string, number>) =>
      Object.entries(byCode)
        .map(([code, count]) =>
          code === 'UNINSTALL_NOT_CONFIRMED'
            ? t('devicesPage.toasts.bulkPurgeSkipUninstallNotConfirmed', { count })
            : t('devicesPage.toasts.bulkPurgeSkipOther', { count, code }),
        )
        .join(' '),
    [t],
  );

  const stopPurgePolling = useCallback(() => {
    if (purgePollTimeoutRef.current !== null) {
      clearTimeout(purgePollTimeoutRef.current);
      purgePollTimeoutRef.current = null;
    }
    purgePollTokenRef.current += 1;
  }, []);

  useEffect(() => stopPurgePolling, [stopPurgePolling]);

  const pollPurgeRun = useCallback(
    async (jobId: string, token: number) => {
      const scheduleNextTick = () => {
        if (purgePollTokenRef.current !== token) return; // superseded meanwhile
        purgePollTimeoutRef.current = setTimeout(
          () => void pollPurgeRun(jobId, token),
          PURGE_POLL_INTERVAL_MS,
        );
      };

      let run: Awaited<ReturnType<typeof fetchPurgeRun>>;
      try {
        run = await fetchPurgeRun(jobId);
      } catch {
        // A transient blip is not a failed purge — the job is running in the
        // worker either way. Retry on the next tick.
        scheduleNextTick();
        return;
      }
      if (purgePollTokenRef.current !== token) return; // stale — drop silently

      if (run.state === 'completed') {
        stopPurgePolling();
        const purged = run.result?.purged.length ?? 0;
        const skipped = run.result?.skipped ?? [];
        if (skipped.length === 0) {
          showToast({ type: 'success', message: t('devicesPage.toasts.bulkPurgeDone', { count: purged }) });
        } else {
          // Group by refusal code: a 50-device run with 40 UNINSTALL_PENDING
          // must not become 40 toasts, and a bare count would hide WHY.
          const byCode: Record<string, number> = {};
          for (const s of skipped) byCode[s.code] = (byCode[s.code] ?? 0) + 1;
          const reasons = describePurgeSkips(byCode);
          showToast({
            type: 'warning',
            message: purged === 0
              ? t('devicesPage.toasts.bulkPurgeNoneDeleted', { reasons })
              : t('devicesPage.toasts.bulkPurgeDoneWithSkips', { count: purged, skipped: skipped.length, reasons }),
          });
        }
        await refreshDevices();
        return;
      }

      if (run.state === 'failed') {
        stopPurgePolling();
        showToast({
          type: 'error',
          message: t('devicesPage.toasts.bulkPurgeFailed', {
            reason: run.failedReason ?? t('devicesPage.toasts.bulkActionFailed', { action: 'permanent-delete' }),
          }),
        });
        // The job may have deleted some devices before failing, so the list is
        // stale either way.
        await refreshDevices();
        return;
      }

      scheduleNextTick(); // 'waiting' | 'active' | 'delayed'
    },
    [describePurgeSkips, refreshDevices, stopPurgePolling, t],
  );

  const runBulkPurge = async (targets: Device[]) => {
    if (!canActOnDevices(targets)) return;
    if (targets.length === 0) return;
    setActionInProgress(true);
    try {
      const started = await startBulkPurge(targets.map(d => d.id));
      showToast({ type: 'success', message: t('devicesPage.toasts.bulkPurgeStarted', { count: started.accepted }) });
      if (started.rejected.length > 0) {
        // A partial rejection is NOT an error — the accepted devices are being
        // deleted. Say which ones were left out and why, or they silently
        // survive a delete the operator believes they ordered.
        const byCode: Record<string, number> = {};
        for (const r of started.rejected) byCode[r.code] = (byCode[r.code] ?? 0) + 1;
        // The success toast above already says how many are being deleted;
        // nothing is deleted yet, so this one names only what was left out.
        showToast({ type: 'warning', message: describePurgeSkips(byCode) });
      }
      stopPurgePolling(); // drop anything from a previous run
      const token = purgePollTokenRef.current;
      purgePollTimeoutRef.current = setTimeout(
        () => void pollPurgeRun(started.jobId, token),
        PURGE_POLL_INTERVAL_MS,
      );
    } catch (err) {
      showToast({
        type: 'error',
        message: err instanceof Error ? err.message : t('devicesPage.toasts.bulkActionFailed', { action: 'permanent-delete' }),
      });
    } finally {
      setActionInProgress(false);
    }
  };

  // #3987: the second half of bulk Remove. runBulkAction's `decommission` case
  // only opens RemoveDeviceDialog; this runs once the operator has answered the
  // agent question, with the SAME answer applied to every device in the batch.
  const runBulkRemove = async (selectedDevices: Device[], choice: { uninstallAgent: boolean }) => {
    if (!canActOnDevices(selectedDevices)) return;
    if (selectedDevices.length === 0) return;
    setActionInProgress(true);
    try {
      const result = await bulkDecommissionDevices(
        selectedDevices.map(d => ({ id: d.id, hostname: d.hostname })),
        choice,
      );
      if (result.failed.length === 0) {
        showToast({ type: 'success', message: t('devicesPage.toasts.bulkDecommissioned', { count: result.succeeded }) });
      } else if (result.succeeded === 0) {
        showToast({
          type: 'error',
          message: t('devicesPage.toasts.bulkDecommissionAllFailed', {
            count: result.failed.length,
            devices: summarizeFailedDevices(result.failed.map(f => f.hostname)),
          }),
        });
      } else {
        showToast({
          type: 'error',
          message: t('devicesPage.toasts.bulkDecommissionFailed', {
            count: result.succeeded,
            failed: result.failed.length,
            devices: summarizeFailedDevices(result.failed.map(f => f.hostname)),
          }),
        });
      }
      await refreshDevices();
    } catch (err) {
      showToast({ type: 'error', message: err instanceof Error ? err.message : t('devicesPage.toasts.bulkActionFailed', { action: 'decommission' }) });
    } finally {
      setActionInProgress(false);
    }
  };

  // Manual asset bulk delete (#4622 W04). No bulk API route exists for this —
  // a per-item DELETE loop, same shape as maintenance-off above: one item's
  // failure must not abort the batch or silently skip everything after it.
  // Each mutator carries requireMfa(), so a session missing MFA fails every
  // item with the same MFA_REQUIRED code — collected once into its own
  // friendly toast rather than repeated per-device.
  const runBulkDeleteManual = async (selectedDevices: Device[]) => {
    if (selectedDevices.length === 0) return;
    setActionInProgress(true);
    let mfaBlocked = false;
    const failed: string[] = [];
    try {
      for (const device of selectedDevices) {
        try {
          const resp = await fetchWithAuth(`/devices/manual/${device.id}`, { method: 'DELETE' });
          if (resp.status === 401) {
            handleSessionExpired();
            return;
          }
          if (!resp.ok) {
            const body = await resp.json().catch(() => null);
            if (resp.status === 403 && body && (body as { code?: string }).code === 'MFA_REQUIRED') {
              mfaBlocked = true;
            }
            failed.push(device.hostname || device.id);
          }
        } catch (err) {
          // Logged (not silent) — MFA detection above only inspects the
          // response shape, so a network failure or a non-JSON error body
          // would otherwise be invisible beyond "one of N failed".
          console.warn(`[DevicesPage] delete-manual failed for ${device.id}:`, err);
          failed.push(device.hostname || device.id);
        }
      }
      const succeeded = selectedDevices.length - failed.length;
      if (mfaBlocked) {
        showToast({ type: 'error', message: t('devicesPage.toasts.mfaRequired') });
      } else if (failed.length === 0) {
        showToast({ type: 'success', message: t('devicesPage.toasts.bulkManualDeleted', { count: succeeded }) });
      } else if (succeeded === 0) {
        showToast({
          type: 'error',
          message: t('devicesPage.toasts.bulkManualDeleteAllFailed', { count: failed.length, devices: summarizeFailedDevices(failed) }),
        });
      } else {
        showToast({
          type: 'error',
          message: t('devicesPage.toasts.bulkManualDeleteSomeFailed', { succeeded, failed: failed.length, devices: summarizeFailedDevices(failed) }),
        });
      }
      await refreshDevices();
    } catch (err) {
      // Mirrors runBulkAction/runBulkPurge/runBulkRemove above: anything that
      // throws AFTER the per-item loop (t(), summarizeFailedDevices(),
      // refreshDevices()) must still surface a toast, or a hard, no-undo
      // delete of several assets reports nothing at all to the operator.
      showToast({ type: 'error', message: err instanceof Error ? err.message : t('devicesPage.toasts.bulkActionFailed', { action: 'delete-manual' }) });
    } finally {
      setActionInProgress(false);
    }
  };

  // The org context itself failed to load (#4147 review). Falling through would
  // fetch with no orgId, and the API reads an absent orgId as "every accessible
  // org" — so a transient /orgs/organizations failure would quietly render a
  // cross-tenant device list indistinguishable from a real org-scoped one
  // (ContextScopeLine deliberately does NOT let the error state read as fleet
  // view, so nothing on screen would say otherwise). Surface it instead, via
  // the shared state whose Retry re-runs the org resolution — which doubles as
  // the escape hatch when the context is stuck. Same treatment as DiscoveryPage
  // and MonitoringAssetsDashboard. Only reachable when there is NO selection at
  // all: deriveOrgScope gives a concrete currentOrgId precedence over a later
  // refetch failure, so a warm session keeps working.
  // #5265: AddNetworkAssetModal's post-create hand-off panel
  // (data-testid="asset-post-create") lets a tech add an HTTP check right
  // after creating the asset. onCreated fires refreshDevices(), which flips
  // `loading` back to true — and every branch below is a SEPARATE `return`,
  // so if the modal were only rendered inside the final (non-loading) branch,
  // that `loading` flip would unmount it along with everything else,
  // resetting AddNetworkAssetModal's internal `createdAsset` state to null
  // and losing the hand-off panel the tech was just shown. Hoisting the modal
  // into a Fragment that wraps EVERY branch — always at the same child
  // position — keeps it mounted across the refresh; only the second child
  // (skeleton / error / real content) swaps out underneath it. Covered by
  // DevicesPage.postCreateHandoff.test.tsx ("keeps the network-asset modal mounted...").
  // #9035: the list/grid toggle lives in each view's header strip (the table's
  // for list, the grid's own for grid) instead of the page header.
  const collapseLinkedItem = useCollapseLinkedProfilesItem('devices-page-collapse-linked');
  // Offline boot profiles fold out of sight only where the earlier list
  // folded them: this page and an organization's Devices list (#14464), and a
  // site's (#14516), both pinned lists.
  const multibootGroups = !hosted;
  // A pinned list folds by the same setting but has no page header, so its
  // "More actions" menu rides at the end of the list's toolbar (#14506).
  const pinnedListMenu = pinned && multibootGroups ? (
    <ActionMenu
      label={t('devicesPage.moreActions')}
      testId="devices-page-more"
      triggerClassName="flex h-8 w-8 items-center justify-center rounded-md border transition hover:bg-muted"
      items={[collapseLinkedItem]}
    />
  ) : undefined;
  const viewToggle = (
    <div className="flex rounded-md border">
      <button
        type="button"
        onClick={() => chooseViewMode('list')}
        aria-pressed={viewMode === 'list'}
        className={`flex h-8 w-8 items-center justify-center rounded-l-md transition ${
          viewMode === 'list' ? 'bg-muted' : 'hover:bg-muted/50'
        }`}
        title={t('devicesPage.listView')}
        aria-label={t('devicesPage.listView')}
      >
        <List className="h-4 w-4" />
      </button>
      <button
        type="button"
        onClick={() => chooseViewMode('grid')}
        aria-pressed={viewMode === 'grid'}
        className={`flex h-8 w-8 items-center justify-center rounded-r-md transition ${
          viewMode === 'grid' ? 'bg-muted' : 'hover:bg-muted/50'
        }`}
        title={t('devicesPage.gridView')}
        aria-label={t('devicesPage.gridView')}
      >
        <Grid className="h-4 w-4" />
      </button>
    </div>
  );
  // The new list reads its own rows and hands each page here,
  // so this page's handlers and dialogs act on them as they do on the old list's.
  const ownListContext = useMemo<DeviceListContext>(
    () =>
      orgScope.status === 'resolved' && orgScope.scope === 'org' && orgScope.orgId
        ? ({ scope: 'org', orgId: orgScope.orgId } as const)
        : ({ scope: 'all' } as const),
    [orgScope.status, orgScope.scope, orgScope.orgId],
  );
  // A hosted list runs in its page's context.
  const listV2Context: DeviceListContext = hosted?.context ?? ownListContext;
  const hostRowsLoaded = hosted?.list.onRowsLoaded;
  const handleListV2RowsLoaded = useCallback((rows: DeviceRow[]) => {
    const loaded = new Map(rows.map((row) => [row.id, deviceRowToLegacyDevice(row)]));
    setDevices((prev) => [...prev.filter((d) => !loaded.has(d.id)), ...loaded.values()]);
    hostRowsLoaded?.(rows);
  }, [hostRowsLoaded]);
  const hostAccessDenied = hosted?.list.onAccessDenied;
  const handleListV2AccessDenied = useCallback((denied: boolean) => {
    setListV2Denied(denied);
    hostAccessDenied?.(denied);
  }, [hostAccessDenied]);
  // Every bulk action the new list offers goes to this page's bulk handler
  // (which also serves a single row), under the id that handler uses.
  // Compare only while it is previewed.
  // Deploy software opens the Software page, which works in the switcher's
  // organization: a pinned list offers it only when that is the list's own,
  // or all organizations (#14310).
  const deployLeavesListOrg = pinnedOrgId !== null && switcherOrgId !== null && switcherOrgId !== pinnedOrgId;
  const listV2Handlers: Partial<Record<DeviceActionId, DeviceRowsHandler>> = Object.fromEntries(
    DEVICE_STANDARD_BULK_ACTION_IDS
      .filter((id) => id !== 'compare' || compareAvailable)
      .filter((id) => id !== 'deploy-software' || !deployLeavesListOrg)
      .map((id) => [
        id,
        (rows: DeviceRow[]) => handleBulkAction(gatingActionId(id), rows.map(deviceRowToLegacyDevice)),
      ]),
  );
  for (const id of ['connect', 'connect-with', 'terminal', 'edit-details'] as const) {
    listV2Handlers[id] = ([row]) => handleDeviceAction(id, deviceRowToLegacyDevice(row));
  }
  // "All matching" on the new list: the server resolved and the user confirmed
  // the ids, so they go to this page's handlers as rows. A device on a page the
  // list never showed is described only by what the resolution guarantees: its
  // class, its organization when the action needs one organization (the list's
  // organization, a listed row's, or the site the resolution gave), and for a
  // site move its current site.
  const handleListV2Matching: DeviceMatchingHandler = async (id, { deviceIds, knownRows, moveFacts, bitLockerChoice }) => {
    // The list's dialog has closed on the user's confirm: never end in silence.
    if (actionInProgress) {
      showToast({ type: 'error', message: t('devicesPage.toasts.matchingBusy') });
      return;
    }
    if (deviceIds.length === 0) {
      showToast({ type: 'error', message: t('devicesPage.toasts.agentOnlyAction') });
      return;
    }
    const limits = DEVICE_BULK_ACTIONS[id];
    const known = new Map(knownRows.map((row) => [row.id, deviceRowToLegacyDevice(row)]));
    const siteById = new Map((moveFacts ?? []).map((fact) => [fact.id, fact.siteId]));
    const firstSite = moveFacts?.[0]?.siteId;
    const sharedOrgId =
      (listV2Context.scope === 'org' ? listV2Context.orgId : null) ??
      knownRows[0]?.orgId ??
      (firstSite ? sites.find((site) => site.id === firstSite)?.orgId : undefined) ??
      null;
    if (limits.sameOrg && !sharedOrgId) {
      showToast({ type: 'error', message: t('devicesPage.toasts.matchingOrgUnknown') });
      return;
    }
    const deviceClass = limits.classes.includes('agent') ? 'agent' : 'manual';
    const targets: Device[] = deviceIds.map((deviceId) => {
      const base: Device = known.get(deviceId) ?? {
        id: deviceId,
        deviceClass,
        hostname: deviceId,
        os: '' as Device['os'],
        osVersion: '',
        status: 'unknown' as Device['status'],
        cpuPercent: 0,
        ramPercent: 0,
        lastSeen: '',
        orgId: limits.sameOrg || listV2Context.scope === 'org' ? (sharedOrgId ?? '') : '',
        orgName: '',
        siteId: '',
        siteName: '',
        agentVersion: '',
        tags: [],
      };
      const siteId = siteById.get(deviceId);
      return siteId ? { ...base, siteId } : base;
    });
    listV2MatchingIds.current = new Set(deviceIds);
    if (id === 'delete-manual') {
      setPendingBulkDeleteManual(targets);
      return;
    }
    if (id === 'send-message') {
      setMessageDevices(targets);
      return;
    }
    // The confirm dialog of the list stood in for the page's own: the server
    // already left out the classes and statuses the action skips. It also
    // asked the restart's BitLocker question (#13204).
    await runBulkAction(gatingActionId(id), targets, bitLockerChoice ? { bitLockerChoice } : undefined);
  };
  const headingScope =
    orgScope.status !== 'resolved'
      ? null
      : orgScope.scope === 'all'
        ? t('common:layout.org.allOrganizations')
        : (orgScope.org?.name ?? null);
  const addNetworkAssetModal = (
    <AddNetworkAssetModal
      isOpen={showAddNetworkAsset && canWriteDevices && !inHost}
      onClose={() => {
        setDevicesDialogHash(null);
        setShowAddNetworkAsset(false);
      }}
      onCreated={() => { void refreshDevices(); }}
    />
  );

  // A hosted list runs in its page's own context: the switcher's failure leaves
  // only this page's pickers empty, never the host's list.
  if (orgContextFailed && !hosted) {
    return (
      <>
        {addNetworkAssetModal}
        <OrgLoadFailedState error={orgScope.error} />
      </>
    );
  }

  if (loading) {
    return (
      <>
        {addNetworkAssetModal}
        <div className="space-y-6">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="h-6 w-32 rounded bg-muted animate-pulse mb-2" />
              <div className="h-4 w-48 rounded bg-muted animate-pulse" />
            </div>
            <div className="flex items-center gap-3">
              <div className="h-10 w-20 rounded-md bg-muted animate-pulse" />
              <div className="h-10 w-28 rounded-md bg-muted animate-pulse" />
            </div>
          </div>
          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <div className="flex items-center justify-between mb-6">
              <div className="h-5 w-20 rounded bg-muted animate-pulse" />
              <div className="h-10 w-56 rounded-md bg-muted animate-pulse" />
            </div>
            <div className="space-y-0 divide-y">
              {[1, 2, 3, 4, 5].map(i => (
                <div key={i} className="flex items-center gap-4 py-3">
                  <div className="h-4 w-4 rounded bg-muted animate-pulse" />
                  <div className="h-4 w-40 rounded bg-muted animate-pulse" />
                  <div className="h-4 w-20 rounded bg-muted animate-pulse" />
                  <div className="h-4 w-16 rounded bg-muted animate-pulse" />
                  <div className="hidden md:block h-4 w-16 rounded bg-muted animate-pulse" />
                  <div className="hidden md:block h-4 w-16 rounded bg-muted animate-pulse" />
                  <div className="h-4 w-20 rounded bg-muted animate-pulse" />
                </div>
              ))}
            </div>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      {addNetworkAssetModal}
      <div className="space-y-6">
      {/* A pinned or hosted list sits inside its host page, which has its own header. */}
      {!inHost && (
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        {/* #14316: the title takes the room the buttons leave; the buttons keep their size. */}
        <div className="min-w-0 flex-1">
          {/* #9035: the scope rides in the heading instead of a separate
              layout line above the banner (ContextScopeLine skips /devices). */}
          <h1 data-testid="devices-heading" className="text-xl font-semibold tracking-tight">
            {t('devicesPage.title')}
            {headingScope && (
              <span data-testid="devices-heading-scope" className="font-normal text-muted-foreground">
                {' · '}
                {headingScope}
              </span>
            )}
          </h1>
          <p className="text-muted-foreground">
            {t('devicesPage.subtitle')}
          </p>
        </div>
        {!listV2Denied && (
          <div className="flex shrink-0 items-center gap-3">
            <button
              type="button"
              data-testid="devices-page-refresh"
              onClick={() => { void refreshDevices(); }}
              title={t('devicesPage.refresh')}
              aria-label={t('devicesPage.refresh')}
              className="flex h-10 w-10 items-center justify-center rounded-md border transition hover:bg-muted disabled:cursor-default disabled:opacity-60"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
            {canWriteDevices && (
            <button
              type="button"
              data-testid="devices-page-import-rmm"
              onClick={() => {
                setDevicesDialogHash('import-definitions');
                setShowRmmImport(true);
              }}
              title={t('devicesPage.importFromRmm')}
              aria-label={t('devicesPage.importFromRmm')}
              className="flex items-center gap-2 whitespace-nowrap rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted sm:px-4"
            >
              {/* #9037: at phone width the full label wrapped to four lines. #14316: below
                  xl it squeezed the title, so the short label runs up to xl. */}
              <Upload className="h-4 w-4 sm:hidden" aria-hidden="true" />
              <span className="xl:hidden">{t('devicesPage.importFromRmmShort')}</span>
              <span className="hidden xl:inline">{t('devicesPage.importFromRmm')}</span>
            </button>
            )}
            <AddAssetMenu
              variant="primary"
              menuAlignment="right"
              testIdPrefix="devices-page-add-menu"
              onInstallAgent={() => setShowAddDevice(true)}
              onAddManualAsset={() => setShowAddManualAsset(true)}
              onAddNetworkAsset={() => {
                setDevicesDialogHash('add-network-asset');
                setShowAddNetworkAsset(true);
              }}
            />
            <ActionMenu
              label={t('devicesPage.moreActions')}
              testId="devices-page-more"
              triggerClassName="flex h-10 w-10 items-center justify-center rounded-md border transition hover:bg-muted"
              items={[collapseLinkedItem]}
            />
          </div>
        )}
      </div>
      )}

      {bulkProgress && (
        <div className="rounded-md border bg-muted/20 px-4 py-3">
          <ProgressBar
            current={bulkProgress.current}
            total={bulkProgress.total}
            label={bulkProgress.label}
          />
        </div>
      )}

      <DeviceListView
        context={listV2Context}
        handlers={listV2Handlers}
        onMatchingTargets={handleListV2Matching}
        liveEvents={listV2LiveEvents}
        onRowsLoaded={handleListV2RowsLoaded}
        messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
        toolbarOptions={{ orgs, sites, groups: deviceGroups, softwareOptions, onSoftwareSearch: handleSoftwareSearch }}
        groupReview={!inHost}
        multibootGroups={multibootGroups}
        toolbarEnd={inHost ? pinnedListMenu : viewToggle}
        effectiveAgentVersionByOrgId={effectiveAgentVersionByOrgId}
        refreshKey={listV2RefreshKey + (hosted?.list.refreshKey ?? 0)}
        onAccessDenied={handleListV2AccessDenied}
        onOpenManualRow={(row: DeviceRow) => handleSelectDevice(deviceRowToLegacyDevice(row))}
        gridCard={
          viewMode === 'grid'
            ? (row: DeviceRow) => (
                <DeviceCard
                  key={row.rowId}
                  device={deviceRowToLegacyDevice(row)}
                  onClick={handleSelectDevice}
                  onAction={handleDeviceAction}
                />
              )
            : undefined
        }
        emptyState={
          <div data-testid="devices-list-v2-empty" className="space-y-3 py-6 text-center">
            <p className="text-sm text-muted-foreground">{t('devicesPage.emptyDescription')}</p>
            <div className="flex justify-center">
              <AddAssetMenu
                variant="primary"
                menuAlignment="left"
                testIdPrefix="devices-list-v2-empty-add-menu"
                onInstallAgent={() => setShowAddDevice(true)}
                onAddManualAsset={() => setShowAddManualAsset(true)}
                onAddNetworkAsset={() => {
                  setDevicesDialogHash('add-network-asset');
                  setShowAddNetworkAsset(true);
                }}
              />
            </div>
          </div>
        }
        {...pinned?.list}
        {...hostedListProps(hosted)}
      />

      {!inHost && <AddDeviceModal isOpen={showAddDevice} initialSiteId={addDeviceSiteId} onClose={() => {
        setShowAddDevice(false);
        // Drop the token (and its site) so a later open from the button starts on the first site.
        if (dialogInHash(window.location.hash) === 'add-device') setDevicesDialogHash(null);
      }} />}

      <ManualAssetModal
        isOpen={(showAddManualAsset && canWriteDevices && !inHost) || editingManualAsset != null}
        onClose={() => {
          setShowAddManualAsset(false);
          setEditingManualAsset(null);
          if (dialogInHash(window.location.hash) === 'add-manual-asset') setDevicesDialogHash(null);
        }}
        onSaved={refreshDevices}
        organizationId={orgScope.status === 'resolved' && orgScope.scope !== 'all' ? orgScope.orgId : null}
        orgs={orgs}
        sites={sites}
        existing={editingManualAsset}
        linkableDevices={devices.filter((d) => (d.deviceClass ?? 'agent') !== 'manual')}
      />

      {showRmmImport && canWriteDevices && !inHost && (
        <RmmCustomFieldImport
          organizationId={orgScope.status === 'resolved' && orgScope.scope !== 'all' ? orgScope.orgId : null}
          onClose={() => {
            setDevicesDialogHash(null);
            setShowRmmImport(false);
          }}
        />
      )}

      {vmHostPickerDevices && (
        <LinkVmHostModal
          isOpen={true}
          devices={vmHostPickerDevices}
          busy={actionInProgress}
          onConfirm={hostId => void handleVmHostConfirm(hostId)}
          onClose={() => setVmHostPickerDevices(null)}
        />
      )}

      {maintenanceDialogDevices && (
        <MaintenanceModeDialog
          open={true}
          devices={maintenanceDialogDevices.map(d => ({ id: d.id, hostname: d.hostname }))}
          onClose={() => setMaintenanceDialogDevices(null)}
          onCompleted={result => {
            reportMaintenanceEntryOutcome(maintenanceDialogDevices, result);
            void refreshDevices();
          }}
        />
      )}

      {moveSiteTarget?.kind === 'single' && (
        <ChangeSiteModal
          device={moveSiteTarget.device}
          isOpen
          onClose={() => setMoveSiteTarget(null)}
          onSaved={() => {
            showToast({ type: 'success', message: t('devicesPage.toasts.deviceMovedToSite', { hostname: moveSiteTarget.device.hostname }) });
            void refreshDevices();
          }}
        />
      )}
      {moveSiteTarget?.kind === 'bulk' && (
        <ChangeSiteModal
          devices={moveSiteTarget.devices}
          isOpen
          onClose={() => setMoveSiteTarget(null)}
          onSaved={() => void refreshDevices()}
          onBulkMoved={(result, site) => reportBulkSiteMove(moveSiteTarget.devices, result, site)}
          onUnauthorized={handleSessionExpired}
        />
      )}

      {groupMembershipTarget && (
        <BulkGroupMembershipDialog
          mode={groupMembershipTarget.mode}
          devices={groupMembershipTarget.devices}
          onClose={() => setGroupMembershipTarget(null)}
          onDone={() => void refreshDevices()}
          onUnauthorized={handleSessionExpired}
        />
      )}

      {messageDevices && (
        <SendMessageDialog
          open
          onClose={() => setMessageDevices(null)}
          targets={{ deviceIds: messageDevices.map(d => d.id) }}
          devices={messageDevices.map(d => ({ id: d.id, hostname: d.hostname, osType: d.os, agentVersion: d.agentVersion }))}
        />
      )}

      <ScriptPickerModal
        isOpen={scriptPickerOpen}
        orgId={pinnedOrgId ?? undefined}
        onClose={closeScriptPicker}
        onSelect={handleScriptSelect}
        deviceHostname={scriptTargetLabel}
        deviceOs={scriptTargetOs}
      />

      {pendingScriptRun && (() => {
        const distinctOrgIds = [...new Set(pendingScriptRun.devices.map(d => d.orgId).filter(Boolean))];
        const scriptOrgNames = distinctOrgIds.length > 0
          ? distinctOrgIds.map(id => orgStoreOrgs.find(o => o.id === id)?.name ?? id)
          : [t('devicesPage.selectedOrganization')];
        return (
          <ConfirmDialog
            open={true}
            onClose={() => setPendingScriptRun(null)}
            onConfirm={() => {
              const p = pendingScriptRun;
              setPendingScriptRun(null);
              void doExecuteScript(p);
            }}
            title={t('devicesPage.confirmScriptRun')}
            variant="warning"
            confirmLabel={t('common:actions.run')}
            confirmTestId="confirm-fleet-action"
            message={scopeConfirmMessage({
              action: t('devicesPage.confirmRunAction', { script: pendingScriptRun.script.name }),
              deviceCount: pendingScriptRun.devices.length,
              orgNames: scriptOrgNames,
            })}
            isLoading={actionInProgress}
          />
        );
      })()}

      {pendingBulkCommand && (() => {
        const { action, devices: targets } = pendingBulkCommand;
        const orgIds = [...new Set(targets.map(d => d.orgId).filter(Boolean))];
        const orgNames = orgIds.length > 0
          ? orgIds.map(id => orgStoreOrgs.find(o => o.id === id)?.name ?? id)
          : [t('devicesPage.selectedOrganization')];
        const scope = orgNames.length <= 1
          ? t('devicesPage.confirmBulkCommand.scopeSingle', { org: orgNames[0] })
          : t('devicesPage.confirmBulkCommand.scopeMulti', { count: orgNames.length, orgs: orgNames.join(', ') });
        const verb = t(/* i18n-dynamic */ `devicesPage.confirmBulkCommand.verbs.${action === 'maintenance-off' ? 'maintenanceOff' : action}`);
        const online = targets.filter(d => d.status === 'online').length;
        const split = QUEUEING_BULK_COMMANDS.has(action);
        // #13204: a restart that reaches a Windows device, or one whose OS is not known.
        const bitLockerBoxVisible = isRestartAction(action) && restartReachesWindows(targets.map(d => d.os));
        return (
          <ConfirmDialog
            open={true}
            onClose={() => setPendingBulkCommand(null)}
            onConfirm={() => {
              const p = pendingBulkCommand;
              setPendingBulkCommand(null);
              void runBulkAction(p.action, p.devices, restartBitLockerAnswer(bitLockerBoxVisible, p.skipBitLockerSuspend));
            }}
            title={t('devicesPage.confirmBulkCommand.title', { action: verb, count: targets.length })}
            variant="warning"
            confirmLabel={verb}
            confirmTestId="confirm-bulk-command"
            message={split && action === 'lock'
              ? t('devicesPage.confirmBulkCommand.messageSplitLock', {
                action: verb,
                count: targets.length,
                scope,
                online,
                queued: targets.length - online,
                minutes: LOCK_OFFLINE_WAIT_MINUTES,
              })
              : split
              ? t('devicesPage.confirmBulkCommand.messageSplit', {
                action: verb,
                count: targets.length,
                scope,
                online,
                queued: targets.length - online,
              })
              : t('devicesPage.confirmBulkCommand.message', {
                action: verb,
                count: targets.length,
                scope,
              })}
            isLoading={actionInProgress}
          >
            {bitLockerBoxVisible ? (
              <RestartBitLockerChoiceBox
                visible
                checked={pendingBulkCommand.skipBitLockerSuspend === true}
                onChange={(checked) => setPendingBulkCommand(p => p && { ...p, skipBitLockerSuspend: checked })}
              />
            ) : null}
          </ConfirmDialog>
        );
      })()}

      {/* Decommissioned-skip confirm (#2465): the selection contained retired,
          agent-less devices, which the API refuses. Name the count being dropped
          and make the user own the reduced batch. Offline devices are NOT
          dropped: for the queued agent-command actions their command queues
          and runs when they reconnect; for bulk Remove (`decommission`) an
          offline device is removed immediately (an immediate `DELETE`, not a
          queued command) — see DECOMMISSION_BLOCKED_BULK_ACTIONS in
          bulkActionGating.ts. */}
      {pendingDecommissionedSkip && (
        <ConfirmDialog
          open={true}
          onClose={() => setPendingDecommissionedSkip(null)}
          // Double-click safety lives in the shared components now (#3705), not
          // in this call site. ConfirmDialog holds a synchronous ref latch, so
          // the fleet cannot reboot twice even if the dialog stayed mounted;
          // and Dialog swallows the tail of the gesture after its portal is
          // torn out, so the second press cannot hit-test through to a device
          // row underneath. Previously only the unmount protected this, and it
          // protected only the first of those two failures.
          // (The set-state/dispatch ORDER below is not load-bearing either:
          // React batches both.) The click-through half is pinned in
          // DevicesPage.test.tsx; the latch half in ConfirmDialog.test.tsx,
          // which can hold the dialog mounted the way this call site does not.
          onConfirm={() => {
            const p = pendingDecommissionedSkip;
            setPendingDecommissionedSkip(null);
            // #9032: the skip dialog names neither verb nor orgs, so the
            // confirm-required commands still get their own confirm.
            if (CONFIRM_REQUIRED_BULK_COMMANDS.has(p.action)) {
              setPendingBulkCommand({ action: p.action, devices: p.devices });
              return;
            }
            void runBulkAction(p.action, p.devices);
          }}
          title={t('devicesPage.confirmDecommissionedSkip.title')}
          variant="warning"
          confirmLabel={t('common:actions.confirm')}
          confirmTestId="confirm-decommissioned-skip"
          message={t('devicesPage.confirmDecommissionedSkip.message', {
            skipped: pendingDecommissionedSkip.skippedCount,
            total: pendingDecommissionedSkip.totalCount,
            count: pendingDecommissionedSkip.devices.length,
          })}
        />
      )}

      {connect.dialog}

      {forceDelete && (
        <ForcePermanentDeleteDialog
          hostname={forceDelete.device.hostname}
          state={forceDelete.state}
          onClose={() => setForceDelete(null)}
          onConfirm={() => {
            const target = forceDelete.device;
            setForceDelete(null);
            void runPermanentDelete(target, true);
          }}
          confirmTestId="permanent-delete-force-confirm"
        />
      )}
      {/* #3698: mirror of the device-detail confirm gate, reusing the SAME
          deviceActions.confirm.* copy so the two screens read identically and
          no new locale keys are needed. Double-click safety is the shared
          components' job (#3705) — see the decommissioned-skip dialog above. */}
      {/* #3987: Remove owns its own dialog — it is the one confirm that has a
          question to ask (uninstall the agent, or leave it?), not just a
          yes/no. Every other gated action keeps the generic ConfirmDialog
          below with the shared deviceActions.confirm.* copy. */}
      {pendingDeviceAction && pendingDeviceAction.action === 'decommission' && (
        <RemoveDeviceDialog
          open
          targets={[{
            hostname: pendingDeviceAction.device.hostname,
            status: pendingDeviceAction.device.status,
          }]}
          onClose={() => setPendingDeviceAction(null)}
          onConfirm={(choice) => {
            const p = pendingDeviceAction;
            setPendingDeviceAction(null);
            void runDeviceAction(p.action, p.device, choice);
          }}
          confirmTestId="confirm-device-action"
        />
      )}

      {pendingDeviceAction && pendingDeviceAction.action !== 'decommission' && (
        <ConfirmDialog
          open={true}
          onClose={() => setPendingDeviceAction(null)}
          onConfirm={() => {
            const p = pendingDeviceAction;
            setPendingDeviceAction(null);
            const restartAnswer = restartBitLockerAnswer(singleRestartBitLockerBoxVisible, p.skipBitLockerSuspend);
            void (restartAnswer
              ? runDeviceAction(p.action, p.device, restartAnswer)
              : runDeviceAction(p.action, p.device));
          }}
          // The hostname is interpolated into the TITLE as well as the message
          // (#5023): permanentDelete names the device up front — "Delete
          // {{hostname}} permanently?" — because that is the last thing the
          // operator reads before an irreversible delete. A no-op for the
          // existing keys, whose titles carry no placeholder.
          title={t(/* i18n-dynamic */ `deviceActions.confirm.${confirmKeyFor(pendingDeviceAction.action)}.title`, {
            hostname: pendingDeviceAction.device.hostname,
          })}
          message={t(/* i18n-dynamic */ `deviceActions.confirm.${confirmKeyFor(pendingDeviceAction.action)}.message`, {
            hostname: pendingDeviceAction.device.hostname,
          })}
          confirmLabel={t(/* i18n-dynamic */ `deviceActions.confirm.${confirmKeyFor(pendingDeviceAction.action)}.confirm`)}
          variant={DESTRUCTIVE_CONFIRM_ACTIONS.has(pendingDeviceAction.action) ? 'destructive' : 'warning'}
          confirmTestId="confirm-device-action"
        >
          {singleRestartBitLockerBoxVisible ? (
            <RestartBitLockerChoiceBox
              visible
              checked={pendingDeviceAction.skipBitLockerSuspend === true}
              onChange={(checked) => setPendingDeviceAction(p => p && { ...p, skipBitLockerSuspend: checked })}
            />
          ) : null}
        </ConfirmDialog>
      )}

      {pendingBulkRemove && (
        <RemoveDeviceDialog
          open
          targets={pendingBulkRemove.map(d => ({ hostname: d.hostname, status: d.status }))}
          onClose={() => setPendingBulkRemove(null)}
          onConfirm={(choice) => {
            const devicesToRemove = pendingBulkRemove;
            setPendingBulkRemove(null);
            void runBulkRemove(devicesToRemove, choice);
          }}
          isLoading={actionInProgress}
          confirmTestId="confirm-bulk-remove"
        />
      )}

      {pendingBulkDeleteManual && (
        <ConfirmDialog
          open
          onClose={() => setPendingBulkDeleteManual(null)}
          onConfirm={() => {
            const targets = pendingBulkDeleteManual;
            setPendingBulkDeleteManual(null);
            void runBulkDeleteManual(targets);
          }}
          title={t('deviceActions.confirm.bulkDeleteManual.title', { count: pendingBulkDeleteManual.length })}
          message={t('deviceActions.confirm.bulkDeleteManual.message', { count: pendingBulkDeleteManual.length })}
          confirmLabel={t('deviceActions.confirm.bulkDeleteManual.confirm')}
          variant="destructive"
          isLoading={actionInProgress}
          confirmTestId="confirm-bulk-delete-manual"
        />
      )}

      {pendingBulkPurge && (
        <BulkPurgeDialog
          open
          targets={pendingBulkPurge.map(d => ({ hostname: d.hostname, orgId: d.orgId }))}
          onClose={() => setPendingBulkPurge(null)}
          onConfirm={() => {
            const devicesToPurge = pendingBulkPurge;
            setPendingBulkPurge(null);
            void runBulkPurge(devicesToPurge);
          }}
          isLoading={actionInProgress}
        />
      )}

      </div>
    </>
  );
}
