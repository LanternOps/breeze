import { describe, it, expect } from 'vitest';
import { DEVICE_BULK_ACTIONS } from './deviceBulkActions';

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
});
