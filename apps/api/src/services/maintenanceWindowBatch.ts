/**
 * {@link checkDeviceMaintenanceWindow} for many devices: a fixed number of
 * statements per batch, whatever the number of devices (#14841).
 *
 * Not a second rule. Each device gets its own policy set (`devicePolicySet.ts`),
 * read here for all of a batch at once, and the winner is ranked by
 * `resolveMaintenanceConfigForDevice` from that set, as in the alert
 * evaluation. The groups that hold a window are judged per device
 * (`primeExecutionGroups`), as the claim path judges them.
 *
 * Runs in the caller's own DB context, as the one-device function does.
 */
import { and, asc, eq, inArray, isNull, or, type SQL } from 'drizzle-orm';
import { db } from '../db';
import {
  configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
  configPolicyMaintenanceSettings,
  configurationPolicies,
} from '../db/schema';
import { loadDeviceHierarchies, type DeviceHierarchy } from './deviceHierarchy';
import { groupPolicySetRows, type DevicePolicySet, type PolicyAssignmentLevel, type PolicySetRow } from './devicePolicySet';
import { primeExecutionGroups } from './executionGatedAssignments';
import { maintenanceWindowStatusOf, resolveMaintenanceConfigForDevice, type MaintenanceWindowStatus } from './featureConfigResolver';

/** Devices per batch. A caller that batches its own work uses the same size. */
export const MAINTENANCE_BATCH_SIZE = 500;

/** The assignments that may target the device; `applicableCandidates` applies the resolver's own rule. */
function targetsOf(h: DeviceHierarchy): Array<[PolicyAssignmentLevel, string]> {
  return [
    ['device', h.deviceId],
    ['site', h.siteId],
    ['organization', h.orgId],
    ...[...new Set([...h.groupIds, ...(h.admittedGroupIds ?? [])])].map((id): [PolicyAssignmentLevel, string] => ['device_group', id]),
    ...(h.org ? [['partner', h.org.partnerId] as [PolicyAssignmentLevel, string]] : []),
  ];
}
const targetKey = (level: string, targetId: string) => `${level}:${targetId.toLowerCase()}`;

/** Every maintenance assignment that may target one of the devices, in the order one device's set is read in. */
async function readMaintenanceRows(hierarchies: readonly DeviceHierarchy[]): Promise<PolicySetRow[]> {
  const link = configPolicyEffectiveFeatureLinks;
  const byLevel = new Map<PolicyAssignmentLevel, Set<string>>();
  for (const [level, id] of hierarchies.flatMap(targetsOf)) byLevel.set(level, (byLevel.get(level) ?? new Set()).add(id));
  const partnerIds = [...(byLevel.get('partner') ?? [])];
  const ownership: SQL[] = [inArray(configurationPolicies.orgId, [...byLevel.get('organization')!])];
  if (partnerIds.length > 0) {
    ownership.push(and(isNull(configurationPolicies.orgId), inArray(configurationPolicies.partnerId, partnerIds))!);
  }
  const rows = await db
    .select({
      assignmentId: configPolicyAssignments.id,
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      priority: configPolicyAssignments.priority,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
      policyId: configurationPolicies.id,
      policyName: configurationPolicies.name,
      policyOrgId: configurationPolicies.orgId,
      policyPartnerId: configurationPolicies.partnerId,
      parentPolicyId: configurationPolicies.parentPolicyId,
      linkId: link.id,
      featurePolicyId: link.featurePolicyId,
      inlineSettings: link.inlineSettings,
      maintenance: configPolicyMaintenanceSettings,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, and(
      eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
      eq(configurationPolicies.status, 'active'),
    ))
    .innerJoin(link, and(eq(link.configPolicyId, configurationPolicies.id), eq(link.featureType, 'maintenance')))
    .innerJoin(configPolicyMaintenanceSettings, eq(configPolicyMaintenanceSettings.featureLinkId, link.id))
    .where(and(
      or(...ownership),
      or(...[...byLevel].map(([level, ids]) => and(eq(configPolicyAssignments.level, level), inArray(configPolicyAssignments.targetId, [...ids])))),
    ))
    .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id));
  return rows.map((row) => ({
    ...row,
    featureType: 'maintenance',
    eventLog: null,
    hardwareMonitoring: null,
    patch: null,
    timeSync: null,
    onedrive: null,
  }));
}

async function loadMaintenancePolicySets(hierarchies: readonly DeviceHierarchy[]): Promise<DevicePolicySet[]> {
  if (hierarchies.length === 0) return [];
  const byTarget = new Map<string, Array<{ at: number; row: PolicySetRow }>>();
  for (const [at, row] of (await readMaintenanceRows(hierarchies)).entries()) {
    const key = targetKey(row.level, row.targetId);
    byTarget.set(key, [...(byTarget.get(key) ?? []), { at, row }]);
  }
  return hierarchies.map((hierarchy) => groupPolicySetRows(
    hierarchy,
    targetsOf(hierarchy).flatMap(([level, id]) => byTarget.get(targetKey(level, id)) ?? []).sort((a, b) => a.at - b.at).map(({ row }) => row),
    ['maintenance'],
  ));
}

type DeviceMaintenanceSettings = Awaited<ReturnType<typeof resolveMaintenanceConfigForDevice>>;

/** The winning maintenance settings by device id, null for none. A device that is not visible is absent. */
export async function resolveMaintenanceSettingsForDevices(deviceIds: readonly string[]): Promise<Map<string, DeviceMaintenanceSettings>> {
  const out = new Map<string, DeviceMaintenanceSettings>();
  const ids = [...new Set(deviceIds)];
  // Sequential on purpose: the statements share the caller's connection.
  for (let i = 0; i < ids.length; i += MAINTENANCE_BATCH_SIZE) {
    const sets = await loadMaintenancePolicySets(await loadDeviceHierarchies(ids.slice(i, i + MAINTENANCE_BATCH_SIZE)));
    await primeExecutionGroups(sets);
    for (const policySet of sets) {
      out.set(policySet.deviceId, await resolveMaintenanceConfigForDevice(policySet.deviceId, { hierarchy: policySet.hierarchy, policySet }));
    }
  }
  return out;
}

/** By device id. A device that is not visible is absent: it is in no window. */
export async function checkDeviceMaintenanceWindows(
  deviceIds: readonly string[],
  now: Date,
): Promise<Map<string, MaintenanceWindowStatus>> {
  const settings = await resolveMaintenanceSettingsForDevices(deviceIds);
  return new Map([...settings].map(([deviceId, row]) => [deviceId, maintenanceWindowStatusOf(row, now)]));
}
