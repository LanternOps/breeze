import { and, eq, inArray, or } from 'drizzle-orm';
import { db } from '../db';
import {
  configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  devices,
  organizations,
} from '../db/schema';
import type { HelperPermissionLevel } from './helperToolFilter';
import { assistRoleReadings } from './agentReportedDeviceRole';
import { sqlRoleOsMatch } from './devicePolicySet';
import { auditRefusedExecutionGroups } from './executionTargetGating';
import { executionGroupsForDevice } from './executionGroupMembers';

const DEFAULT_HELPER_PERMISSION_LEVEL: HelperPermissionLevel = 'standard';

const LEVEL_PRIORITY: Record<string, number> = {
  device: 5,
  device_group: 4,
  site: 3,
  organization: 2,
  partner: 1,
};

export function normalizeHelperPermissionLevel(value: unknown): HelperPermissionLevel | null {
  return value === 'basic' || value === 'standard' || value === 'extended' ? value : null;
}

export function deriveHelperPermissionLevelFromSettings(
  settings: unknown,
  fallback: HelperPermissionLevel = DEFAULT_HELPER_PERMISSION_LEVEL,
): HelperPermissionLevel {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return fallback;
  }

  return normalizeHelperPermissionLevel((settings as Record<string, unknown>).permissionLevel) ?? fallback;
}

export async function resolveHelperPermissionLevelForDevice(
  deviceId: string,
  fallback: HelperPermissionLevel = DEFAULT_HELPER_PERMISSION_LEVEL,
): Promise<HelperPermissionLevel> {
  const [device] = await db
    .select({ orgId: devices.orgId, siteId: devices.siteId, deviceRole: devices.deviceRole, deviceRoleSource: devices.deviceRoleSource, osType: devices.osType })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);

  if (!device) return fallback;

  const [org] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, device.orgId))
    .limit(1);

  // Field-provenance tiering — this resolver is a standalone
  // reader (it does not go through configurationPolicy.ts's tiered gate),
  // and the 'helper' feature type is entirely execution_gated (grants
  // technician/AI-chat capability to the on-device helper). A device that
  // self-selects into a group via an agent-reported filter field must not be
  // able to elevate its own helper permission level. It may LOWER it: simply
  // dropping such a group's row would hand the device the broader
  // assignment's level (or the fallback), which can only be higher.
  //
  // The helper level grants a capability, so a group's row is trusted only
  // when the group is one of the device's execution groups (contract C5,
  // `executionGroupMembers.ts`). Every stored group is still matched: a stored
  // group that is not an execution group is restrictive only, and its row,
  // when it would have won, is applied as a ceiling on what the trusted
  // assignments resolve to.
  const { storedGroupIds, executionGroupIds, refusedGroups } = await executionGroupsForDevice(deviceId, { scope: 'device' });
  if (refusedGroups.length > 0) {
    auditRefusedExecutionGroups(device.orgId, 'helper_permissions.execution_target_refused_agent_reported_fields', refusedGroups);
  }
  const executionGroupKeys = new Set(executionGroupIds.map((id) => id.toLowerCase()));
  // Stored and execution groups: while reviewed groups run, a device admitted
  // to a group whose rule no longer matches it has no stored row there.
  const groupIds = [...new Map([...storedGroupIds, ...executionGroupIds].map((id) => [id.toLowerCase(), id])).values()];

  const targetConditions = [
    and(eq(configPolicyAssignments.level, 'device'), eq(configPolicyAssignments.targetId, deviceId))!,
    and(eq(configPolicyAssignments.level, 'site'), eq(configPolicyAssignments.targetId, device.siteId))!,
    and(eq(configPolicyAssignments.level, 'organization'), eq(configPolicyAssignments.targetId, device.orgId))!,
  ];

  if (groupIds.length > 0) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'device_group'), inArray(configPolicyAssignments.targetId, groupIds))!,
    );
  }

  if (org?.partnerId) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'partner'), eq(configPolicyAssignments.targetId, org.partnerId))!,
    );
  }

  const candidateRows = await db
    .select({
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      assignmentPriority: configPolicyAssignments.priority,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'helper'),
      ),
    )
    .where(and(eq(configurationPolicies.status, 'active'), or(...targetConditions)));
  const ceilingOnly = (row: (typeof candidateRows)[number]) =>
    row.level === 'device_group' && !executionGroupKeys.has(row.targetId.toLowerCase());
  candidateRows.sort((a, b) => {
    const levelDiff = (LEVEL_PRIORITY[b.level] ?? 0) - (LEVEL_PRIORITY[a.level] ?? 0);
    if (levelDiff !== 0) return levelDiff;
    return a.assignmentPriority - b.assignmentPriority;
  });
  const levelFor = (deviceRole: string): HelperPermissionLevel => {
    // The assignment's role and OS filters, as for the helper settings the device is sent.
    const rows = candidateRows.filter((row) => sqlRoleOsMatch(row, { deviceRole, osType: device.osType }));
    const top = rows[0];
    if (!top) return fallback;
    const trusted = rows.find((row) => !ceilingOnly(row));
    const trustedLevel = trusted ? deriveHelperPermissionLevelFromSettings(trusted.inlineSettings, fallback) : fallback;
    if (!ceilingOnly(top)) return trustedLevel;
    return lowerHelperPermissionLevel(trustedLevel, deriveHelperPermissionLevelFromSettings(top.inlineSettings, trustedLevel));
  };
  return assistRoleReadings(device).map(levelFor).reduce(lowerHelperPermissionLevel);
}

const HELPER_LEVEL_RANK: Record<HelperPermissionLevel, number> = { basic: 0, standard: 1, extended: 2 };

/** The lower (more restrictive) of two helper permission levels. */
export function lowerHelperPermissionLevel(a: HelperPermissionLevel, b: HelperPermissionLevel): HelperPermissionLevel {
  return HELPER_LEVEL_RANK[b] < HELPER_LEVEL_RANK[a] ? b : a;
}
