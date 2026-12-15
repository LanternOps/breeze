/**
 * The device list's action registry (feature #13852, plan W2b Task 3): one
 * `ObjectAction` per bulk action id in `DEVICE_BULK_ACTIONS`, plus the row-only
 * Connect, View, Edit and Start chat. The bulk bar and the row menu read the same entries,
 * so an action is gated the same way on both.
 *
 * - Eligibility (`appliesTo`) reuses `bulkActionGating.ts`: queued commands and
 *   decommission skip removed devices, restore and permanent delete take only
 *   removed devices, everything else is limited by row class alone. Offline
 *   devices stay eligible for queued commands (see that module's header).
 * - Limits (`minTargets`, `maxTargets`, `sameOrg`, `matching`) come from
 *   `DEVICE_BULK_ACTIONS`, the constants the API enforces.
 * - An action the user lacks permission for, or that the page passes no
 *   handler for, is left out of the registry: it is absent from every menu.
 * - `run` calls the page's handler; the dialogs stay with the page. Deploy
 *   software is the exception: the registry hands the selection to the deploy
 *   wizard itself (`#deploy=@<nonce>`, `lib/selectionHandoff.ts`), ticked ids or
 *   the captured "all matching" query, which the wizard resolves on the server.
 *   The page's handler only switches the action on.
 * - The device record page (`DeviceActions.tsx`) reads the label, permission
 *   and `appliesTo` reason of the actions on the `record` surface, so a device
 *   in a given state is gated the same way there as in the list.
 */
import {
  DEVICE_BULK_ACTIONS,
  DEVICE_STANDARD_BULK_ACTION_IDS,
  type DeviceBulkActionId,
  type DeviceListQuery,
  type DevicePageBulkActionId,
  type DeviceStandardBulkActionId,
  type DeviceRowClass,
  type PermissionAction,
  type PermissionResource,
} from '@breeze/shared';
import type { useTranslation } from 'react-i18next';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { navigateTo } from '../../../lib/navigation';
import {
  LEGACY_DEPLOY_HASH_MAX_IDS,
  SelectionHandoffError,
  deployHandoffPath,
  putSelection,
  type HandoffSelection,
} from '../../../lib/selectionHandoff';
import { showToast } from '../../shared/Toast';
import type { ActionTargets, BlockReason, ObjectAction, RowFacts } from '../../shared/list/types';
import type { DeviceStatus } from '../DeviceList';
import {
  CONFIRM_REQUIRED_BULK_COMMANDS,
  DECOMMISSION_BLOCKED_BULK_ACTIONS,
  REMOVED_ONLY_BULK_ACTIONS,
  bulkGroupMembershipBlock,
  bulkMoveSiteBlock,
  isCommandQueueable,
  notOnlineTitle,
  notQueueableTitle,
} from '../bulkActionGating';

export const START_CHAT_ACTION_ID = 'start-chat';
const ROW_ONLY_IDS = ['connect', 'view', 'edit', START_CHAT_ACTION_ID] as const;
export type RowOnlyDeviceActionId = typeof ROW_ONLY_IDS[number];
// The page-only bulk actions (patch scan and install, `DEVICE_PAGE_BULK_ACTION_IDS`)
// are not in this registry: the page that offers them passes them to
// `DeviceListView` as `pageActions`.
export type DeviceActionId = DeviceStandardBulkActionId | RowOnlyDeviceActionId;
export type DeviceAction = ObjectAction<DeviceRow, DeviceListQuery>;
export type DeviceActionHandler = (targets: ActionTargets<DeviceListQuery>) => Promise<void>;

// Keys are namespace-qualified (`devices:`) so the key-usage guard resolves them;
// this module has no useTranslation() of its own.
type DeviceTranslation = ReturnType<typeof useTranslation<'devices'>>['t'];
type Can = (resource: PermissionResource, action: PermissionAction) => boolean;

export interface DeviceActionOptions {
  t: DeviceTranslation;
  /** The wildcard-aware check from `usePermissions()`. */
  can: Can;
  /**
   * One handler per action the page supports; an action without one is left out.
   * Leave out the handler of an action whose feature is off (Compare: `device_compare`).
   */
  handlers: Partial<Record<DeviceActionId, DeviceActionHandler>>;
  /** `ENABLE_ENDPOINT_MESSAGING`: Send message is left out when the build does not enable it. */
  messagingEnabled: boolean;
}

const BULK_ACTION_IDS = DEVICE_STANDARD_BULK_ACTION_IDS;

/** The actions the device record page reads from this registry (the `record` surface). */
export const DEVICE_RECORD_ACTION_IDS: readonly DeviceStandardBulkActionId[] = [
  'run-script',
  'reboot',
  'reboot-safe-mode',
  'shutdown',
  'wake',
  'deploy-software',
  'maintenance-on',
  'maintenance-off',
  'move-site',
  'decommission',
  'restore',
  'permanent-delete',
];
const RECORD_IDS: ReadonlySet<string> = new Set(DEVICE_RECORD_ACTION_IDS);

function withRecord(id: DeviceStandardBulkActionId, surfaces: DeviceAction['surfaces']): DeviceAction['surfaces'] {
  return RECORD_IDS.has(id) ? [...surfaces, 'record'] : surfaces;
}

/**
 * Why a live session (Connect, remote tools, a terminal) cannot start on a
 * device in this status; `undefined` when it is online. The list's Connect and
 * the device record page's live-session buttons both read it.
 */
export function deviceLiveSessionReason(status: string, t: DeviceTranslation): string | undefined {
  if (status === 'online') return undefined;
  return notOnlineTitle(status as Exclude<DeviceStatus, 'online'>, t) || t('devices:deviceActions.unavailable.notOnline');
}

export const DEVICE_ACTION_IDS: readonly DeviceActionId[] = [...BULK_ACTION_IDS, ...ROW_ONLY_IDS];

/** The permission each action's API route requires (UX gate; the API re-checks). */
export const DEVICE_ACTION_PERMISSIONS: Record<
  DeviceActionId,
  { resource: PermissionResource; action: PermissionAction }
> = {
  compare: { resource: 'devices', action: 'read' },
  reboot: { resource: 'devices', action: 'execute' }, // POST /devices/bulk/commands
  'reboot-safe-mode': { resource: 'devices', action: 'execute' },
  shutdown: { resource: 'devices', action: 'execute' },
  lock: { resource: 'devices', action: 'execute' },
  // The API also requires tickets:write. DeviceListView checks it and the dialog shows a server refusal.
  [START_CHAT_ACTION_ID]: { resource: 'endpoint_messages', action: 'send' },
  'send-message': { resource: 'endpoint_messages', action: 'send' },
  'run-script': { resource: 'scripts', action: 'execute' }, // POST /scripts/:id/execute
  'deploy-software': { resource: 'devices', action: 'execute' }, // POST /software/deployments
  'maintenance-on': { resource: 'devices', action: 'write' }, // POST /devices/bulk/maintenance
  'maintenance-off': { resource: 'devices', action: 'write' },
  'move-site': { resource: 'devices', action: 'write' }, // POST /devices/bulk/site
  'add-to-group': { resource: 'devices', action: 'write' },
  'remove-from-group': { resource: 'devices', action: 'write' },
  wake: { resource: 'devices', action: 'execute' },
  'link-multiboot': { resource: 'devices', action: 'write' }, // POST /devices/link-groups
  'link-vm-host': { resource: 'devices', action: 'write' },
  decommission: { resource: 'devices', action: 'delete' }, // DELETE /devices/:id
  'delete-manual': { resource: 'devices', action: 'delete' }, // DELETE /devices/manual/:id
  restore: { resource: 'devices', action: 'delete' }, // POST /devices/bulk/restore
  'permanent-delete': { resource: 'devices', action: 'delete' },
  connect: { resource: 'remote', action: 'access' },
  view: { resource: 'devices', action: 'read' },
  edit: { resource: 'devices', action: 'write' },
};

/**
 * The permission each page-only bulk action's API route requires (UX gate; the
 * API re-checks): POST /patches/scan and POST /patches/install.
 */
export const DEVICE_PAGE_ACTION_PERMISSIONS: Record<
  DevicePageBulkActionId,
  { resource: PermissionResource; action: PermissionAction }
> = {
  'patch-scan': { resource: 'devices', action: 'execute' },
  'patch-install': { resource: 'devices', action: 'execute' },
};

/** `resource:action` of a page-only bulk action, as `ObjectAction.permission` names it. */
export function devicePageActionPermission(id: DevicePageBulkActionId): string {
  const p = DEVICE_PAGE_ACTION_PERMISSIONS[id];
  return `${p.resource}:${p.action}`;
}

/** `resource:action`, the form `ObjectAction.permission` and `ListContext.permissions` use. */
export function deviceActionPermission(id: DeviceActionId): string {
  const p = DEVICE_ACTION_PERMISSIONS[id];
  return `${p.resource}:${p.action}`;
}

/**
 * The `ListContext.permissions` set for the device list: every permission an
 * action names that `can` grants. Built through `can` so wildcard grants count.
 */
export function deviceListPermissions(can: Can): ReadonlySet<string> {
  const set = new Set<string>();
  for (const id of DEVICE_ACTION_IDS) {
    const p = DEVICE_ACTION_PERMISSIONS[id];
    if (can(p.resource, p.action)) set.add(deviceActionPermission(id));
  }
  for (const [id, p] of Object.entries(DEVICE_PAGE_ACTION_PERMISSIONS) as Array<[DevicePageBulkActionId, typeof DEVICE_PAGE_ACTION_PERMISSIONS[DevicePageBulkActionId]]>) {
    if (can(p.resource, p.action)) set.add(devicePageActionPermission(id));
  }
  return set;
}

/** The id `bulkActionGating.ts` uses for a bulk action (it spells safe-mode reboot with an underscore). */
export function gatingActionId(id: DeviceBulkActionId): string {
  return id === 'reboot-safe-mode' ? 'reboot_safe_mode' : id;
}

export function deviceRowFacts(row: DeviceRow): RowFacts {
  return {
    class: row.class,
    status: row.status,
    orgId: row.orgId,
    siteId: row.siteId,
    decommissioned: row.status === 'decommissioned',
  };
}

type Verdict = true | { reason: string };

interface Spec {
  label: string;
  surfaces: DeviceAction['surfaces'];
  /** Row menus leave the action out where this is false. */
  visibleFor?: (row: DeviceRow) => boolean;
  primary?: boolean;
}

function bulkEligibility(id: DeviceStandardBulkActionId, t: DeviceTranslation): (facts: RowFacts) => Verdict {
  const classes: readonly DeviceRowClass[] = DEVICE_BULK_ACTIONS[id].classes;
  const gid = gatingActionId(id);
  const classReason = classes.includes('agent')
    ? t('devices:deviceList.agentOnlyBulkAction')
    : t('devices:deviceListV2.actions.reasons.manualOnly');
  return (facts) => {
    if (!classes.includes(facts.class)) return { reason: classReason };
    if (REMOVED_ONLY_BULK_ACTIONS.has(gid) && facts.status !== 'decommissioned') {
      return { reason: t('devices:deviceListV2.actions.reasons.removedOnly') };
    }
    if (DECOMMISSION_BLOCKED_BULK_ACTIONS.has(gid) && !isCommandQueueable(facts.status)) {
      return { reason: notQueueableTitle(facts.status as DeviceStatus, t) ?? t('devices:deviceList.agentOnlyBulkAction') };
    }
    // Wake and Disable maintenance act on a status: a device already online has
    // nothing to wake, and one not in maintenance has nothing to disable. The row
    // counts as skipped in the bar hint and the confirmation. The shared limits'
    // `excludeStatuses` is the server's own set and stays as it is.
    if (id === 'wake' && facts.status === 'online') {
      return { reason: t('devices:deviceListV2.actions.reasons.alreadyOnline') };
    }
    if (id === 'maintenance-off' && facts.status !== 'maintenance') {
      return { reason: t('devices:deviceListV2.actions.reasons.notInMaintenance') };
    }
    return true;
  };
}

const isAgent = (row: DeviceRow) => row.class === 'agent';
const isRemoved = (row: DeviceRow) => row.status === 'decommissioned';

function bulkSpecs(t: DeviceTranslation): Record<DeviceStandardBulkActionId, Spec> {
  const bulk: DeviceAction['surfaces'] = ['bulk'];
  const rowAndBulk: DeviceAction['surfaces'] = ['row', 'bulk'];
  return {
    // Compare is a hidden feature (`device_compare`): the page passes its handler only while it is available.
    compare: { label: t('devices:deviceListV2.actions.compare'), surfaces: bulk },
    reboot: { label: t('devices:deviceListV2.actions.reboot'), surfaces: rowAndBulk, visibleFor: isAgent },
    'reboot-safe-mode': { label: t('devices:deviceListV2.actions.rebootSafeMode'), surfaces: bulk },
    shutdown: { label: t('devices:deviceListV2.actions.shutdown'), surfaces: bulk },
    lock: { label: t('devices:deviceListV2.actions.lock'), surfaces: bulk },
    'send-message': { label: t('devices:deviceListV2.actions.sendMessage'), surfaces: bulk },
    'run-script': { label: t('devices:deviceListV2.actions.runScript'), surfaces: rowAndBulk, visibleFor: isAgent },
    'deploy-software': { label: t('devices:deviceListV2.actions.deploySoftware'), surfaces: bulk },
    // The row menu shows the one maintenance item that changes the device's state.
    'maintenance-on': {
      label: t('devices:deviceListV2.actions.maintenanceOn'),
      surfaces: rowAndBulk,
      visibleFor: (row) => isAgent(row) && !isRemoved(row) && row.status !== 'maintenance',
    },
    'maintenance-off': {
      label: t('devices:deviceListV2.actions.maintenanceOff'),
      surfaces: rowAndBulk,
      visibleFor: (row) => isAgent(row) && row.status === 'maintenance',
    },
    'move-site': { label: t('devices:deviceListV2.actions.moveSite'), surfaces: rowAndBulk, visibleFor: isAgent },
    'add-to-group': { label: t('devices:deviceListV2.actions.addToGroup'), surfaces: bulk },
    'remove-from-group': { label: t('devices:deviceListV2.actions.removeFromGroup'), surfaces: bulk },
    // Bulk only: the old row menu offered Wake only where the server reports it
    // can wake the device, and the list summary does not carry that yet.
    wake: { label: t('devices:deviceListV2.actions.wake'), surfaces: bulk },
    'link-multiboot': { label: t('devices:deviceListV2.actions.linkMultiboot'), surfaces: bulk },
    'link-vm-host': { label: t('devices:deviceListV2.actions.linkVmHost'), surfaces: bulk },
    decommission: {
      label: t('devices:deviceListV2.actions.decommission'),
      surfaces: rowAndBulk,
      visibleFor: (row) => isAgent(row) && !isRemoved(row),
    },
    'delete-manual': { label: t('devices:deviceListV2.actions.deleteManual'), surfaces: rowAndBulk, visibleFor: (row) => row.class === 'manual' },
    restore: { label: t('devices:deviceListV2.actions.restore'), surfaces: rowAndBulk, visibleFor: (row) => isAgent(row) && isRemoved(row) },
    'permanent-delete': {
      label: t('devices:deviceListV2.actions.permanentDelete'),
      surfaces: rowAndBulk,
      visibleFor: (row) => isAgent(row) && isRemoved(row),
    },
  };
}

/** Destructive confirm: the commands that fire at once on the whole selection, plus the removals. */
function confirmFor(id: DeviceStandardBulkActionId): DeviceAction['confirm'] {
  if (CONFIRM_REQUIRED_BULK_COMMANDS.has(gatingActionId(id))) return 'destructive';
  return id === 'decommission' || id === 'permanent-delete' ? 'destructive' : 'none';
}

function rowOnlyActions(t: DeviceTranslation): Record<RowOnlyDeviceActionId, Spec & { appliesTo: (row: DeviceRow) => Verdict }> {
  return {
    [START_CHAT_ACTION_ID]: {
      label: t('devices:startChat.menuLabel'),
      surfaces: ['row'],
      visibleFor: (row) => isAgent(row) && !isRemoved(row),
      appliesTo: () => true,
    },
    // A live session needs a connected agent.
    connect: {
      label: t('devices:deviceListV2.actions.connect'),
      surfaces: ['row'],
      primary: true,
      visibleFor: isAgent,
      appliesTo: (row) => {
        const reason = deviceLiveSessionReason(row.status, t);
        return reason === undefined ? true : { reason };
      },
    },
    view: {
      label: t('devices:deviceListV2.actions.view'),
      surfaces: ['row'],
      primary: true,
      visibleFor: (row) => row.class === 'network',
      appliesTo: () => true,
    },
    edit: {
      label: t('devices:deviceListV2.actions.edit'),
      surfaces: ['row'],
      primary: true,
      visibleFor: (row) => row.class === 'manual',
      appliesTo: () => true,
    },
  };
}

/** The device id of a list row id (`<class>:<id>`). */
function deviceIdOf(rowId: string): string {
  const colon = rowId.indexOf(':');
  return colon >= 0 ? rowId.slice(colon + 1) : rowId;
}

/**
 * Deploy software's `run`: stores the selection for the deploy wizard and
 * opens it on `#deploy=@<nonce>`. Ticked rows go as the agents' device ids;
 * "all matching" goes as its captured query and exclusions. When the browser
 * refuses storage, a selection an old link could carry goes in the hash
 * instead; anything larger says it could not be carried.
 */
function deploySoftwareHandoff(t: DeviceTranslation): DeviceActionHandler {
  return async (targets) => {
    const selection: HandoffSelection<DeviceListQuery> =
      targets.mode === 'ids'
        ? {
            mode: 'ids',
            ids: targets.ids.filter((_, i) => targets.facts[i]?.class === 'agent').map(deviceIdOf),
          }
        : { mode: 'matching', query: targets.query, excluded: targets.excluded };
    if (selection.mode === 'ids' && selection.ids.length === 0) {
      showToast({
        type: 'error',
        message: t('common:list.bulk.noneEligible', { action: t('devices:deviceListV2.actions.deploySoftware') }),
      });
      return;
    }
    let path: string;
    try {
      path = deployHandoffPath(putSelection(selection));
    } catch (err) {
      if (!(err instanceof SelectionHandoffError)) throw err;
      if (selection.mode === 'ids' && selection.ids.length <= LEGACY_DEPLOY_HASH_MAX_IDS) {
        console.warn('[devices] the deploy selection could not be stored; it goes in the link instead', err);
        path = `/software#deploy=${selection.ids.join(',')}`;
      } else {
        console.error('[devices] the deploy selection could not be stored', err);
        showToast({ type: 'error', message: t('devices:deviceListV2.deploy.handoffFailed') });
        return;
      }
    }
    await navigateTo(path);
  };
}

/**
 * Bulk bar placement: the bar shows the first three actions as buttons and the
 * rest under "More". Run script, Add to group and Move to site lead; every
 * other action keeps its registry order in the menu, with the ones that ask
 * for a destructive confirmation (power commands, removals) grouped last.
 */
const INLINE_BULK_IDS: readonly DeviceStandardBulkActionId[] = ['run-script', 'add-to-group', 'move-site'];

function placeBulkActions(actions: DeviceAction[]): DeviceAction[] {
  const rank = (a: DeviceAction): number => {
    const inline = INLINE_BULK_IDS.indexOf(a.id as DeviceStandardBulkActionId);
    if (inline >= 0) return inline;
    return a.confirm === 'destructive' ? INLINE_BULK_IDS.length + 2 : INLINE_BULK_IDS.length + 1;
  };
  return actions
    .map((a, i) => ({ a, i }))
    .sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i)
    .map(({ a }) => a);
}

export function buildDeviceActions(opts: DeviceActionOptions): DeviceAction[] {
  const { t, can, handlers, messagingEnabled } = opts;
  const allowed = (id: DeviceActionId): DeviceActionHandler | null => {
    const handler = handlers[id];
    if (!handler) return null;
    if (id === 'send-message' && !messagingEnabled) return null;
    const p = DEVICE_ACTION_PERMISSIONS[id];
    return can(p.resource, p.action) ? handler : null;
  };

  const actions: DeviceAction[] = [];
  const specs = bulkSpecs(t);
  for (const id of BULK_ACTION_IDS) {
    const handler = allowed(id);
    if (!handler) continue;
    const limits = DEVICE_BULK_ACTIONS[id];
    const eligible = bulkEligibility(id, t);
    const spec = specs[id];
    actions.push({
      id,
      label: spec.label,
      permission: deviceActionPermission(id),
      appliesTo: (row) => eligible(deviceRowFacts(row)),
      appliesToFacts: eligible,
      minTargets: limits.minTargets,
      maxTargets: limits.maxTargets,
      ...(limits.sameOrg ? { sameOrg: true } : {}),
      matching: limits.matching,
      ...(spec.visibleFor ? { visibleFor: spec.visibleFor } : {}),
      confirm: confirmFor(id),
      run: id === 'deploy-software' ? deploySoftwareHandoff(t) : handler,
      surfaces: withRecord(id, spec.surfaces),
    });
  }

  const placed = placeBulkActions(actions);
  actions.splice(0, actions.length, ...placed);

  const rowOnly = rowOnlyActions(t);
  for (const id of ROW_ONLY_IDS) {
    const handler = allowed(id);
    if (!handler) continue;
    const spec = rowOnly[id];
    const action: DeviceAction = {
      id,
      label: spec.label,
      permission: deviceActionPermission(id),
      appliesTo: spec.appliesTo,
      minTargets: 1,
      maxTargets: 1,
      matching: false,
      visibleFor: spec.visibleFor,
      confirm: 'none',
      run: handler,
      surfaces: spec.surfaces,
      primary: spec.primary,
    };
    if (id === START_CHAT_ACTION_ID) {
      // If Run script is absent, keep chat ahead of destructive actions.
      actions.splice(actions.findIndex(a => a.id === 'run-script') + 1, 0, action);
    } else {
      actions.push(action);
    }
  }
  return actions;
}

/**
 * One action as the registry offers it to this user (label, permission,
 * limits), or null when the user may not run it. For a page that confirms a
 * device action outside a list: the deploy wizard confirming a handed-over
 * "all matching" selection.
 */
export function deviceActionFor(
  id: DeviceActionId,
  opts: Pick<DeviceActionOptions, 't' | 'can'>,
): DeviceAction | null {
  const noop: DeviceActionHandler = async () => {};
  const actions = buildDeviceActions({ ...opts, handlers: { [id]: noop }, messagingEnabled: true });
  return actions.find((action) => action.id === id) ?? null;
}

/** Why an action cannot run on a ticked-row selection; `null` = it can. */
export type DeviceSelectionBlock = BlockReason | 'overCap' | 'noneEligible';

/**
 * The selection-level check for ticked rows: counts eligible rows only, then
 * applies the one-organization rule (site move and group changes reuse
 * `bulkMoveSiteBlock` / `bulkGroupMembershipBlock`, which report mixed
 * organizations before the cap), the minimum and the cap.
 */
export function deviceSelectionBlock(action: DeviceAction, facts: readonly RowFacts[]): DeviceSelectionBlock | null {
  const eligible = action.appliesToFacts
    ? facts.filter((f) => action.appliesToFacts!(f) === true)
    : facts.slice();
  if (eligible.length === 0) return 'noneEligible';

  const candidates = eligible.map((f) => ({ orgId: f.orgId, deviceClass: f.class }));
  const oneOrgBlock =
    action.id === 'move-site'
      ? bulkMoveSiteBlock(candidates)
      : action.id === 'add-to-group' || action.id === 'remove-from-group'
        ? bulkGroupMembershipBlock(candidates)
        : null;
  if (oneOrgBlock === 'no_agents') return 'noneEligible';
  if (oneOrgBlock === 'mixed_org') return 'mixedOrg';
  if (action.sameOrg && new Set(eligible.map((f) => f.orgId)).size > 1) return 'mixedOrg';

  if (action.minTargets !== undefined && eligible.length < action.minTargets) return 'belowMin';
  if (oneOrgBlock === 'over_cap') return 'overCap';
  if (action.maxTargets !== undefined && eligible.length > action.maxTargets) return 'overCap';
  return null;
}
