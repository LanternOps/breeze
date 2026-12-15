import { describe, it, expect } from 'vitest';
import {
  DEVICE_BULK_ACTIONS,
  DEVICE_PAGE_BULK_ACTION_IDS,
  DEVICE_STANDARD_BULK_ACTION_IDS,
  isDevicePageBulkActionId,
} from './deviceBulkActions';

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
  it('patch install takes at most 100 devices; patch scan keeps 500', () => {
    expect(DEVICE_BULK_ACTIONS['patch-install'].maxTargets).toBe(100);
    expect(DEVICE_BULK_ACTIONS['patch-scan'].maxTargets).toBe(500);
  });

  it('page-only ids are exactly the patch actions and stay out of the standard set', () => {
    expect([...DEVICE_PAGE_BULK_ACTION_IDS].sort()).toEqual(['patch-install', 'patch-scan']);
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
