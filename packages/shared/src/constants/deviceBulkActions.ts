import type { DeviceRowClass } from '../types/deviceList';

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
  | 'permanent-delete';

export interface DeviceBulkActionLimits {
  minTargets: number;
  maxTargets: number;
  classes: DeviceRowClass[];
  /** Statuses the action skips. */
  excludeStatuses: string[];
  /** All targets must belong to one organization. */
  sameOrg?: true;
  /** Whether the action may target "all matching the filter" instead of a page selection. */
  matching: boolean;
}

// Statuses that are not `decommissioned`: restore and permanent delete act only
// on removed devices.
const NOT_REMOVED = ['online', 'offline', 'maintenance', 'quarantined', 'updating', 'pending'];

const command = (): DeviceBulkActionLimits => ({
  minTargets: 1,
  maxTargets: 500,
  classes: ['agent'],
  excludeStatuses: ['decommissioned'],
  matching: true,
});

export const DEVICE_BULK_ACTIONS: Record<DeviceBulkActionId, DeviceBulkActionLimits> = {
  compare: { minTargets: 2, maxTargets: 4, classes: ['agent'], excludeStatuses: [], matching: false },
  reboot: command(),
  'reboot-safe-mode': command(),
  shutdown: command(),
  lock: command(),
  'send-message': command(),
  'run-script': command(),
  'deploy-software': { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: [], matching: true },
  'maintenance-on': { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: [], matching: true },
  'maintenance-off': { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: [], matching: true },
  'move-site': { minTargets: 1, maxTargets: 100, classes: ['agent'], excludeStatuses: [], sameOrg: true, matching: true },
  'add-to-group': { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: [], sameOrg: true, matching: true },
  'remove-from-group': { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: [], sameOrg: true, matching: true },
  wake: { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: [], matching: true },
  'link-multiboot': { minTargets: 2, maxTargets: 10, classes: ['agent'], excludeStatuses: [], matching: false },
  'link-vm-host': { minTargets: 2, maxTargets: 10, classes: ['agent'], excludeStatuses: [], matching: false },
  decommission: command(),
  'delete-manual': { minTargets: 1, maxTargets: 500, classes: ['manual'], excludeStatuses: [], matching: true },
  restore: { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: NOT_REMOVED, matching: true },
  'permanent-delete': { minTargets: 1, maxTargets: 500, classes: ['agent'], excludeStatuses: NOT_REMOVED, matching: true },
};
