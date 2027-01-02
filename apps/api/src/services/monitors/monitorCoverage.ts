/**
 * Is a monitor in force on the devices that the caller sees, one answer for
 * each organization? The Alerts page and the dashboard ask before they call an
 * empty list "all clear", and the recommended monitors ask which organizations
 * have none of them.
 *
 * Two steps. One statement finds the devices that an active policy with an
 * enabled monitor could reach: a superset, so an organization without one has
 * no monitor. Then `resolveMonitorsForDevices`, the authority that the alert
 * sweep follows, decides for a bounded number of them, because a closer policy
 * may switch a monitor off. An organization where none of those is watched and
 * more remain is 'unknown', never a guess.
 *
 * Runs in the caller's context (RLS applies). The site axis is narrowed here,
 * because RLS does not defend it.
 */
import { and, eq, inArray, isNotNull, isNull, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import {
  alertRules,
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyMonitors,
  configurationPolicies,
  deviceGroupMemberships,
  devices,
  monitorDefinitions,
  organizations,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { alertRuleOwnedBy, liveAlertRuleConditions } from '../alertSweepScope';
import { admittedGroupIdsAggregate } from '../executionGroupMembers';
import { notHiddenOrgType } from '../unassignedPool/visibility';
import { BACKUP_CONTINUITY_BUILTIN_KEYS } from './builtInBackupMonitorAttach';
import { resolveMonitorsForDevices } from './monitorBatchResolver';
import { notAutomationAlertRule, notSystemManagedRule } from './systemManagedRules';

export type MonitorCoverage = { orgId: string; watched: 'yes' | 'no' | 'unknown' };

export interface MonitorCoverageQuery {
  /** The caller's access to it is checked by the route. */
  orgId?: string;
  siteId?: string;
  /** Only the built-in monitors that somebody has to attach; those for backup attach themselves. */
  recommendedOnly?: boolean;
}

/** How many devices of one organization the resolver is asked about. */
export const MONITOR_COVERAGE_CANDIDATES = 50;

type ReachingAssignment = {
  monitorId: string;
  level: string;
  targetId: string;
  roleFilter: string[] | null;
  osFilter: string[] | null;
};

/** The devices that the caller sees and that can be watched at all. */
function devicesInView(auth: AuthContext, { orgId, siteId }: MonitorCoverageQuery): SQL {
  return and(
    auth.orgCondition(devices.orgId),
    orgId ? eq(devices.orgId, orgId) : undefined,
    auth.allowedSiteIds ? inArray(devices.siteId, auth.allowedSiteIds) : undefined,
    siteId ? eq(devices.siteId, siteId) : undefined,
    ne(devices.status, 'decommissioned'),
    // A support session and a device that waits for its organization take no policy of the partner.
    notHiddenOrgType(),
  )!;
}

const inGroup = (groupIds: SQL) => sql`EXISTS (SELECT 1 FROM ${deviceGroupMemberships} WHERE ${deviceGroupMemberships.deviceId} = ${devices.id} AND ${deviceGroupMemberships.groupId} IN (${groupIds}))`;

/**
 * The organizations in which an alert rule outside the monitors reaches a
 * device, as the evaluator would return it. The rules are read once: those for
 * all devices or for an organization settle it without a look at the devices.
 */
async function organizationsWithRule(inView: SQL, orgs: ReadonlyArray<{ orgId: string; partnerId: string }>): Promise<Set<string>> {
  const rules = await db
    .selectDistinct({
      orgId: alertRules.orgId, partnerId: alertRules.partnerId, targetType: alertRules.targetType, targetId: alertRules.targetId,
    })
    .from(alertRules)
    .where(and(
      or(
        inArray(alertRules.orgId, orgs.map(({ orgId }) => orgId)),
        and(isNull(alertRules.orgId), inArray(alertRules.partnerId, [...new Set(orgs.map(({ partnerId }) => partnerId))])),
      ),
      ...liveAlertRuleConditions(),
      notSystemManagedRule(),
      notAutomationAlertRule(),
      inArray(alertRules.targetType, ['all', 'org', 'site', 'group', 'device']),
    ));
  const owns = (rule: (typeof rules)[number], org: { orgId: string; partnerId: string }) =>
    rule.orgId === null ? rule.partnerId === org.partnerId : rule.orgId === org.orgId;
  const reached = new Set(orgs.filter((org) => rules.some((rule) => owns(rule, org)
    && (rule.targetType === 'all' || (rule.targetType === 'org' && rule.targetId === org.orgId)))).map(({ orgId }) => orgId));
  const left = orgs.filter((org) => !reached.has(org.orgId)
    && rules.some((rule) => owns(rule, org) && ['site', 'group', 'device'].includes(rule.targetType)));
  if (left.length === 0) return reached;
  const rows = await db
    .selectDistinct({ orgId: devices.orgId })
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .innerJoin(alertRules, and(
      alertRuleOwnedBy(devices.orgId, organizations.partnerId),
      ...liveAlertRuleConditions(),
      notSystemManagedRule(),
      notAutomationAlertRule(),
      or(
        and(eq(alertRules.targetType, 'site'), eq(alertRules.targetId, devices.siteId)),
        and(eq(alertRules.targetType, 'device'), eq(alertRules.targetId, devices.id)),
        and(eq(alertRules.targetType, 'group'), inGroup(sql`${alertRules.targetId}`)),
      ),
    ))
    .where(and(inView, inArray(devices.orgId, left.map(({ orgId }) => orgId))));
  for (const { orgId } of rows) reached.add(orgId);
  return reached;
}

/** Every assignment of an active policy that carries an enabled monitor, its own or its parent's. */
async function reachingAssignments(recommendedOnly: boolean): Promise<ReachingAssignment[]> {
  return db
    .selectDistinct({
      monitorId: configPolicyMonitors.monitorId,
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, and(
      eq(configurationPolicies.id, configPolicyAssignments.configPolicyId),
      eq(configurationPolicies.status, 'active'),
    ))
    .innerJoin(configPolicyFeatureLinks, and(
      or(
        eq(configPolicyFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyFeatureLinks.configPolicyId, configurationPolicies.parentPolicyId),
      ),
      eq(configPolicyFeatureLinks.featureType, 'monitors'),
    ))
    .innerJoin(configPolicyMonitors, and(
      eq(configPolicyMonitors.featureLinkId, configPolicyFeatureLinks.id),
      eq(configPolicyMonitors.enabled, true),
    ))
    .innerJoin(monitorDefinitions, and(
      eq(monitorDefinitions.id, configPolicyMonitors.monitorId),
      eq(monitorDefinitions.enabled, true),
      ...(recommendedOnly ? [
        isNull(monitorDefinitions.orgId),
        isNotNull(monitorDefinitions.builtinKey),
        notInArray(monitorDefinitions.builtinKey, [...BACKUP_CONTINUITY_BUILTIN_KEYS]),
      ] : []),
    ));
}

/** The devices that one of the assignments names, by its target and its filters. */
function reachedBy(assignments: readonly ReachingAssignment[]): SQL | undefined {
  const alike = new Map<string, ReachingAssignment & { targets: Set<string> }>();
  for (const row of assignments) {
    const key = JSON.stringify([row.level, row.roleFilter, row.osFilter]);
    const entry = alike.get(key) ?? { ...row, targets: new Set<string>() };
    entry.targets.add(row.targetId);
    alike.set(key, entry);
  }
  return or(...[...alike.values()].map(({ level, targets, roleFilter, osFilter }) => {
    const ids = [...targets];
    const list = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
    const target = level === 'partner' ? inArray(organizations.partnerId, ids)
      : level === 'organization' ? inArray(devices.orgId, ids)
      : level === 'site' ? inArray(devices.siteId, ids)
      : level === 'device' ? inArray(devices.id, ids)
      // A device that a person admitted to a reviewed group may have no membership row.
      : sql`(${inGroup(list)} OR ${admittedGroupIdsAggregate()} ?| ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[])`;
    return and(
      target,
      roleFilter ? sql`${devices.deviceRole}::text = ANY(ARRAY[${sql.join(roleFilter.map((role) => sql`${role}`), sql`, `)}]::text[])` : undefined,
      osFilter ? sql`${devices.osType}::text = ANY(ARRAY[${sql.join(osFilter.map((os) => sql`${os}`), sql`, `)}]::text[])` : undefined,
    );
  }));
}

/** One more than the limit for each organization, which tells that there are more. */
async function candidateDevices(inView: SQL, reached: SQL): Promise<Map<string, string[]>> {
  const ranked = db
    .select({
      id: devices.id,
      orgId: devices.orgId,
      place: sql<number>`row_number() over (partition by ${devices.orgId} order by ${devices.id})`.as('place'),
    })
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(and(inView, reached))
    .as('ranked');
  const rows = await db
    .select({ id: ranked.id, orgId: ranked.orgId })
    .from(ranked)
    .where(sql`${ranked.place} <= ${MONITOR_COVERAGE_CANDIDATES + 1}`)
    .orderBy(ranked.orgId, ranked.place);
  const byOrg = new Map<string, string[]>();
  for (const { id, orgId } of rows) byOrg.set(orgId, [...(byOrg.get(orgId) ?? []), id]);
  return byOrg;
}

/** One answer for each organization in which the caller sees a device; none for the others. */
export async function readMonitorCoverage(auth: AuthContext, query: MonitorCoverageQuery = {}): Promise<MonitorCoverage[]> {
  if (auth.allowedSiteIds?.length === 0) return [];
  const recommendedOnly = query.recommendedOnly ?? false;
  const inView = devicesInView(auth, query);
  const orgs = await db
    .selectDistinct({ orgId: devices.orgId, partnerId: organizations.partnerId })
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(inView);
  if (orgs.length === 0) return [];
  const watched = recommendedOnly ? new Set<string>() : await organizationsWithRule(inView, orgs);
  if (watched.size === orgs.length) return orgs.map(({ orgId }) => ({ orgId, watched: 'yes' }));

  const assignments = await reachingAssignments(recommendedOnly);
  const reached = reachedBy(assignments);
  const candidates = reached ? await candidateDevices(inView, reached) : new Map<string, string[]>();
  const counted = new Set(assignments.map(({ monitorId }) => monitorId));
  // The first device of each organization settles nearly all of them; the rest is read only where it did not.
  for (const [from, to] of [[0, 1], [1, MONITOR_COVERAGE_CANDIDATES]] as const) {
    const asked = [...candidates].filter(([orgId]) => !watched.has(orgId))
      .flatMap(([orgId, ids]) => ids.slice(from, to).map((id) => ({ orgId, id })));
    if (asked.length === 0) continue;
    const resolutions = await resolveMonitorsForDevices(asked.map(({ id }) => id));
    for (const { orgId, id } of asked) {
      const resolution = resolutions.get(id);
      if (resolution?.kind === 'resolved' && resolution.monitors.some((m) => m.enabled && counted.has(m.monitorId))) watched.add(orgId);
    }
  }
  return orgs.map(({ orgId }) => ({
    orgId,
    watched: watched.has(orgId) ? 'yes'
      : (candidates.get(orgId)?.length ?? 0) > MONITOR_COVERAGE_CANDIDATES ? 'unknown' : 'no',
  }));
}
