/**
 * {@link DevicePolicySet}s for many devices at once (#14572): two statements
 * per 500 devices (the hierarchies, then every candidate assignment), for a
 * worker that resolves a fleet each tick.
 *
 * Each device gets its OWN set, holding exactly the assignments
 * `policySetScope` would have read for it alone: the statement reads the
 * chunk's candidates together, then {@link scopedTo} hands each device only
 * those that name it and are owned by its organization or its partner. The
 * resolvers apply their own rules on top, as they do to a set read for one
 * device. `devicePolicySetBatch.integration.test.ts` compares the two reads.
 *
 * For features whose settings are the link itself or are read elsewhere
 * (`monitors`: the attachments; `automation`: its rows; `pam`, `security`,
 * `system_protection`, `vulnerability`: the inline settings), and for
 * `time_sync`, whose settings table is joined only when it is asked for. A
 * feature that needs another settings table is not in the type.
 *
 * Runs in the caller's context (RLS applies). For ONE tick: nothing here is
 * kept, so a policy or membership change is seen by the next tick.
 */
import { and, asc, eq, inArray, isNull, or, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { configPolicyAssignments, configPolicyEffectiveFeatureLinks, configPolicyTimeSyncSettings, configurationPolicies } from '../db/schema';
import { loadDeviceHierarchies, type DeviceHierarchy } from './deviceHierarchy';
import {
  groupPolicySetRows,
  type DevicePolicySet,
  type PolicyAssignmentLevel,
  type PolicySetFeatureType,
  type PolicySetRow,
} from './devicePolicySet';

export type BatchPolicySetFeatureType = Extract<PolicySetFeatureType, 'automation' | 'monitors' | 'pam' | 'security' | 'system_protection' | 'time_sync' | 'vulnerability'>;

export const POLICY_SET_BATCH_SIZE = 500;

const present = (ids: ReadonlyArray<string | null | undefined>): string[] =>
  [...new Set(ids.filter((id): id is string => !!id))];

const candidateGroupIds = (h: DeviceHierarchy): string[] => present([...h.groupIds, ...(h.admittedGroupIds ?? [])]);

/** `policySetScope` over a chunk: a superset, narrowed per device by {@link scopedTo}. */
function chunkScope(hierarchies: readonly DeviceHierarchy[]): SQL {
  const orgIds = present(hierarchies.map((h) => h.orgId));
  const partnerIds = present(hierarchies.map((h) => h.org?.partnerId));
  const targets: Array<[PolicyAssignmentLevel, string[]]> = [
    ['device', hierarchies.map((h) => h.deviceId)],
    ['site', present(hierarchies.map((h) => h.siteId))],
    ['organization', orgIds],
    ['device_group', present(hierarchies.flatMap(candidateGroupIds))],
    ['partner', partnerIds],
  ];
  return and(
    or(
      inArray(configurationPolicies.orgId, orgIds),
      partnerIds.length > 0
        ? and(isNull(configurationPolicies.orgId), inArray(configurationPolicies.partnerId, partnerIds))
        : undefined,
    ),
    or(...targets.filter(([, ids]) => ids.length > 0).map(([level, ids]) =>
      and(eq(configPolicyAssignments.level, level), inArray(configPolicyAssignments.targetId, ids)))),
  )!;
}

/** The rows `policySetScope(h)` selects, in the statement's order. */
function scopedTo(h: DeviceHierarchy, byTarget: ReadonlyMap<string, ReadonlyArray<{ order: number; row: PolicySetRow }>>): PolicySetRow[] {
  const partnerId = h.org?.partnerId ?? null;
  const targets = [
    `device:${h.deviceId}`, `site:${h.siteId}`, `organization:${h.orgId}`,
    ...candidateGroupIds(h).map((id) => `device_group:${id}`),
    ...(partnerId ? [`partner:${partnerId}`] : []),
  ];
  return targets
    .flatMap((target) => byTarget.get(target) ?? [])
    .filter(({ row }) => row.policyOrgId === h.orgId
      || (partnerId !== null && row.policyOrgId === null && row.policyPartnerId === partnerId))
    .sort((a, b) => a.order - b.order)
    .map(({ row }) => row);
}

/** One set per device that exists, read for `featureTypes` only. A device that is gone has no entry. */
export async function loadDevicePolicySets(
  deviceIds: readonly string[],
  featureTypes: readonly BatchPolicySetFeatureType[],
): Promise<Map<string, DevicePolicySet>> {
  const sets = new Map<string, DevicePolicySet>();
  const unique = [...new Set(deviceIds)];
  for (let i = 0; i < unique.length; i += POLICY_SET_BATCH_SIZE) {
    const hierarchies = await loadDeviceHierarchies(unique.slice(i, i + POLICY_SET_BATCH_SIZE));
    if (hierarchies.length === 0) continue;
    const byTarget = new Map<string, Array<{ order: number; row: PolicySetRow }>>();
    for (const [order, row] of (await candidateRows(hierarchies, featureTypes)).entries()) {
      const target = `${row.level}:${row.targetId}`;
      const list = byTarget.get(target) ?? [];
      list.push({ order, row });
      byTarget.set(target, list);
    }
    for (const h of hierarchies) sets.set(h.deviceId, groupPolicySetRows(h, scopedTo(h, byTarget), featureTypes));
  }
  return sets;
}

async function candidateRows(
  hierarchies: readonly DeviceHierarchy[],
  featureTypes: readonly BatchPolicySetFeatureType[],
): Promise<PolicySetRow[]> {
  const link = configPolicyEffectiveFeatureLinks;
  const ts = configPolicyTimeSyncSettings;
  const withTimeSync = featureTypes.includes('time_sync');
  const query = db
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
      sourcePolicyId: link.sourcePolicyId,
      linkUpdatedAt: link.updatedAt,
      ...(withTimeSync ? { timeSync: ts } : {}),
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, and(
      eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
      eq(configurationPolicies.status, 'active'),
    ))
    // An assigned policy with none of the links (its own or its parent's)
    // contributes nothing to these features, so it is not returned at all.
    .innerJoin(link, and(
      eq(link.configPolicyId, configurationPolicies.id),
      inArray(link.featureType, [...featureTypes]),
    ))
    .where(chunkScope(hierarchies))
    .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id), asc(link.featureType))
    .$dynamic();
  const rows = await (withTimeSync
    ? query.leftJoin(ts, and(eq(ts.featureLinkId, link.id), eq(link.featureType, 'time_sync')))
    : query);
  return rows.map((row) => ({
    ...row,
    featureType: row.featureType as BatchPolicySetFeatureType,
    eventLog: null, hardwareMonitoring: null, patch: null, timeSync: row.timeSync ?? null, onedrive: null,
  }));
}
