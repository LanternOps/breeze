/**
 * The configuration policies that reach a site from above it (#14513), behind
 * `GET /orgs/sites/:id/applied-policies` (`routes/siteAppliedPolicies.ts`).
 * The response type is `SiteAppliedPolicies` in `@breeze/shared`.
 *
 * Which rows: every assignment of an active policy with at least one feature,
 * owned by the site's organization or its partner (as in the resolver,
 * `resolveEffectiveConfig`), that targets
 *
 * - the partner or the organization: always, with 0 matching devices when the
 *   assignment's role and OS filters match none here;
 * - a device group of the organization or the partner: only with at least one
 *   stored member at the site that passes the filters.
 *
 * Assignments at the site itself are the Policies tab's first list
 * (`configPolicyTargetAssignments.ts`); those to one device are on the device.
 *
 * Which devices: the site's Devices tab in the agent class. The conditions are
 * the device list's own (`deviceListScopeConditions`) and group members are its
 * stored members, so a row's count equals the total of the list its link opens
 * (`siteDevicesMatching` in the web app's `lib/siteLinks.ts`).
 *
 * What a row says: the policy's name, the level, the feature types and a count
 * at this site; never settings, other targets or other counts. A policy must
 * pass the caller's read rule (`policyReadCondition`), and a group is named
 * only when the device list would let the caller filter on it
 * (`readableGroupIds`).
 *
 * Cost: a fixed number of statements, however many groups or devices. The three
 * that read devices (the two counts, and the read rule of the policies, which
 * asks whether a policy reaches the caller's devices) each run under their own
 * time limit. Memberships are read only for groups that carry an assignment,
 * because the row security check on each membership row is most of the time. No
 * device id leaves the database.
 *
 * The caller resolves and access-checks the site first and calls this inside
 * the request's DB access context, so every read runs under RLS.
 */
import { and, eq, inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import type { SiteAppliedPolicies, SiteAppliedPolicyLevel, SiteAppliedPolicyRow } from '@breeze/shared';
import { db, withDbTransaction } from '../db';
import { isStatementTimeoutError } from '../db/requestStatementTimeout';
import { lockTimeoutWasChanged, tightenStatementTimeout } from '../db/lockTimeout';
import {
  configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  deviceGroupMemberships,
  deviceGroups,
  devices,
  organizations,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { RETIRED_CONFIG_FEATURE_TYPES } from './configFeatureTypes';
import { readablePolicyIds } from './configPolicyReadable';
import { readableGroupIds } from './deviceListQuery/groups';
import { deviceListScopeConditions } from './deviceListQuery/scope';
import { matchesRoleOsFilter, type DeviceRoleOs, type RoleOsFilterable } from './featureConfigResolver';
import type { UserPermissions } from './permissions';

/** The most each of the three device-reading statements may take. */
export const SITE_APPLIED_POLICIES_STATEMENT_TIMEOUT_MS = 3000;

/** One of the device-reading statements ran past its limit: the route's 503. */
export class SiteAppliedPoliciesTimeoutError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('Counting the devices at this site took too long. Try again.', options);
    this.name = 'SiteAppliedPoliciesTimeoutError';
  }
}

type DeviceCount = DeviceRoleOs & { count: number };

const LEVEL_ORDER: Record<SiteAppliedPolicyLevel, number> = { partner: 0, organization: 1, device_group: 2 };

/**
 * Runs one statement in a savepoint under the local time limit. The catch is
 * outside the savepoint, which has rolled back, so the request's transaction
 * stays usable for the 503 (docs/agents/tenancy-rls.md).
 */
async function bounded<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await withDbTransaction(async () => {
      const priorMs = await tightenStatementTimeout(db, SITE_APPLIED_POLICIES_STATEMENT_TIMEOUT_MS);
      const result = await read();
      // A released savepoint keeps a local setting until the request ends.
      if (lockTimeoutWasChanged(priorMs, SITE_APPLIED_POLICIES_STATEMENT_TIMEOUT_MS)) {
        await db.execute(sql`SELECT set_config('statement_timeout', ${`${priorMs}ms`}, true)`);
      }
      return result;
    });
  } catch (error) {
    // Not every 57014: a statement cancelled on purpose is not one that took too long.
    if (isStatementTimeoutError(error)) throw new SiteAppliedPoliciesTimeoutError({ cause: error });
    throw error;
  }
}

function matching(counts: readonly DeviceCount[], assignment: RoleOsFilterable): number {
  return counts.reduce((sum, row) => (matchesRoleOsFilter(assignment, row) ? sum + row.count : sum), 0);
}

export async function listSiteAppliedPolicies(
  site: { id: string; orgId: string },
  auth: AuthContext,
  permissions: UserPermissions,
): Promise<SiteAppliedPolicies> {
  const [org] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, site.orgId))
    .limit(1);
  // The route found the site in this organization; without the row there is no
  // partner to read, and a list without its rows would be wrong, not empty.
  if (!org) throw new Error(`Site applied policies: the organization of site ${site.id} is not readable`);
  const { partnerId } = org;

  const atSite = and(
    ...deviceListScopeConditions(auth, permissions, { scope: { orgIds: [site.orgId], siteIds: [site.id] } }),
  ) as SQL;
  const count = sql<number>`count(*)::int`;

  // 1. The site's devices by role and OS.
  const siteDevices: DeviceCount[] = await bounded(() => db
    .select({ deviceRole: devices.deviceRole, osType: devices.osType, count })
    .from(devices)
    .where(atSite)
    .groupBy(devices.deviceRole, devices.osType));

  // 2. The candidate assignments.
  const candidates = await db
    .select({
      assignmentId: configPolicyAssignments.id,
      level: configPolicyAssignments.level,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
      policyId: configurationPolicies.id,
      policyName: configurationPolicies.name,
      groupId: deviceGroups.id,
      groupName: deviceGroups.name,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, and(
      eq(configurationPolicies.id, configPolicyAssignments.configPolicyId),
      eq(configurationPolicies.status, 'active'),
      or(
        eq(configurationPolicies.orgId, site.orgId),
        and(isNull(configurationPolicies.orgId), eq(configurationPolicies.partnerId, partnerId)),
      ),
    ))
    .leftJoin(deviceGroups, and(
      eq(configPolicyAssignments.level, 'device_group'),
      eq(deviceGroups.id, configPolicyAssignments.targetId),
      or(
        eq(deviceGroups.orgId, site.orgId),
        and(isNull(deviceGroups.orgId), eq(deviceGroups.partnerId, partnerId)),
      ),
    ))
    .where(or(
      and(eq(configPolicyAssignments.level, 'partner'), eq(configPolicyAssignments.targetId, partnerId)),
      and(eq(configPolicyAssignments.level, 'organization'), eq(configPolicyAssignments.targetId, site.orgId)),
      and(eq(configPolicyAssignments.level, 'device_group'), sql`${deviceGroups.id} IS NOT NULL`),
    ));

  // 3. What those policies carry, and which policies and groups the caller may read.
  const policyIds = [...new Set(candidates.map((row) => row.policyId))];
  const readablePolicies = new Set(await bounded(() => readablePolicyIds(auth, policyIds)));
  const features = new Map<string, Set<string>>();
  if (readablePolicies.size > 0) {
    const links = await db
      .select({ policyId: configPolicyEffectiveFeatureLinks.configPolicyId, featureType: configPolicyEffectiveFeatureLinks.featureType })
      .from(configPolicyEffectiveFeatureLinks)
      .where(and(
        inArray(configPolicyEffectiveFeatureLinks.configPolicyId, [...readablePolicies]),
        notInArray(configPolicyEffectiveFeatureLinks.featureType, [...RETIRED_CONFIG_FEATURE_TYPES]),
      ));
    for (const link of links) {
      const types = features.get(link.policyId) ?? new Set<string>();
      types.add(link.featureType);
      features.set(link.policyId, types);
    }
  }
  const applicable = candidates.filter((row) => features.has(row.policyId));
  const groupIds = [...new Set(applicable.flatMap((row) => (row.groupId ? [row.groupId] : [])))];
  const nameableGroups = await readableGroupIds(db, auth, permissions, groupIds);

  // 4. The members at the site of the groups that carry an assignment.
  const groupDevices = new Map<string, DeviceCount[]>();
  if (groupIds.length > 0) {
    const members = await bounded(() => db
      .select({ groupId: deviceGroupMemberships.groupId, deviceRole: devices.deviceRole, osType: devices.osType, count })
      .from(deviceGroupMemberships)
      .innerJoin(devices, eq(devices.id, deviceGroupMemberships.deviceId))
      .where(and(inArray(deviceGroupMemberships.groupId, groupIds), atSite))
      .groupBy(deviceGroupMemberships.groupId, devices.deviceRole, devices.osType));
    for (const { groupId, ...row } of members) {
      const rows = groupDevices.get(groupId) ?? [];
      rows.push(row);
      groupDevices.set(groupId, rows);
    }
  }

  const rows = applicable.flatMap((row): SiteAppliedPolicyRow[] => {
    const counts = row.groupId ? groupDevices.get(row.groupId) ?? [] : siteDevices;
    const matchingDevices = matching(counts, row);
    if (row.groupId && matchingDevices === 0) return [];
    const named = row.groupId !== null && row.groupName !== null && nameableGroups.has(row.groupId.toLowerCase());
    return [{
      assignmentId: row.assignmentId,
      policy: { id: row.policyId, name: row.policyName },
      level: row.level as SiteAppliedPolicyLevel,
      group: named ? { id: row.groupId!, name: row.groupName! } : null,
      roleFilter: row.roleFilter,
      osFilter: row.osFilter,
      matchingDevices,
      features: [...features.get(row.policyId)!].sort(),
    }];
  });
  rows.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]
    || a.policy.name.localeCompare(b.policy.name)
    || (a.group?.name ?? '').localeCompare(b.group?.name ?? '')
    || a.assignmentId.localeCompare(b.assignmentId));

  return { siteId: site.id, deviceCount: siteDevices.reduce((sum, row) => sum + row.count, 0), rows };
}
