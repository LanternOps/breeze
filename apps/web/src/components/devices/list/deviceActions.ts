/**
 * The device list's action registry (feature #13852, plan W2b Task 3): one
 * `ObjectAction` per bulk action id in `DEVICE_BULK_ACTIONS`, plus the individual row
 * and record actions. The bulk bar and the row menu read the same entries,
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
 * - Every per-device menu reads it too (#14030): the old list's row menu and the
 *   grid card through `DeviceActionMenuItems.tsx`, the device page through
 *   `deviceMenuEntries` (`record` surface). Those hosts dispatch through their
 *   own dialogs, so they pass `DEVICE_MENU_HANDLERS`, placeholders whose only
 *   job is to switch every action on; the permission check still applies.
 * - Actions only the device record has (remote tools, isolation, a forced
 *   reboot, ...) are specified in `deviceRecordActions.ts` (#14902). They are on
 *   the `record` surface alone and not in `DEVICE_ACTION_IDS`.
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
import { isInMaintenance } from '../../../lib/maintenanceResource';
import { navigateTo } from '../../../lib/navigation';
import {
  LEGACY_DEPLOY_HASH_MAX_IDS,
  SelectionHandoffError,
  deployHandoffPath,
  putSelection,
  type HandoffSelection,
} from '../../../lib/selectionHandoff';
import { showToast } from '../../shared/Toast';
import { connectionStatus } from '../deviceConnection';
import type { ActionTargets, BlockReason, ObjectAction, RowFacts } from '../../shared/list/types';
import {
  Columns2, Eye, FileCode, FolderMinus, FolderPlus, Link, Lock, MapPin, MessageSquarePlus,
  Monitor, MonitorCog, Package, Pencil, Power, RotateCcw, Send, Server, Shield, ShieldCheck, Terminal,
  Trash2, Zap, type LucideIcon,
} from 'lucide-react';
import type { Device, DeviceStatus } from '../deviceTypes';
import { lockRefusal, type LockCandidate } from '../lockEligibility';
import {
  CONFIRM_REQUIRED_BULK_COMMANDS,
  DECOMMISSION_BLOCKED_BULK_ACTIONS,
  REMOVED_ONLY_BULK_ACTIONS,
  bulkGroupMembershipBlock,
  bulkMoveSiteBlock,
  isCommandQueueable,
  notOnlineTitle,
  notQueueableTitle,
  waitsForCheckIn,
} from '../bulkActionGating';

import {
  DEVICE_RECORD_ONLY_ACTION_IDS,
  DEVICE_RECORD_ONLY_ICONS,
  DEVICE_RECORD_ONLY_PERMISSIONS,
  SHOWN_WITHOUT_PERMISSION,
  deviceRecordOnlySpecs,
  type DeviceRecordFacts,
  type DeviceRecordOnlyActionId,
} from './deviceRecordActions';

export const START_CHAT_ACTION_ID = 'start-chat';
const ROW_ONLY_IDS = ['connect', 'view', 'edit', 'terminal', 'connect-with', START_CHAT_ACTION_ID, 'edit-details'] as const;
export type RowOnlyDeviceActionId = typeof ROW_ONLY_IDS[number];
// The page-only bulk actions (patch scan and install, group admit and dismiss,
// `DEVICE_PAGE_BULK_ACTION_IDS`)
// are not in this registry: the page that offers them passes them to
// `DeviceListView` as `pageActions`.
export type DeviceActionId = DeviceStandardBulkActionId | RowOnlyDeviceActionId;
/** Every action the registry can build: the list's, and the record page's own. */
export type DeviceRegistryActionId = DeviceActionId | DeviceRecordOnlyActionId;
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
  handlers: Partial<Record<DeviceRegistryActionId, DeviceActionHandler>>;
  /** `ENABLE_ENDPOINT_MESSAGING`: Send message is left out when the build does not enable it. */
  messagingEnabled: boolean;
}

const BULK_ACTION_IDS = DEVICE_STANDARD_BULK_ACTION_IDS;

/** The list's actions that the device record page offers too (its own are `DEVICE_RECORD_ONLY_ACTION_IDS`). */
export const DEVICE_RECORD_ACTION_IDS: readonly DeviceActionId[] = [
  'edit-details',
  START_CHAT_ACTION_ID,
  'run-script',
  'reboot',
  'reboot-safe-mode',
  'shutdown',
  'lock',
  'send-message',
  'wake',
  'deploy-software',
  'maintenance-on',
  'maintenance-off',
  'move-site',
  'add-to-group',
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
  // The API also requires tickets:write: useCanStartChat checks it, and the dialog states any server refusal.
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
  terminal: { resource: 'remote', action: 'access' },
  'edit-details': { resource: 'devices', action: 'write' },
  connect: { resource: 'remote', action: 'access' },
  'connect-with': { resource: 'remote', action: 'access' },
  view: { resource: 'devices', action: 'read' },
  edit: { resource: 'devices', action: 'write' },
};

/**
 * The permission each page-only bulk action's API route requires (UX gate; the
 * API re-checks): POST /patches/scan, POST /patches/install and
 * POST /groups/:id/admissions, which needs `devices:write` too
 * (`useDeviceListReview` offers a decision only with both), and
 * POST /software-inventory/remove.
 */
export const DEVICE_PAGE_ACTION_PERMISSIONS: Record<
  DevicePageBulkActionId,
  { resource: PermissionResource; action: PermissionAction }
> = {
  'patch-scan': { resource: 'devices', action: 'execute' },
  'patch-install': { resource: 'devices', action: 'execute' },
  'group-admit': { resource: 'devices', action: 'execute' },
  'group-dismiss': { resource: 'devices', action: 'execute' },
  'software-remove': { resource: 'devices', action: 'execute' },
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
    maintenanceUntil: row.maintenanceUntil ?? null,
    orgId: row.orgId,
    siteId: row.siteId,
    decommissioned: row.status === 'decommissioned',
  };
}

export const DEVICE_ACTION_ICONS: Record<DeviceActionId, LucideIcon> = {
  terminal: Terminal, 'run-script': FileCode, 'start-chat': MessageSquarePlus, reboot: RotateCcw,
  wake: Zap, 'edit-details': Pencil, 'move-site': MapPin, 'maintenance-on': Shield,
  'maintenance-off': Shield, decommission: Trash2, restore: RotateCcw, 'permanent-delete': Trash2,
  'delete-manual': Trash2, connect: Monitor, 'connect-with': MonitorCog, view: Eye, edit: Pencil, compare: Columns2,
  'reboot-safe-mode': ShieldCheck, shutdown: Power, lock: Lock, 'send-message': Send,
  'deploy-software': Package, 'add-to-group': FolderPlus, 'remove-from-group': FolderMinus,
  'link-multiboot': Link, 'link-vm-host': Server,
};

/** `agent`: what decides whether Lock can run; the ticked rows of the bulk bar leave it out, and skip such devices when they are confirmed.
 * `connection`: the status, with whether the device is connected in place of `maintenance` (`connectionStatus`). */
export type DeviceMenuFacts = Pick<RowFacts, 'class' | 'status' | 'maintenanceUntil'> & { connection?: DeviceStatus; agent?: LockCandidate; wakeAvailability?: { show: boolean }; record?: DeviceRecordFacts };

export function deviceMenuFacts(device: Pick<Device, 'deviceClass' | 'status' | 'orgId' | 'siteId' | 'wakeAvailability' | 'maintenanceUntil'> & Partial<Pick<Device, 'lastSeen' | 'os' | 'agentVersion'>>): RowFacts & DeviceMenuFacts {
  return {
    class: device.deviceClass ?? 'agent',
    status: device.status,
    connection: connectionStatus({ status: device.status, lastSeen: device.lastSeen ?? '' }),
    orgId: device.orgId,
    siteId: device.siteId || null,
    decommissioned: device.status === 'decommissioned',
    wakeAvailability: device.wakeAvailability,
    maintenanceUntil: device.maintenanceUntil,
    agent: { os: device.os, agentVersion: device.agentVersion },
  };
}

const MENU_ORDER: DeviceActionId[] = [
  'terminal', 'connect-with', 'run-script', 'start-chat', 'reboot', 'wake', 'lock', 'send-message', 'deploy-software', 'edit-details', 'move-site',
  'add-to-group', 'maintenance-on', 'maintenance-off', 'shutdown',
];
const REMOVAL: DeviceActionId[] = ['decommission', 'restore', 'permanent-delete', 'delete-manual'];

// These hosts dispatch through their own dialogs. Presence enables the registry gates.
const presenceOnly: DeviceActionHandler = async () => {};
export const DEVICE_MENU_HANDLERS: Record<DeviceActionId, DeviceActionHandler> = Object.fromEntries(
  DEVICE_ACTION_IDS.map((id) => [id, presenceOnly]),
) as Record<DeviceActionId, DeviceActionHandler>;

/** One item of a per-device menu, as `deviceMenuEntries` gives it. */
export interface DeviceMenuEntry {
  id: DeviceRegistryActionId;
  label: string;
  /** What it does or when it runs, one line; the record page shows it while the action can run. */
  hint?: string;
  icon: LucideIcon;
  surfaces: DeviceAction['surfaces'];
  /** Why the action cannot run on this device now; the item is shown disabled with it. */
  disabledReason?: string;
  group: 'standard' | 'removal';
  tone: 'default' | 'success' | 'destructive';
}

type RegistryAction = Omit<DeviceAction, 'visibleFor'> & {
  id: DeviceRegistryActionId;
  visibleFor?: (facts: DeviceMenuFacts) => boolean;
  recordVisibleFor?: Spec['recordVisibleFor'];
  recordLabel?: Spec['recordLabel'];
  recordLabelInRow?: Spec['recordLabelInRow'];
  recordHint?: Spec['recordHint'];
  appliesToFacts: (facts: RowFacts) => Verdict;
};

export function deviceMenuEntries(
  actions: RegistryAction[],
  facts: RowFacts & DeviceMenuFacts,
  surface: 'row' | 'record',
): DeviceMenuEntry[] {
  const rank = (action: RegistryAction) => {
    const id = action.id as DeviceActionId;
    if (REMOVAL.includes(id)) return MENU_ORDER.length + 1 + REMOVAL.indexOf(id);
    return MENU_ORDER.includes(id) ? MENU_ORDER.indexOf(id) : MENU_ORDER.length;
  };
  return actions
    .filter(a => (surface === 'record' || !a.primary) && a.surfaces.includes(surface) && ((surface === 'record' && a.recordVisibleFor || a.visibleFor)?.(facts) ?? true))
    .sort((a, b) => rank(a) - rank(b))
    .map(({ id, label, recordLabel, recordLabelInRow, recordHint, appliesToFacts, surfaces }) => {
      const verdict = appliesToFacts(facts);
      const removal = REMOVAL.includes(id as DeviceActionId);
      const hint = surface === 'record' ? recordHint?.(facts) : undefined;
      return {
        id,
        label: (surface === 'record' ? recordLabel?.(facts)
          : recordLabelInRow && recordLabel?.({ ...facts, status: facts.connection ?? facts.status })) || label,
        ...(hint ? { hint } : {}),
        icon: { ...DEVICE_ACTION_ICONS, ...DEVICE_RECORD_ONLY_ICONS }[id],
        surfaces,
        disabledReason: verdict === true ? undefined : verdict.reason,
        group: removal ? 'removal' : 'standard',
        tone: id === 'restore' ? 'success'
          : removal || id === 'shutdown' || id === 'force-reboot' ? 'destructive' : 'default',
      };
    });
}

type Verdict = true | { reason: string };

interface Spec {
  label: string;
  recordLabel?: (facts: DeviceMenuFacts) => string | undefined;
  /** The row menu and the grid card use `recordLabel` too; the bulk bar never does. */
  recordLabelInRow?: true;
  recordHint?: (facts: DeviceMenuFacts) => string | undefined;
  surfaces: DeviceAction['surfaces'];
  /** Row menus leave the action out where this is false. */
  visibleFor?: (row: DeviceMenuFacts) => boolean;
  /** The same for the record page, where it differs. */
  recordVisibleFor?: (row: DeviceMenuFacts) => boolean;
  primary?: boolean;
}

function bulkEligibility(id: DeviceStandardBulkActionId, t: DeviceTranslation): (facts: RowFacts & Pick<DeviceMenuFacts, 'agent'>) => Verdict {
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
    // counts as skipped in the bar hint and the confirmation. The shared limits
    // carry the same rules for "all matching" (#14307).
    if (id === 'wake' && facts.status === 'online') {
      return { reason: t('devices:deviceListV2.actions.reasons.alreadyOnline') };
    }
    if (id === 'maintenance-off' && (facts.status === 'decommissioned' || !isInMaintenance(facts))) {
      return { reason: t('devices:deviceListV2.actions.reasons.notInMaintenance') };
    }
    const lockReason = id === 'lock' && facts.agent ? lockRefusal(facts.agent, t) : undefined;
    if (lockReason) return { reason: lockReason };
    return true;
  };
}

// Per-device actions address `/devices/:id`. A network or manual row's id is a
// discovered-asset or manual-asset id that matches no device and 404s
// (#4014, #4622), so those rows get their own View or Edit and Delete instead.
const isAgent = (row: DeviceMenuFacts) => row.class === 'agent';
const isRemoved = (row: DeviceMenuFacts) => row.status === 'decommissioned';
/** Whether the device is connected, in place of `maintenance`: a card's facts say it, a table row when it was last heard from. */
const connectionOf = (row: DeviceMenuFacts & { lastSeenAt?: string | null }): string =>
  row.connection ?? connectionStatus({ status: row.status as DeviceStatus, lastSeen: row.lastSeenAt ?? '' });
const isActiveAgent = (row: DeviceMenuFacts) => isAgent(row) && !isRemoved(row);

function bulkSpecs(t: DeviceTranslation): Record<DeviceStandardBulkActionId, Spec> {
  const bulk: DeviceAction['surfaces'] = ['bulk'];
  const rowAndBulk: DeviceAction['surfaces'] = ['row', 'bulk'];
  return {
    // Compare is a hidden feature (`device_compare`): the page passes its handler only while it is available.
    compare: { label: t('devices:deviceListV2.actions.compare'), surfaces: bulk },
    reboot: {
      label: t('devices:deviceListV2.actions.reboot'),
      recordLabel: ({ status }) => waitsForCheckIn(status) ? t('devices:deviceActions.rebootQueuedLabel') : undefined,
      recordLabelInRow: true,
      recordHint: ({ status }) => waitsForCheckIn(status)
        ? t(/* i18n-dynamic */ `devices:deviceActions.${status === 'quarantined' ? 'rebootQuarantinedHint' : 'rebootQueuedHint'}`,
          { reason: deviceLiveSessionReason(status, t) }) : undefined,
      surfaces: rowAndBulk,
      visibleFor: isAgent,
    },
    'reboot-safe-mode': { label: t('devices:deviceListV2.actions.rebootSafeMode'), surfaces: bulk },
    // As on the record page: a device with a waiting shut down turns off as soon as it returns, so one device is
    // offered it only while it is online.
    shutdown: {
      label: t('devices:deviceListV2.actions.shutdown'),
      surfaces: rowAndBulk,
      visibleFor: (row) => isAgent(row) && connectionOf(row) === 'online',
      // The record page keeps it in its Power menu, with the reason that disables it.
      recordVisibleFor: isAgent,
    },
    lock: { label: t('devices:deviceListV2.actions.lock'), surfaces: rowAndBulk, visibleFor: isActiveAgent },
    'send-message': { label: t('devices:deviceListV2.actions.sendMessage'), surfaces: rowAndBulk, visibleFor: isActiveAgent },
    'run-script': {
      label: t('devices:deviceListV2.actions.runScript'),
      recordLabel: ({ status }) => waitsForCheckIn(status) ? t('devices:deviceActions.runScriptQueuedLabel') : undefined,
      recordLabelInRow: true,
      recordHint: ({ status }) => waitsForCheckIn(status)
        ? t('devices:deviceActions.runScriptQueuedHint', { reason: deviceLiveSessionReason(status, t) }) : undefined,
      surfaces: rowAndBulk,
      visibleFor: isAgent,
    },
    'deploy-software': {
      label: t('devices:deviceListV2.actions.deploySoftware'),
      surfaces: rowAndBulk,
      visibleFor: isActiveAgent,
      // The record page shows it on a removed device too, with the reason that disables it (#15233).
      recordVisibleFor: isAgent,
    },
    // The row menu shows the one maintenance item that changes the device's state.
    // Maintenance and a site move are database writes, not agent commands, so
    // their status gate is only the API's refusal of a removed device (#4936, #9796).
    'maintenance-on': {
      label: t('devices:deviceListV2.actions.maintenanceOn'),
      surfaces: rowAndBulk,
      visibleFor: (row) => isAgent(row) && !isRemoved(row) && !isInMaintenance(row),
    },
    'maintenance-off': {
      label: t('devices:deviceListV2.actions.maintenanceOff'),
      surfaces: rowAndBulk,
      visibleFor: (row) => isAgent(row) && !isRemoved(row) && isInMaintenance(row),
    },
    'move-site': { label: t('devices:deviceListV2.actions.moveSite'), surfaces: rowAndBulk, visibleFor: isAgent },
    'add-to-group': { label: t('devices:deviceListV2.actions.addToGroup'), surfaces: rowAndBulk, visibleFor: isActiveAgent },
    'remove-from-group': { label: t('devices:deviceListV2.actions.removeFromGroup'), surfaces: bulk },
    // Left out where the server said that it cannot wake the device. The rows of
    // the list do not carry that answer: there the request answers it, with the reason.
    wake: {
      label: t('devices:deviceListV2.actions.wake'),
      surfaces: rowAndBulk,
      visibleFor: row => isAgent(row) && connectionOf(row) === 'offline'
        && row.wakeAvailability?.show !== false,
    },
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

/**
 * Destructive confirm: the commands that fire at once on the whole selection, plus the removals.
 * Wake fires at once too, and DevicesPage asks first, but it takes nothing away: not drawn red.
 */
function confirmFor(id: DeviceStandardBulkActionId): DeviceAction['confirm'] {
  // Nothing is lost by these two.
  if (id === 'wake' || id === 'maintenance-off') return 'none';
  if (CONFIRM_REQUIRED_BULK_COMMANDS.has(gatingActionId(id))) return 'destructive';
  return id === 'decommission' || id === 'permanent-delete' ? 'destructive' : 'none';
}

function rowOnlyActions(t: DeviceTranslation): Record<RowOnlyDeviceActionId, Spec & { appliesTo: (row: DeviceMenuFacts) => Verdict }> {
  const liveSession = (row: DeviceMenuFacts): Verdict => {
    const reason = deviceLiveSessionReason(row.status, t);
    return reason === undefined ? true : { reason };
  };
  return {
    terminal: {
      label: t('devices:deviceList.remoteTerminal'),
      surfaces: ['row'],
      visibleFor: isAgent,
      appliesTo: liveSession,
    },
    'edit-details': {
      label: t('devices:deviceList.editDetails'),
      surfaces: ['row', 'record'],
      visibleFor: isAgent,
      appliesTo: () => true,
    },
    // The server refuses Start chat on a removed or quarantined device (#14316).
    [START_CHAT_ACTION_ID]: {
      label: t('devices:startChat.menuLabel'),
      surfaces: ['row', 'record'],
      visibleFor: (row) => isAgent(row) && !isRemoved(row) && row.status !== 'quarantined',
      appliesTo: () => true,
    },
    // A live session needs a connected agent.
    connect: {
      label: t('devices:deviceListV2.actions.connect'),
      surfaces: ['row'],
      primary: true,
      visibleFor: isAgent,
      appliesTo: liveSession,
    },
    // The same launcher, waiting for a choice of tool.
    'connect-with': {
      label: t('devices:deviceListV2.actions.connectWith'),
      surfaces: ['row'],
      visibleFor: isAgent,
      appliesTo: liveSession,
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
 * opens it on `#deploy=@<nonce>`. Ticked rows go as the eligible device ids;
 * "all matching" goes as its captured query and exclusions. When the browser
 * refuses storage, a selection an old link could carry goes in the hash
 * instead; anything larger says it could not be carried.
 */
function deploySoftwareHandoff(t: DeviceTranslation, eligible: (facts: RowFacts) => Verdict): DeviceActionHandler {
  return async (targets) => {
    const selection: HandoffSelection<DeviceListQuery> =
      targets.mode === 'ids'
        ? {
            mode: 'ids',
            ids: targets.ids.filter((_, i) => {
              const facts = targets.facts[i];
              return facts !== undefined && eligible(facts) === true;
            }).map(deviceIdOf),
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

function placeBulkActions(actions: RegistryAction[]): RegistryAction[] {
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

/**
 * What a row menu starts with; every other action keeps its place behind it.
 * A fixed order, never a place relative to another action: an action the user
 * may not run is not in the list, and the rest must stand as they do for
 * everyone else. Beside a page's own primary action Connect is a menu item,
 * and the first one. The bulk bar reads only the bulk actions of this order.
 */
const ROW_MENU_LEAD: readonly DeviceActionId[] = [
  'connect', 'terminal', 'connect-with', 'run-script', START_CHAT_ACTION_ID, 'edit-details',
];

function leadWithRowMenu(actions: RegistryAction[]): void {
  const rank = ({ id }: RegistryAction): number => {
    const lead = ROW_MENU_LEAD.indexOf(id as DeviceActionId);
    return lead >= 0 ? lead : ROW_MENU_LEAD.length;
  };
  actions.sort((a, b) => rank(a) - rank(b));
}

export function buildDeviceActions(opts: DeviceActionOptions): RegistryAction[] {
  const { t, can, handlers, messagingEnabled } = opts;
  const allowed = (id: DeviceActionId): DeviceActionHandler | null => {
    const handler = handlers[id];
    if (!handler) return null;
    if (id === 'send-message' && !messagingEnabled) return null;
    const p = DEVICE_ACTION_PERMISSIONS[id];
    return can(p.resource, p.action) ? handler : null;
  };

  const actions: RegistryAction[] = [];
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
      ...(spec.recordLabelInRow ? {
        recordLabelInRow: true,
        rowLabel: (row: DeviceRow) => spec.recordLabel?.({
          ...deviceRowFacts(row), status: connectionStatus({ status: row.status as DeviceStatus, lastSeen: row.lastSeenAt ?? '' }),
        }),
      } : {}),
      permission: deviceActionPermission(id),
      appliesTo: (row) => eligible({ ...deviceRowFacts(row), agent: { os: row.os, agentVersion: row.agentVersion } }),
      appliesToFacts: eligible,
      minTargets: limits.minTargets,
      maxTargets: limits.maxTargets,
      ...(limits.sameOrg ? { sameOrg: true } : {}),
      matching: limits.matching,
      ...(spec.recordLabel ? { recordLabel: spec.recordLabel } : {}),
      ...(spec.recordHint ? { recordHint: spec.recordHint } : {}),
      ...(spec.visibleFor ? { visibleFor: spec.visibleFor } : {}),
      ...(spec.recordVisibleFor ? { recordVisibleFor: spec.recordVisibleFor } : {}),
      confirm: confirmFor(id),
      run: id === 'deploy-software' ? deploySoftwareHandoff(t, eligible) : handler,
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
    const action: RegistryAction = {
      id,
      label: spec.label,
      permission: deviceActionPermission(id),
      appliesTo: spec.appliesTo,
      appliesToFacts: spec.appliesTo,
      minTargets: 1,
      maxTargets: 1,
      matching: false,
      visibleFor: spec.visibleFor,
      confirm: 'none',
      run: handler,
      surfaces: spec.surfaces,
      primary: spec.primary,
    };
    actions.push(action);
  }
  leadWithRowMenu(actions);

  const recordOnly = deviceRecordOnlySpecs(t);
  for (const id of DEVICE_RECORD_ONLY_ACTION_IDS) {
    const handler = handlers[id];
    const permissions = DEVICE_RECORD_ONLY_PERMISSIONS[id];
    if (!handler) continue;
    if (!SHOWN_WITHOUT_PERMISSION.has(id) && !permissions.every((p) => can(p.resource, p.action))) continue;
    const spec = recordOnly[id];
    const applies = (facts: DeviceMenuFacts) => spec.appliesTo(facts, deviceLiveSessionReason(facts.status, t));
    actions.push({
      id,
      label: spec.label,
      permission: `${permissions[0].resource}:${permissions[0].action}`,
      appliesTo: applies,
      appliesToFacts: applies,
      minTargets: 1,
      maxTargets: 1,
      matching: false,
      visibleFor: (facts) => isAgent(facts) && (spec.visibleFor?.(facts) ?? true),
      ...(spec.hint ? { recordHint: () => spec.hint } : {}),
      confirm: id === 'force-reboot' ? 'destructive' : 'none',
      run: handler,
      surfaces: ['record'],
    });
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
