/**
 * Whether the policies still cover a backup selection, for many devices at
 * once: the question `readSeedGate` (backupSeedContinuation.ts) answers for an
 * open series, with the same rules (policyRunsSelection, policyUnresolved).
 *
 *   - its policy is in force for the device and runs it: covered;
 *   - its policy is in force, but its profile or destination cannot be
 *     resolved: covered (nobody removed it);
 *   - no policy is in force, and an inactive one with its link is still
 *     assigned: covered (paused);
 *   - anything else (unassigned, archived, another policy in force, another
 *     destination, the mode or target left out): not covered.
 */
import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm';
import { db } from '../db';
import {
  backupProfiles, configPolicyAssignments, configPolicyBackupSettings, configPolicyEffectiveFeatureLinks,
  configurationPolicies, devices, organizations,
} from '../db/schema';
import { policyRunsSelection, policyUnresolved, type BackupPolicyInForce, type SnapshotSelection } from './backupSelection';
import { storedGroupIdsForDevices } from './executionGroupMembers';
import { matchesRoleOsFilter, resolveBackupLinkSelection, resolveOrgDefaultBackupConfigId, sortByHierarchy } from './featureConfigResolver';
import type { DbExecutor } from './monitors/monitorCompiler';
import { isUnassignedPoolOrgType } from './unassignedPool/orgType';

export type DeviceBackupPolicies = {
  /** What `resolveBackupConfigForDevice` answers for the device. */
  inForce: BackupPolicyInForce | null;
  /** Backup links of inactive policies that are still assigned to the device. */
  pausedLinkIds: ReadonlySet<string>;
  /** Backups run on the device: not retired, not a session device, not waiting for an organization. */
  inUse: boolean;
};

const CHUNK = 500;

/**
 * The backup policies of each device, in a fixed number of statements per 500
 * devices. Runs in the caller's context: a device or policy it cannot see is
 * left out. The integration tests compare it with the per-device resolver.
 */
export async function loadDeviceBackupPolicies(
  deviceIds: readonly string[], executor: DbExecutor = db,
): Promise<Map<string, DeviceBackupPolicies>> {
  const unique = [...new Set(deviceIds)];
  const result = new Map<string, DeviceBackupPolicies>();
  const defaults = new Map<string, Promise<string | null>>();
  for (let start = 0; start < unique.length; start += CHUNK) {
    await loadChunk(unique.slice(start, start + CHUNK), executor, defaults, result);
  }
  return result;
}

async function loadChunk(
  ids: string[], executor: DbExecutor, defaults: Map<string, Promise<string | null>>, result: Map<string, DeviceBackupPolicies>,
) {
  const rows = await executor.select({
    id: devices.id, orgId: devices.orgId, siteId: devices.siteId, deviceRole: devices.deviceRole, osType: devices.osType,
    status: devices.status, isEphemeral: devices.isEphemeral, partnerId: organizations.partnerId, orgType: organizations.type,
  }).from(devices).leftJoin(organizations, eq(organizations.id, devices.orgId)).where(inArray(devices.id, ids));
  if (rows.length === 0) return;
  const groups = await storedGroupIdsForDevices(rows.map(row => row.id), executor);
  // Nothing of the partner applies to a device that waits for its organization.
  const fleet = rows.map(row => {
    const parked = isUnassignedPoolOrgType(row.orgType);
    return { ...row, parked, partnerId: parked ? null : row.partnerId, groupIds: new Set(groups.get(row.id) ?? []) };
  });

  const orgIds = [...new Set(fleet.map(device => device.orgId))];
  const partnerIds = [...new Set(fleet.flatMap(device => device.partnerId ?? []))];
  const at = (level: typeof configPolicyAssignments.$inferSelect['level'], targets: string[]) => targets.length === 0 ? undefined
    : and(eq(configPolicyAssignments.level, level), inArray(configPolicyAssignments.targetId, [...new Set(targets)]));
  const assignments = await executor.select({
    assignmentLevel: configPolicyAssignments.level, targetId: configPolicyAssignments.targetId,
    assignmentPriority: configPolicyAssignments.priority, assignmentCreatedAt: configPolicyAssignments.createdAt,
    roleFilter: configPolicyAssignments.roleFilter, osFilter: configPolicyAssignments.osFilter,
    status: configurationPolicies.status, orgId: configurationPolicies.orgId, partnerId: configurationPolicies.partnerId,
    featureLinkId: configPolicyEffectiveFeatureLinks.id, featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId,
    backupSettings: configPolicyBackupSettings, profileSelections: backupProfiles.selections,
  })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, eq(configurationPolicies.id, configPolicyAssignments.configPolicyId))
    .innerJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id), eq(configPolicyEffectiveFeatureLinks.featureType, 'backup')))
    .leftJoin(configPolicyBackupSettings, eq(configPolicyBackupSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id))
    .leftJoin(backupProfiles, eq(backupProfiles.id, configPolicyBackupSettings.backupProfileId))
    .where(and(
      inArray(configurationPolicies.status, ['active', 'inactive']),
      or(inArray(configurationPolicies.orgId, orgIds), partnerIds.length === 0 ? undefined
        : and(isNull(configurationPolicies.orgId), inArray(configurationPolicies.partnerId, partnerIds))),
      or(at('device', ids), at('device_group', fleet.flatMap(device => [...device.groupIds])),
        at('site', fleet.map(device => device.siteId)), at('organization', orgIds), at('partner', partnerIds)),
    ))
    .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id));
  sortByHierarchy(assignments);

  for (const device of fleet) {
    const applicable = assignments.filter(row => {
      const owned = row.orgId ? row.orgId === device.orgId : !!device.partnerId && row.partnerId === device.partnerId;
      const targeted = row.assignmentLevel === 'device_group' ? device.groupIds.has(row.targetId)
        : row.targetId === { device: device.id, site: device.siteId, organization: device.orgId, partner: device.partnerId }[row.assignmentLevel];
      return owned && targeted && matchesRoleOsFilter(row, device);
    });
    const winner = applicable.find(row => row.status === 'active');
    let inForce: BackupPolicyInForce | null = null;
    if (winner) {
      const { configId, ...selection } = resolveBackupLinkSelection(winner);
      if (!configId && !defaults.has(device.orgId)) defaults.set(device.orgId, resolveOrgDefaultBackupConfigId(device.orgId));
      inForce = {
        ...selection, featureLinkId: winner.featureLinkId, settings: winner.backupSettings,
        configId: configId ?? await defaults.get(device.orgId)!,
      };
    }
    result.set(device.id, {
      inForce,
      pausedLinkIds: new Set(applicable.filter(row => row.status === 'inactive').map(row => row.featureLinkId)),
      inUse: device.status !== 'decommissioned' && !device.isEphemeral && !device.parked,
    });
  }
}

/** The given selections that a policy still covers. */
export async function coveredSelections<T extends SnapshotSelection>(selections: readonly T[]): Promise<T[]> {
  const policies = await loadDeviceBackupPolicies(selections.map(selection => selection.deviceId));
  return selections.filter(selection => {
    const device = policies.get(selection.deviceId);
    if (!device?.inUse) return false;
    return device.inForce
      ? policyRunsSelection(device.inForce, selection) || policyUnresolved(device.inForce, selection)
      : device.pausedLinkIds.has(selection.featureLinkId);
  });
}
