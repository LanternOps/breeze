import { describe, it, expect } from 'vitest';
import { BULK_GROUP_MEMBERSHIP_CAP, DEVICE_BULK_ACTIONS, SOFTWARE_REMOVAL_MAX_DEVICES } from '@breeze/shared';
import {
  BULK_COMMAND_MAX_DEVICES,
  BULK_LIFECYCLE_MAX_DEVICES,
  BULK_SITE_MOVE_CAP,
  createLinkGroupSchema,
} from '../routes/devices/schemas';
import { SCRIPT_RUN_MAX_DEVICES } from '../services/scriptRunRequest';
import { MAINTENANCE_MAX_BULK_DEVICES } from '../services/maintenanceStepUpLimits';
import { MIN_LINK_GROUP_SIZE, MAX_LINK_GROUP_SIZE } from '../services/deviceLinkGroups';
import { PATCH_INSTALL_MAX_DEVICES, PATCH_SCAN_MAX_DEVICES, bulkInstallSchema, scanSchema } from '../routes/patches/schemas';

describe('DEVICE_BULK_ACTIONS mirrors the API caps', () => {
  it('software-remove maxTargets equals SOFTWARE_REMOVAL_MAX_DEVICES', () => {
    expect(SOFTWARE_REMOVAL_MAX_DEVICES).toBe(500);
    expect(DEVICE_BULK_ACTIONS['software-remove'].maxTargets).toBe(SOFTWARE_REMOVAL_MAX_DEVICES);
  });

  const commands = ['reboot', 'reboot-safe-mode', 'shutdown', 'lock', 'send-message', 'wake'] as const;
  it.each(commands)('%s matches the bulk command cap', (id) => {
    expect(DEVICE_BULK_ACTIONS[id].maxTargets).toBe(BULK_COMMAND_MAX_DEVICES);
  });
  it('run-script matches the script run cap', () => {
    expect(DEVICE_BULK_ACTIONS['run-script'].maxTargets).toBe(SCRIPT_RUN_MAX_DEVICES);
  });
  it('maintenance actions match the maintenance cap', () => {
    expect(DEVICE_BULK_ACTIONS['maintenance-on'].maxTargets).toBe(MAINTENANCE_MAX_BULK_DEVICES);
    expect(DEVICE_BULK_ACTIONS['maintenance-off'].maxTargets).toBe(MAINTENANCE_MAX_BULK_DEVICES);
  });
  it('lifecycle actions match the lifecycle cap', () => {
    for (const id of ['restore', 'permanent-delete'] as const) {
      expect(DEVICE_BULK_ACTIONS[id].maxTargets).toBe(BULK_LIFECYCLE_MAX_DEVICES);
    }
  });
  it('move-site matches the site move cap', () => {
    expect(DEVICE_BULK_ACTIONS['move-site'].maxTargets).toBe(BULK_SITE_MOVE_CAP);
  });
  it('group membership actions match the membership cap', () => {
    expect(DEVICE_BULK_ACTIONS['add-to-group'].maxTargets).toBe(BULK_GROUP_MEMBERSHIP_CAP);
    expect(DEVICE_BULK_ACTIONS['remove-from-group'].maxTargets).toBe(BULK_GROUP_MEMBERSHIP_CAP);
  });
  it('link actions match the link group size bounds and the request schema', () => {
    for (const id of ['link-multiboot', 'link-vm-host'] as const) {
      expect(DEVICE_BULK_ACTIONS[id].minTargets).toBe(MIN_LINK_GROUP_SIZE);
      expect(DEVICE_BULK_ACTIONS[id].maxTargets).toBe(MAX_LINK_GROUP_SIZE);
    }
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(createLinkGroupSchema.safeParse({ kind: 'multiboot', deviceIds: ids(MIN_LINK_GROUP_SIZE) }).success).toBe(true);
    expect(createLinkGroupSchema.safeParse({ kind: 'multiboot', deviceIds: ids(MIN_LINK_GROUP_SIZE - 1) }).success).toBe(false);
    expect(createLinkGroupSchema.safeParse({ kind: 'multiboot', deviceIds: ids(MAX_LINK_GROUP_SIZE) }).success).toBe(true);
    expect(createLinkGroupSchema.safeParse({ kind: 'multiboot', deviceIds: ids(MAX_LINK_GROUP_SIZE + 1) }).success).toBe(false);
  });
  it('only patch install skips devices with nothing to install, the rule POST /patches/install applies (#14586)', () => {
    expect(DEVICE_BULK_ACTIONS['patch-install'].patchInstallable).toBe(true);
    for (const [id, limits] of Object.entries(DEVICE_BULK_ACTIONS)) {
      if (id !== 'patch-install') expect(limits.patchInstallable, id).toBeUndefined();
    }
  });
  it('patch scan and install match the patch route caps and their request schemas', () => {
    expect(DEVICE_BULK_ACTIONS['patch-scan'].maxTargets).toBe(PATCH_SCAN_MAX_DEVICES);
    expect(DEVICE_BULK_ACTIONS['patch-install'].maxTargets).toBe(PATCH_INSTALL_MAX_DEVICES);
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(scanSchema.safeParse({ deviceIds: ids(PATCH_SCAN_MAX_DEVICES) }).success).toBe(true);
    expect(scanSchema.safeParse({ deviceIds: ids(PATCH_SCAN_MAX_DEVICES + 1) }).success).toBe(false);
    expect(bulkInstallSchema.safeParse({ deviceIds: ids(PATCH_INSTALL_MAX_DEVICES) }).success).toBe(true);
    expect(bulkInstallSchema.safeParse({ deviceIds: ids(PATCH_INSTALL_MAX_DEVICES + 1) }).success).toBe(false);
    expect(bulkInstallSchema.safeParse({ deviceIds: [] }).success).toBe(false);
  });
});
