import type { DeviceRowClass } from '../types/deviceList';
import { SOFTWARE_REMOVAL_MAX_DEVICES } from './softwareRemoval';
import {
  GROUP_ADMISSION_ACTION_STATES,
  MAX_GROUP_ADMISSION_DEVICE_IDS,
  type GroupAdmissionState,
} from '../types/deviceGroupExecution';

/**
 * Bulk actions the device list's bulk bar offers, with the target limits the
 * API enforces. Mirrored constants are checked by
 * apps/api/src/__tests__/deviceBulkActions.parity.test.ts.
 */
export type DeviceBulkActionId =
  | 'compare'
  | 'reboot'
  | 'reboot-safe-mode'
  | 'shutdown'
  | 'lock'
  | 'send-message'
  | 'run-script'
  | 'deploy-software'
  | 'maintenance-on'
  | 'maintenance-off'
  | 'move-site'
  | 'add-to-group'
  | 'remove-from-group'
  | 'wake'
  | 'link-multiboot'
  | 'link-vm-host'
  | 'decommission'
  | 'delete-manual'
  | 'restore'
  | 'permanent-delete'
  | 'patch-scan'
  | 'patch-install'
  | 'group-admit'
  | 'group-dismiss'
  | 'software-remove';

/**
 * Bulk actions only the page that offers them adds (`DeviceListView`
 * `pageActions`), never the standard bulk bar of every device list. They still
 * resolve "all matching" through `/devices/query/targets` like any other id.
 */
export const DEVICE_PAGE_BULK_ACTION_IDS = ['patch-scan', 'patch-install', 'group-admit', 'group-dismiss', 'software-remove'] as const satisfies readonly DeviceBulkActionId[];
export type DevicePageBulkActionId = typeof DEVICE_PAGE_BULK_ACTION_IDS[number];
/** The bulk actions every device list's standard registry offers. */
export type DeviceStandardBulkActionId = Exclude<DeviceBulkActionId, DevicePageBulkActionId>;

const PAGE_IDS: ReadonlySet<string> = new Set(DEVICE_PAGE_BULK_ACTION_IDS);

export function isDevicePageBulkActionId(id: string): id is DevicePageBulkActionId {
  return PAGE_IDS.has(id);
}

export interface DeviceBulkActionLimits {
  minTargets: number;
  maxTargets: number;
  classes: DeviceRowClass[];
  /** Statuses the action skips. */
  excludeStatuses: string[];
  /** All targets must belong to one organization. */
  sameOrg?: true;
  /**
   * An admission decision: the states of the group's review list it takes. The
   * group is the one the query's `admission` projection names.
   */
  admissionStates?: readonly GroupAdmissionState[];
  /** Whether the action may target "all matching the filter" instead of a page selection. */
  matching: boolean;
  /**
   * Skips devices that are not in maintenance, by the rule of `isInMaintenance`
   * (status, or a running lease), which no status list can state.
   */
  inMaintenance?: true;
  /**
   * Skips devices whose agent cannot lock the signed-in session, by the one
   * rule in utils/deviceLock.ts (OS, then minimum agent version), so "all
   * matching" counts and caps only devices Lock can run on (#14375).
   */
  lockable?: true;
  /**
   * Skips devices with nothing a patch install would take, by the rule of
   * `POST /patches/install` (`bulkInstallableDeviceSql` in the API), so "all
   * matching" counts and caps only devices the install then queues (#14586).
   */
  patchInstallable?: true;
}

// Statuses that are not `decommissioned`: restore and permanent delete act only
// on removed devices.
const NOT_REMOVED = ['online', 'offline', 'maintenance', 'quarantined', 'updating', 'pending'];

const command = (maxTargets = 500): DeviceBulkActionLimits => ({
  minTargets: 1,
  maxTargets,
  classes: ['agent'],
  excludeStatuses: ['decommissioned'],
  matching: true,
});

const admission = (action: 'admit' | 'dismiss'): DeviceBulkActionLimits => ({
  ...command(MAX_GROUP_ADMISSION_DEVICE_IDS),
  admissionStates: GROUP_ADMISSION_ACTION_STATES[action],
});

export const DEVICE_BULK_ACTIONS: Record<DeviceBulkActionId, DeviceBulkActionLimits> = {
  compare: { minTargets: 2, maxTargets: 4, classes: ['agent'], excludeStatuses: [], matching: false },
  reboot: command(),
  'reboot-safe-mode': command(),
  shutdown: command(),
  lock: { ...command(), lockable: true },
  'send-message': command(),
  'run-script': command(),
  'deploy-software': { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: [], matching: true },
  // End maintenance acts only on a device in maintenance and Wake has nothing to
  // do for one already online. Both skip the rest, so "all matching" counts the
  // same devices the ticked-row menu does (#14307).
  'maintenance-on': { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: [], matching: true },
  'maintenance-off': { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: ['decommissioned'], inMaintenance: true, matching: true },
  'move-site': { minTargets: 1, maxTargets: 100, classes: ['agent'], excludeStatuses: [], sameOrg: true, matching: true },
  'add-to-group': { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: [], sameOrg: true, matching: true },
  'remove-from-group': { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: [], sameOrg: true, matching: true },
  wake: { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: ['online'], matching: true },
  'link-multiboot': { minTargets: 2, maxTargets: 10, classes: ['agent'], excludeStatuses: [], matching: false },
  'link-vm-host': { minTargets: 2, maxTargets: 10, classes: ['agent'], excludeStatuses: [], matching: false },
  decommission: command(),
  'delete-manual': { minTargets: 1, maxTargets: 500, classes: ['manual'], excludeStatuses: [], matching: true },
  restore: { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: NOT_REMOVED, matching: true },
  'permanent-delete': { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: NOT_REMOVED, matching: true },
  // POST /patches/scan and POST /patches/install. An install takes fewer
  // devices than a scan: a patch job installs a few devices at a time, so a
  // smaller set finishes inside the job's waiting period.
  'patch-scan': command(),
  'patch-install': { ...command(100), patchInstallable: true },
  // POST /groups/:id/admissions, for the group the list reviews.
  'group-admit': admission('admit'),
  'group-dismiss': admission('dismiss'),
  // POST /software-inventory/remove, for the title the Software inventory page shows.
  'software-remove': command(SOFTWARE_REMOVAL_MAX_DEVICES),
};

/** The standard registry's ids, in registry order. */
export const DEVICE_STANDARD_BULK_ACTION_IDS: readonly DeviceStandardBulkActionId[] = (
  Object.keys(DEVICE_BULK_ACTIONS) as DeviceBulkActionId[]
).filter((id): id is DeviceStandardBulkActionId => !isDevicePageBulkActionId(id));
