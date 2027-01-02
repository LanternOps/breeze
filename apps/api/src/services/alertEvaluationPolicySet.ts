/**
 * One alert evaluation's view of the device's policy (#14571): its hierarchy
 * and its candidate `monitors` and `maintenance` assignments, two statements,
 * read once by the evaluation and handed to every resolver it calls.
 *
 * For ONE evaluation of ONE device. Nothing here outlives the call: the
 * evaluator loads it at the start of its prelude and drops it at the end, so
 * a policy, assignment or membership change is seen by the next evaluation.
 *
 * It is a {@link DevicePolicySet} like the heartbeat's, read for these two
 * features only. The heartbeat's statement does not read `maintenance`, and
 * joins settings tables an alert evaluation never looks at.
 *
 * Tenancy: the evaluator runs in a SYSTEM context, so the ownership condition
 * of `policySetScope` (the device's org, or its partner's partner-wide
 * policies) and each resolver's own rule are what bound the rows, exactly as
 * they bound the resolvers' own reads in that context.
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import {
  configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
  configPolicyMaintenanceSettings,
  configurationPolicies,
} from '../db/schema';
import { loadDeviceHierarchy, type DeviceHierarchy } from './deviceHierarchy';
import {
  groupPolicySetRows,
  policySetScope,
  present,
  type DevicePolicySet,
  type DevicePolicySetOpts,
  type PolicySetFeatureType,
} from './devicePolicySet';
import type { MonitorResolution } from './monitors/monitorResolver';

export const ALERT_EVALUATION_FEATURE_TYPES = ['maintenance', 'monitors'] as const satisfies readonly PolicySetFeatureType[];

async function loadAlertEvaluationPolicySet(hierarchy: DeviceHierarchy): Promise<DevicePolicySet> {
  const link = configPolicyEffectiveFeatureLinks;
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
      featureType: link.featureType,
      featurePolicyId: link.featurePolicyId,
      inlineSettings: link.inlineSettings,
      maintenance: configPolicyMaintenanceSettings,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, and(
      eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
      eq(configurationPolicies.status, 'active'),
    ))
    // An assigned policy with neither link (its own or its parent's) contributes
    // nothing to either resolver, so it is not returned at all.
    .innerJoin(link, and(
      eq(link.configPolicyId, configurationPolicies.id),
      inArray(link.featureType, [...ALERT_EVALUATION_FEATURE_TYPES]),
    ))
    .leftJoin(configPolicyMaintenanceSettings, and(
      eq(configPolicyMaintenanceSettings.featureLinkId, link.id),
      eq(link.featureType, 'maintenance'),
    ))
    .where(policySetScope(hierarchy))
    .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id), asc(link.featureType));

  return groupPolicySetRows(hierarchy, rows.map((row) => ({
    ...row,
    featureType: row.featureType as PolicySetFeatureType,
    maintenance: present(row.maintenance),
    eventLog: null,
    hardwareMonitoring: null,
    patch: null,
    timeSync: null,
    onedrive: null,
  })), ALERT_EVALUATION_FEATURE_TYPES);
}

/** What one evaluation knows about its device's policy: the set, and the monitors when the caller already resolved them. */
export interface AlertEvaluationPolicies extends DevicePolicySetOpts {
  /** `resolveMonitorsForDevice`'s answer for this set's device (the network-check sweep, #14572). */
  monitorResolution?: MonitorResolution;
}

/**
 * The options one alert evaluation passes to `resolveMaintenanceConfigForDevice`,
 * `resolveMonitorsForDevice` and `getApplicableRules`. Undefined when the
 * device is gone: each of them then reads for itself and finds that too.
 */
export async function loadAlertEvaluationPolicies(deviceId: string): Promise<AlertEvaluationPolicies | undefined> {
  const hierarchy = await loadDeviceHierarchy(deviceId);
  if (!hierarchy) return undefined;
  return { hierarchy, policySet: await loadAlertEvaluationPolicySet(hierarchy) };
}
