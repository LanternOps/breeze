/**
 * Whether the policies still cover a backup selection, for many devices at
 * once (policyCoversSelection says what covering means):
 *
 *   - a policy is in force for the device: it decides, whether or not it made
 *     the backup;
 *   - none is in force, but inactive ones are still assigned: they decide by
 *     what they say now;
 *   - neither: not covered.
 */
import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm';
import { db } from '../db';
import {
  backupProfiles, configPolicyAssignments, configPolicyBackupSettings, configPolicyEffectiveFeatureLinks,
  configurationPolicies, devices, organizations,
} from '../db/schema';
import { policyCoversSelection, type BackupPolicyContents, type SnapshotSelection } from './backupSelection';
import { storedGroupIdsForDevices } from './executionGroupMembers';
import { matchesRoleOsFilter, resolveOrgDefaultBackupConfigId, sortByHierarchy } from './featureConfigResolver';
import type { DbExecutor } from './monitors/monitorCompiler';
import { isUnassignedPoolOrgType } from './unassignedPool/orgType';

type DeviceBackupPolicy = BackupPolicyContents & { featureLinkId: string };

export type DeviceBackupPolicies = {
  /** The policy `resolveBackupConfigForDevice` finds for the device. */
  inForce: DeviceBackupPolicy | null;
  /** Inactive policies that are still assigned to the device. */
  paused: DeviceBackupPolicy[];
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
  const defaults = new Map<string, string | null>();
  for (let start = 0; start < unique.length; start += CHUNK) {
    await loadChunk(unique.slice(start, start + CHUNK), executor, defaults, result);
  }
  return result;
}

async function loadChunk(
  ids: string[], executor: DbExecutor, defaults: Map<string, string | null>, result: Map<string, DeviceBackupPolicies>,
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
    settings: configPolicyBackupSettings, profileSelections: backupProfiles.selections,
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
  for (const orgId of orgIds) {
    if (!defaults.has(orgId)) defaults.set(orgId, await resolveOrgDefaultBackupConfigId(orgId));
  }

  for (const device of fleet) {
    // A policy belongs to the device's organization, or to the partner of it.
    const applicable = assignments.filter(row => {
      const owned = row.orgId ? row.orgId === device.orgId : !!device.partnerId && row.partnerId === device.partnerId;
      const targeted = row.assignmentLevel === 'device_group' ? device.groupIds.has(row.targetId)
        : row.targetId === { device: device.id, site: device.siteId, organization: device.orgId, partner: device.partnerId }[row.assignmentLevel];
      return owned && targeted && matchesRoleOsFilter(row, device);
    });
    const contents = ({ featureLinkId, featurePolicyId, settings, profileSelections }: typeof applicable[number]): DeviceBackupPolicy => {
      const profileId = settings?.backupProfileId ?? null;
      // The order of resolveBackupConfigForDevice. An old link without a profile names its destination itself.
      const configId = settings?.destinationConfigId ?? (profileId ? null : featurePolicyId) ?? defaults.get(device.orgId) ?? null;
      return { featureLinkId, configId, profileId, profileSelections, settings };
    };
    const winner = applicable.find(row => row.status === 'active');
    result.set(device.id, {
      inForce: winner ? contents(winner) : null,
      paused: applicable.filter(row => row.status === 'inactive').map(contents),
      inUse: device.status !== 'decommissioned' && !device.isEphemeral && !device.parked,
    });
  }
}

/** The given selections that a policy still covers. */
export async function coveredSelections<T extends SnapshotSelection>(selections: readonly T[]): Promise<T[]> {
  if (selections.length === 0) return [];
  const policies = await loadDeviceBackupPolicies(selections.map(selection => selection.deviceId));
  return selections.filter(selection => {
    const device = policies.get(selection.deviceId);
    if (!device?.inUse) return false;
    return (device.inForce ? [device.inForce] : device.paused).some(policy => policyCoversSelection(policy, selection));
  });
}
