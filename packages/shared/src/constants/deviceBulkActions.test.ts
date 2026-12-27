import { describe, it, expect } from 'vitest';
import {
  DEVICE_BULK_ACTIONS,
  DEVICE_PAGE_BULK_ACTION_IDS,
  DEVICE_STANDARD_BULK_ACTION_IDS,
  isDevicePageBulkActionId,
} from './deviceBulkActions';
import { MAX_GROUP_ADMISSION_DEVICE_IDS } from '../types/deviceGroupExecution';
import { DEVICE_STATUSES } from './index';

describe('DEVICE_BULK_ACTIONS', () => {
  it('every action has 1 <= minTargets <= maxTargets and at least one class', () => {
    for (const [id, a] of Object.entries(DEVICE_BULK_ACTIONS)) {
      expect(a.minTargets, id).toBeGreaterThanOrEqual(1);
      expect(a.maxTargets, id).toBeGreaterThanOrEqual(a.minTargets);
      expect(a.classes.length, id).toBeGreaterThan(0);
    }
  });
  it('compare and link actions are not matching-capable', () => {
    for (const id of ['compare', 'link-multiboot', 'link-vm-host'] as const) {
      expect(DEVICE_BULK_ACTIONS[id].matching, id).toBe(false);
    }
    expect(DEVICE_BULK_ACTIONS.reboot.matching).toBe(true);
  });
  it('move-site is same-org with a cap of 100', () => {
    expect(DEVICE_BULK_ACTIONS['move-site'].sameOrg).toBe(true);
    expect(DEVICE_BULK_ACTIONS['move-site'].maxTargets).toBe(100);
  });
  it('patch scan and install resolve all matching agents, skipping decommissioned ones', () => {
    for (const id of ['patch-scan', 'patch-install'] as const) {
      const limits = DEVICE_BULK_ACTIONS[id];
      expect(limits.matching, id).toBe(true);
      expect(limits.classes, id).toEqual(['agent']);
      expect(limits.excludeStatuses, id).toEqual(['decommissioned']);
      expect(limits.minTargets, id).toBe(1);
    }
  });
  it('group admit and dismiss resolve all matching agents in a state the decision applies to', () => {
    expect(DEVICE_BULK_ACTIONS['group-admit']).toEqual({
      minTargets: 1, maxTargets: MAX_GROUP_ADMISSION_DEVICE_IDS, classes: ['agent'], excludeStatuses: ['decommissioned'], matching: true,
      admissionStates: ['proposed', 'pinned_unmatched', 'dismissed'],
    });
    expect(DEVICE_BULK_ACTIONS['group-dismiss'].admissionStates).toEqual(['proposed', 'pinned_unmatched']);
    const withStates = Object.entries(DEVICE_BULK_ACTIONS).filter(([, limits]) => limits.admissionStates).map(([id]) => id);
    expect(withStates.sort()).toEqual(['group-admit', 'group-dismiss']);
  });
  it('wake skips online devices and disable maintenance takes only devices in maintenance (#14307)', () => {
    expect(DEVICE_BULK_ACTIONS.wake.excludeStatuses).toContain('online');
    // By the maintenance rule, not a status list: a device whose lease runs may read online.
    expect(DEVICE_BULK_ACTIONS['maintenance-off']).toMatchObject({ inMaintenance: true, excludeStatuses: ['decommissioned'] });
    expect(Object.entries(DEVICE_BULK_ACTIONS).filter(([, limits]) => limits.inMaintenance).map(([id]) => id)).toEqual(['maintenance-off']);
  });
  it('wake, start maintenance and deploy software skip removed devices, which the API refuses', () => {
    expect([...DEVICE_BULK_ACTIONS.wake.excludeStatuses].sort()).toEqual(['decommissioned', 'online']);
    expect(DEVICE_BULK_ACTIONS['maintenance-on'].excludeStatuses).toEqual(['decommissioned']);
    expect(DEVICE_BULK_ACTIONS['deploy-software'].excludeStatuses).toEqual(['decommissioned']);
  });
  it('restore and permanent delete skip every status but removed', () => {
    for (const id of ['restore', 'permanent-delete'] as const) {
      expect([...DEVICE_BULK_ACTIONS[id].excludeStatuses].sort(), id).toEqual(DEVICE_STATUSES.filter((status) => status !== 'decommissioned').sort());
    }
  });
  it('patch install takes at most 100 devices; patch scan keeps 500', () => {
    expect(DEVICE_BULK_ACTIONS['patch-install'].maxTargets).toBe(100);
    expect(DEVICE_BULK_ACTIONS['patch-scan'].maxTargets).toBe(500);
  });

  it('page-only ids are exactly the patch, group review and software removal actions and stay out of the standard set', () => {
    expect([...DEVICE_PAGE_BULK_ACTION_IDS].sort()).toEqual(['group-admit', 'group-dismiss', 'patch-install', 'patch-scan', 'software-remove']);
    for (const id of DEVICE_PAGE_BULK_ACTION_IDS) {
      expect(isDevicePageBulkActionId(id), id).toBe(true);
      expect(DEVICE_STANDARD_BULK_ACTION_IDS, id).not.toContain(id);
    }
    expect(isDevicePageBulkActionId('reboot')).toBe(false);
    expect(isDevicePageBulkActionId('toString')).toBe(false);
    expect([...DEVICE_STANDARD_BULK_ACTION_IDS, ...DEVICE_PAGE_BULK_ACTION_IDS].sort())
      .toEqual(Object.keys(DEVICE_BULK_ACTIONS).sort());
  });
});
