import { createHash } from 'node:crypto';
import { db } from '../db';
import { hierarchyFor, type DeviceHierarchy as PassedDeviceHierarchy, type DeviceHierarchyOpts } from './deviceHierarchy';
import { readWithPartnerAxisVisibility } from '../db/partnerAxisRead';
import { policyOwnershipCondition } from './configPolicyOwnership';
import { reportInvalidStoredSettings } from './invalidStoredSettingsReport';
import { captureException } from './sentry';
import {
  candidatesWithLink,
  policySetFor,
  type DevicePolicySetOpts,
  type ApplicabilityRule,
  type DevicePolicySet,
  type PolicyCandidate,
} from './devicePolicySet';
import { loadDevicePolicySets, POLICY_SET_BATCH_SIZE } from './devicePolicySetBatch';
import {
  configurationPolicies,
  configPolicyEffectiveFeatureLinks,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyAutomationTriggers,
  configPolicyComplianceRules,
  configPolicyPatchSettings,
  configPolicyMaintenanceSettings,
  configPolicyBackupSettings,
  backupProfiles,
  backupConfigs,
  devices,
  organizations,
  partners,
  sites,
  softwarePolicies,
} from '../db/schema';
import { and, eq, ne, sql, inArray, asc, SQL, or, isNull, isNotNull } from 'drizzle-orm';
import {
  resolveEffectiveTimezone,
  canonicalizeTimezone,
  parseSecurityScanSettings,
  type SecurityScanSettings,
  systemProtectionInlineSettingsSchema,
  SYSTEM_PROTECTION_DEFAULTS,
  containmentInlineSettingsSchema,
  CONTAINMENT_POLICY_DEFAULTS,
  type ContainmentInlineSettings,
  type SystemProtectionInlineSettings,
  type ConfigFeatureType,
  hypervStagingDirSchema,
  skipsAppCaches,
} from '@breeze/shared';
import {
  MAINTENANCE_DATETIME_TIME_PATTERN,
  MAINTENANCE_DAY_OF_MONTH_MAX,
  MAINTENANCE_DAYS_OF_WEEK,
  MAINTENANCE_EXPLICIT_UTC_OFFSET_PATTERN,
  MAINTENANCE_TIME_OF_DAY_PATTERN,
  securityAgentsInlineSettingsSchema,
  type SecurityAgentsInlineSettings,
  wakeOnLanInlineSettingsSchema,
  type WakeOnLanInlineSettings,
} from '@breeze/shared/validators';
import { DEFAULT_RING_FEATURE_UPDATES, ringFeatureUpdatesSchema, type RingFeatureUpdates } from '@breeze/shared/validators';
import type { AuthContext } from '../middleware/auth';
import type { TokenPayload } from './jwt';
import type { DbExecutor } from './monitors/monitorCompiler';
import type { AutomationAssignmentLevel } from '../jobs/queueSchemas';
import { isUnassignedPoolOrgType } from './unassignedPool/orgType';
import { auditRefusedExecutionGroups, createExecutionTargetScan, type ExecutionTargetScan, type RefusedExecutionGroup } from './executionTargetGating';
import {
  admittedGroupIdsForDevice,
  admittedGroupIdsForDevices,
  executionGroupsForDevice,
  executionGroupsForDevices,
  readExecutionGroupMembers,
  type DeviceGroupJudgeScope,
  storedDeviceIdsForGroups,
  storedGroupIdsForDevice,
  storedGroupIdsForDevices,
} from './executionGroupMembers';
import { executionCandidatesWithLink, withAdmittedGroups } from './executionGatedAssignments';
import { applyContainmentRestriction } from './containmentRestriction';
import { notHoldingOrgCondition, notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { hypervMethodFromTargets } from './hypervBackupMethod';
import { automationLinkIsCandidate, automationRowInEffect } from './configPolicyAutomationRows';
import { loadItemTriggers } from './configPolicyAutomationTriggerReads';

// ============================================
// Types
// ============================================

type ConfigAssignmentLevel = 'partner' | 'organization' | 'site' | 'device_group' | 'device';

const LEVEL_PRIORITY: Record<ConfigAssignmentLevel, number> = {
  device: 5,
  device_group: 4,
  site: 3,
  organization: 2,
  partner: 1,
};

// ============================================
// System Auth Context (for workers / background jobs)
// ============================================

/**
 * Creates a synthetic AuthContext for system-level operations
 * that run outside HTTP request context (e.g. BullMQ workers, cron jobs).
 * This context passes all org checks (system scope, no org filter).
 */
export function createSystemAuthContext(): AuthContext {
  const token: TokenPayload = {
    sub: '00000000-0000-0000-0000-000000000000',
    email: 'system@breeze.internal',
    roleId: null,
    orgId: null,
    partnerId: null,
    scope: 'system',
    type: 'access',
    mfa: false,
  };

  return {
    principal: { kind: 'system', reason: 'feature-config-resolution' },
    user: {
      id: '00000000-0000-0000-0000-000000000000',
      email: 'system@breeze.internal',
      name: 'System',
      isPlatformAdmin: false,
    },
    token,
    partnerId: null,
    orgId: null,
    scope: 'system',
    accessibleOrgIds: null, // null = all orgs accessible
    orgCondition: () => undefined, // no filter for system scope
    canAccessOrg: () => true, // system can access any org
  };
}

// ============================================
// Internal: Build hierarchy target conditions
// ============================================

export interface DeviceHierarchy {
  deviceId: string;
  orgId: string;
  siteId: string;
  partnerId: string | null;
  groupIds: string[];
  deviceRole: string;
  osType: string;
}

export async function loadDeviceHierarchy(deviceId: string, executor: DbExecutor = db): Promise<DeviceHierarchy | null> {
  // 1. Load device
  const [device] = await executor
    .select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId, deviceRole: devices.deviceRole, osType: devices.osType })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);

  if (!device) return null;

  // 2. Load org for partnerId
  const [org] = await executor
    .select({ partnerId: organizations.partnerId, type: organizations.type })
    .from(organizations)
    .where(eq(organizations.id, device.orgId))
    .limit(1);

  // 3. The device's stored groups (memberships), unjudged: a capability-granting
  // caller asks the shared member reader which of them, and of its admitted
  // groups, may grant it something.
  const groupIds = await storedGroupIdsForDevice(deviceId, executor);

  return {
    deviceId: device.id,
    orgId: device.orgId,
    siteId: device.siteId,
    // A device parked in its partner's holding org gets no partner-level
    // assignment: nothing partner-wide applies to it until it is assigned.
    partnerId: isUnassignedPoolOrgType(org?.type) ? null : org?.partnerId ?? null,
    groupIds,
    deviceRole: device.deviceRole,
    osType: device.osType,
  };
}

/**
 * The same value loadDeviceHierarchy above builds, from a hierarchy the caller
 * already loaded (#8053 W1a-1). Same parked-device rule: an `unassigned_pool`
 * org gets no partner-level assignment.
 */
function fromPassedHierarchy(h: PassedDeviceHierarchy): DeviceHierarchy {
  return {
    deviceId: h.deviceId,
    orgId: h.orgId,
    siteId: h.siteId,
    partnerId: isUnassignedPoolOrgType(h.org?.type) ? null : h.org?.partnerId ?? null,
    groupIds: [...h.groupIds],
    deviceRole: h.deviceRole,
    osType: h.osType,
  };
}

export type RoleOsFilterable = {
  roleFilter?: readonly string[] | null;
  osFilter?: readonly string[] | null;
};

export type DeviceRoleOs = {
  deviceRole?: string | null;
  osType?: string | null;
};

/**
 * Pure predicate matching the SQL semantics of buildRoleOsFilterConditions:
 * - NULL or undefined filter matches all (backward compatible).
 * - Non-empty filter matches if device's role/os is contained in the array.
 * - Empty array filter matches none (matches Postgres `x = ANY('{}')` which is false).
 */
export function matchesRoleOsFilter(
  assignment: RoleOsFilterable,
  device: DeviceRoleOs
): boolean {
  if (assignment.roleFilter != null) {
    if (!device.deviceRole || !assignment.roleFilter.includes(device.deviceRole)) {
      return false;
    }
  }
  if (assignment.osFilter != null) {
    if (!device.osType || !assignment.osFilter.includes(device.osType)) {
      return false;
    }
  }
  return true;
}

/**
 * Build SQL conditions that enforce roleFilter and osFilter on assignments.
 * NULL filter = match all (backward compatible).
 */
export function buildRoleOsFilterConditions(device: DeviceRoleOs): SQL[] {
  return [
    sql`(${configPolicyAssignments.roleFilter} IS NULL OR ${sql.param(device.deviceRole)} = ANY(${configPolicyAssignments.roleFilter}))`,
    sql`(${configPolicyAssignments.osFilter} IS NULL OR ${sql.param(device.osType)} = ANY(${configPolicyAssignments.osFilter}))`,
  ];
}

export function buildTargetConditions(hierarchy: DeviceHierarchy): SQL[] {
  const conditions: SQL[] = [];

  // Device level
  conditions.push(
    and(
      eq(configPolicyAssignments.level, 'device'),
      eq(configPolicyAssignments.targetId, hierarchy.deviceId)
    )!
  );

  // Device group level
  if (hierarchy.groupIds.length > 0) {
    conditions.push(
      and(
        eq(configPolicyAssignments.level, 'device_group'),
        inArray(configPolicyAssignments.targetId, hierarchy.groupIds)
      )!
    );
  }

  // Site level
  conditions.push(
    and(
      eq(configPolicyAssignments.level, 'site'),
      eq(configPolicyAssignments.targetId, hierarchy.siteId)
    )!
  );

  // Organization level
  conditions.push(
    and(
      eq(configPolicyAssignments.level, 'organization'),
      eq(configPolicyAssignments.targetId, hierarchy.orgId)
    )!
  );

  // Partner level
  if (hierarchy.partnerId) {
    conditions.push(
      and(
        eq(configPolicyAssignments.level, 'partner'),
        eq(configPolicyAssignments.targetId, hierarchy.partnerId)
      )!
    );
  }

  return conditions;
}

/**
 * Sort rows by hierarchy level (device=5 wins first), then assignment priority ASC,
 * then createdAt ASC (earliest first as tiebreaker).
 */
export type HierarchyRanked = { assignmentLevel: string; assignmentPriority: number; assignmentCreatedAt: Date };

/**
 * The comparator {@link sortByHierarchy} sorts with: negative when `a` wins
 * over `b`. Exported so a caller can ask whether an assignment that does not
 * exist yet would outrank a device's current winner (#9635).
 */
export function compareByHierarchy(a: HierarchyRanked, b: HierarchyRanked): number {
  const levelDiff =
    (LEVEL_PRIORITY[b.assignmentLevel as ConfigAssignmentLevel] ?? 0) -
    (LEVEL_PRIORITY[a.assignmentLevel as ConfigAssignmentLevel] ?? 0);
  if (levelDiff !== 0) return levelDiff;
  const priDiff = a.assignmentPriority - b.assignmentPriority;
  if (priDiff !== 0) return priDiff;
  return a.assignmentCreatedAt.getTime() - b.assignmentCreatedAt.getTime();
}

export function sortByHierarchy<T extends HierarchyRanked>(rows: T[]): T[] {
  return rows.sort(compareByHierarchy);
}

// ============================================
// Feature-Specific Resolvers
// ============================================

export interface ResolvedDeviceAutomations {
  /**
   * The ASSIGNED policy whose assignment won the `automation` feature type for
   * this device. Through the effective view one automation (and one feature
   * link id) can belong to a parent AND every child of it, so a link id alone
   * no longer identifies a policy — schedulers must clamp on this id. See the
   * spec's execution-identity rule (#5080).
   */
  configPolicyId: string;
  /** The organization the device was in when this was resolved, from the device row itself. */
  deviceOrgId: string;
  automations: (typeof configPolicyAutomations.$inferSelect)[];
}

/**
 * The assignment that wins `featureType` for a device: the closest assignment
 * whose active policy carries the feature link (own or inherited through the
 * effective view). Deliberately joins NO child table — a link with an empty
 * list is a candidate like any other, so an empty closer list overrides a
 * broader one (#12488). `candidacy`, when given, is an extra per-link WHERE
 * condition (a correlated subquery on the effective link) that a link must
 * pass to be a candidate at all. `null` when no assigned policy carries the
 * feature.
 */
async function resolveListFeatureWinner(
  hierarchy: DeviceHierarchy,
  featureType: 'automation' | 'compliance',
  executor: DbExecutor,
  candidacy?: SQL,
): Promise<{ featureLinkId: string; policyId: string; policyName: string } | null> {
  const winner = (await listFeatureCandidates(hierarchy, featureType, executor, candidacy))[0];
  return winner ? { featureLinkId: winner.featureLinkId, policyId: winner.policyId, policyName: winner.policyName } : null;
}

/** Every candidate assignment {@link resolveListFeatureWinner} ranks, winner first. */
async function listFeatureCandidates(
  hierarchy: DeviceHierarchy,
  featureType: 'automation' | 'compliance',
  executor: DbExecutor,
  candidacy?: SQL,
) {
  const targetConditions = buildTargetConditions(hierarchy);
  const roleOsConditions = buildRoleOsFilterConditions(hierarchy);

  // #2930 — the ownership predicate below admits partner-owned rows; #4673 W01
  // makes RLS agree, via the SELECT-only `*_partner_wide_select` branch keyed on
  // breeze_current_partner_id(). So this runs in the CALLER'S OWN context (W03
  // deleted the system-context escape). Self-tenanted by this device's own
  // hierarchy on top of RLS.
  const rows = await executor
    .select({
      featureLinkId: configPolicyEffectiveFeatureLinks.id,
      assignmentLevel: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
      assignmentId: configPolicyAssignments.id,
      assignmentTargetId: configPolicyAssignments.targetId,
      policyId: configurationPolicies.id,
      policyName: configurationPolicies.name,
      policyOrgId: configurationPolicies.orgId,
      policyPartnerId: configurationPolicies.partnerId,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy)
      )
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, featureType)
      )
    )
    .where(and(
      sql`(${sql.join(targetConditions, sql` OR `)})`,
      ...roleOsConditions,
      ...(candidacy ? [candidacy] : []),
    ))
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt,
      // A full tie goes to the lowest id, as in the batch resolver.
      ...(featureType === 'automation' ? [configPolicyAssignments.id] : []),
    );

  return sortByHierarchy(rows);
}

/**
 * The audit action a config-policy automation's refused device group is
 * recorded under, on every path that runs one: the scheduled run of a group
 * assignment (`resolveDeviceIdsForAssignment` in jobs/automationWorker.ts) and
 * the per-device winner below. Both go through `auditRefusedExecutionGroups`
 * with the same owner, so one refusal is recorded once per window in each
 * process, whichever path meets it first. The schedule path writes this
 * string inline; keep the two equal.
 */
const AUTOMATION_TARGET_REFUSED_ACTION = 'automation_schedule.execution_target_refused_agent_reported_fields';

/**
 * Audit the refused groups that held a candidate automation assignment for
 * this device, as the scheduled run of that assignment records them: against
 * the assigned policy's organization, or its partner for a partner-wide policy.
 */
function auditRefusedAutomationGroups(
  heldBack: Array<{ assignmentTargetId: string; policyOrgId: string | null; policyPartnerId: string | null }>,
  refusedGroups: RefusedExecutionGroup[],
): void {
  const refusedById = new Map(refusedGroups.map((group) => [group.id.toLowerCase(), group]));
  const byOwner = new Map<string, { orgId: string | null; partnerId: string | null; groups: Map<string, RefusedExecutionGroup> }>();
  for (const row of heldBack) {
    const group = refusedById.get(row.assignmentTargetId.toLowerCase());
    if (!group) continue;
    const key = `${row.policyOrgId ?? ''}:${row.policyPartnerId ?? ''}`;
    const owner = byOwner.get(key) ?? { orgId: row.policyOrgId, partnerId: row.policyPartnerId, groups: new Map() };
    owner.groups.set(group.id.toLowerCase(), group);
    byOwner.set(key, owner);
  }
  for (const owner of byOwner.values()) {
    auditRefusedExecutionGroups(owner.orgId, AUTOMATION_TARGET_REFUSED_ACTION, [...owner.groups.values()], { partnerId: owner.partnerId });
  }
}

/**
 * Resolves automations for a device via the hierarchy, naming the policy whose
 * assignment won. `null` when the device is unknown or no assigned policy
 * carries the Automations feature — callers treat that as "skip this device",
 * never as "no constraint applies".
 *
 * A link with NO automation rows (saved with an explicitly empty list) is a
 * candidate: when it is closest it wins with `automations: []` (#12488). A
 * link whose rows are ALL retired with no live conversion is NOT a candidate
 * and the next policy up wins, as before #12488: retiring a row needs only
 * `alerts.write` (monitor conversion routes), while emptying a policy's list
 * needs `devices.write`, so retirement must not suppress broader automations.
 *
 * `automation` is execution_gated: a device group assignment is a candidate
 * only when the group is one of the device's execution groups, judged whole
 * (`scope: 'group'`) by the shared member reader (`executionGroupMembers.ts`),
 * exactly as a scheduled run of that group assignment judges it
 * (`resolveDeviceIdsForAssignment`). A refused group's assignment is not a
 * candidate, so the next-ranked candidate wins; each refused group that held a
 * candidate is audited. The event fan-out, the schedule path's per-device
 * winner check and policy workflows all choose through here, so they agree on
 * the winner. `options.scan` shares the whole-group reads across the devices
 * of one pass.
 */
export async function resolveAutomationAssignmentForDevice(
  deviceId: string, executor: DbExecutor = db, options: { scan?: ExecutionTargetScan } = {},
): Promise<ResolvedDeviceAutomations | null> {
  const loaded = await loadDeviceHierarchy(deviceId, executor);
  if (!loaded) return null;
  // Automations grant a capability: a group a person admitted the device to
  // is a candidate even when the rule no longer matches it (no stored row).
  // None while reviewed groups do not run.
  const admitted = await admittedGroupIdsForDevice(deviceId, executor);
  const hierarchy = admitted.length > 0
    ? { ...loaded, groupIds: [...new Set([...loaded.groupIds, ...admitted])] }
    : loaded;

  // A row survives while it is live, or retired with a live monitor
  // conversion that carries its workflow (policyWorkflowApplies keys on them);
  // the run paths drop every retired row (resolveAutomationsForDeviceWithPolicy).
  // One predicate for candidacy and for the row load, so a winner can never
  // come back with its surviving rows filtered to [].
  const survives = automationRowInEffect();
  const candidacy = automationLinkIsCandidate(configPolicyEffectiveFeatureLinks.id);

  // Candidates are read for every group of the device; the groups that carry
  // one are judged, and a candidate whose group is not an execution group is
  // set aside, its refusal audited.
  const candidates = await listFeatureCandidates(hierarchy, 'automation', executor, candidacy);
  const groupTargets = [...new Set(candidates
    .filter((row) => row.assignmentLevel === 'device_group')
    .map((row) => row.assignmentTargetId.toLowerCase()))];
  const { scan } = options;
  const { executionGroupIds, refusedGroups } = groupTargets.length > 0
    ? await executionGroupsForDevice(deviceId, { scope: 'group', candidateGroupIds: groupTargets, executor, ...(scan ? { scan } : {}) })
    : { executionGroupIds: [] as string[], refusedGroups: [] as RefusedExecutionGroup[] };
  const runs = new Set(executionGroupIds.map((id) => id.toLowerCase()));
  const fromRefusedGroup = (row: (typeof candidates)[number]) =>
    row.assignmentLevel === 'device_group' && !runs.has(row.assignmentTargetId.toLowerCase());
  if (refusedGroups.length > 0) auditRefusedAutomationGroups(candidates.filter(fromRefusedGroup), refusedGroups);
  const winner = candidates.find((row) => !fromRefusedGroup(row));
  if (!winner) return null;

  // Same caller context.
  const automations = await executor
    .select()
    .from(configPolicyAutomations)
    .where(and(eq(configPolicyAutomations.featureLinkId, winner.featureLinkId), survives))
    .orderBy(asc(configPolicyAutomations.sortOrder));

  return { configPolicyId: winner.policyId, deviceOrgId: hierarchy.orgId, automations };
}

export async function resolveAutomationsForDeviceWithPolicy(
  deviceId: string, executor: DbExecutor = db, options: { scan?: ExecutionTargetScan } = {},
): Promise<ResolvedDeviceAutomations | null> {
  const winner = await resolveAutomationAssignmentForDevice(deviceId, executor, options);
  return winner ? { ...winner, automations: winner.automations.filter((automation) => !automation.retiredAt) } : null;
}

/** `automation` reaches a device from its organization's policies and its partner's, except in an unassigned pool. */
const AUTOMATION_RULE: ApplicabilityRule = {
  ownership: 'orgOrPartnerUnlessUnassignedPool', partnerTarget: 'partnerUnlessUnassignedPool', roleOs: 'sql',
};

/**
 * {@link resolveAutomationsForDeviceWithPolicy} for many devices, with a fixed
 * number of statements per chunk instead of several per device. `scan` is
 * shared across chunks. Every requested id has an entry: null for a device
 * that does not exist or that no automation link reaches, which callers treat
 * as "skip this device". automationWinnersBatch.integration.test.ts pins it
 * against the per-device resolver on real Postgres.
 */
export async function resolveAutomationsForDevicesWithPolicy(
  deviceIds: readonly string[], options: { scan?: ExecutionTargetScan } = {},
): Promise<Map<string, ResolvedDeviceAutomations | null>> {
  const resolved = new Map<string, ResolvedDeviceAutomations | null>();
  const unique = [...new Set(deviceIds)];
  const scan = options.scan ?? createExecutionTargetScan();
  for (let i = 0; i < unique.length; i += POLICY_SET_BATCH_SIZE) {
    const chunk = unique.slice(i, i + POLICY_SET_BATCH_SIZE);
    const winners = await resolveAutomationWinnerChunk(chunk, scan);
    // Sets are keyed by the id as the database spells it.
    for (const id of chunk) resolved.set(id, winners.get(id.toLowerCase()) ?? null);
  }
  return resolved;
}

async function resolveAutomationWinnerChunk(
  deviceIds: readonly string[], scan: ExecutionTargetScan,
): Promise<Map<string, ResolvedDeviceAutomations>> {
  const reaching = [...(await loadDevicePolicySets(deviceIds, ['automation'])).values()].map((set) => ({
    set, candidates: candidatesWithLink(withAdmittedGroups(set), 'automation', AUTOMATION_RULE),
  }));
  const linkIds = [...new Set(reaching.flatMap(({ candidates }) => candidates.map(({ link }) => link.id)))];
  if (linkIds.length === 0) return new Map();
  const candidateLinkIds = new Set((await db
    .selectDistinct({ id: configPolicyEffectiveFeatureLinks.id })
    .from(configPolicyEffectiveFeatureLinks)
    .where(and(
      inArray(configPolicyEffectiveFeatureLinks.id, linkIds),
      automationLinkIsCandidate(configPolicyEffectiveFeatureLinks.id),
    ))).map(({ id }) => id));

  const ranked = reaching.map(({ set, candidates }) => ({
    set,
    rows: sortByHierarchy(candidates.filter(({ link }) => candidateLinkIds.has(link.id)).map(({ candidate, link }) => ({
      featureLinkId: link.id,
      assignmentLevel: candidate.level,
      assignmentPriority: candidate.priority,
      assignmentCreatedAt: candidate.assignmentCreatedAt,
      assignmentTargetId: candidate.targetId,
      policyId: candidate.policyId,
      policyOrgId: candidate.policyOrgId,
      policyPartnerId: candidate.policyPartnerId,
    }))),
  }));
  const grouped = ranked.filter(({ rows }) => rows.some((row) => row.assignmentLevel === 'device_group'));
  const groupsByDevice = await executionGroupsForDevices(grouped.map(({ set }) => set.deviceId), {
    scope: 'group',
    scan,
    candidateGroupIds: [...new Set(grouped.flatMap(({ rows }) => rows
      .filter((row) => row.assignmentLevel === 'device_group')
      .map((row) => row.assignmentTargetId.toLowerCase())))],
  });

  const winners = ranked.flatMap(({ set, rows }) => {
    const groups = groupsByDevice.get(set.deviceId);
    const runs = new Set(groups?.executionGroupIds.map((id) => id.toLowerCase()));
    const fromRefusedGroup = (row: (typeof rows)[number]) =>
      row.assignmentLevel === 'device_group' && !runs.has(row.assignmentTargetId.toLowerCase());
    if (groups && groups.refusedGroups.length > 0) auditRefusedAutomationGroups(rows.filter(fromRefusedGroup), groups.refusedGroups);
    const winner = rows.find((row) => !fromRefusedGroup(row));
    return winner ? [{ set, winner }] : [];
  });
  if (winners.length === 0) return new Map();

  const byLink = new Map<string, ResolvedDeviceAutomations['automations']>();
  for (const automation of await db
    .select()
    .from(configPolicyAutomations)
    .where(and(
      inArray(configPolicyAutomations.featureLinkId, [...new Set(winners.map(({ winner }) => winner.featureLinkId))]),
      isNull(configPolicyAutomations.retiredAt),
    ))
    .orderBy(asc(configPolicyAutomations.sortOrder))) {
    byLink.set(automation.featureLinkId, [...(byLink.get(automation.featureLinkId) ?? []), automation]);
  }
  return new Map(winners.map(({ set, winner }) => [set.deviceId, {
    configPolicyId: winner.policyId,
    deviceOrgId: set.hierarchy.orgId,
    automations: byLink.get(winner.featureLinkId) ?? [],
  }]));
}

/**
 * Resolves automations for a device via the hierarchy.
 * Returns the runnable (non-retired) automation rows of the WINNING
 * assignment's policy. `[]` covers both "nothing assigned" and "the winning
 * policy's Automations list is empty"; use
 * `resolveAutomationsForDeviceWithPolicy` to tell them apart.
 */
export async function resolveAutomationsForDevice(
  deviceId: string
): Promise<(typeof configPolicyAutomations.$inferSelect)[]> {
  return (await resolveAutomationsForDeviceWithPolicy(deviceId))?.automations ?? [];
}

/**
 * Resolves patch settings for a device via the hierarchy.
 * Returns the single patch settings row from the WINNING assignment, or null.
 */
export async function resolvePatchConfigForDevice(
  deviceId: string
): Promise<typeof configPolicyPatchSettings.$inferSelect | null> {
  const resolved = await resolvePatchConfigDetailsForDevice(deviceId);
  return resolved?.settings ?? null;
}

export interface ResolvedPatchConfigDetails {
  settings: typeof configPolicyPatchSettings.$inferSelect;
  featureLinkId: string;
  configPolicyId: string;
  configPolicyName: string;
  featurePolicyId: string | null;
  assignmentLevel: string;
  assignmentTargetId: string;
  assignmentPriority: number;
  resolvedTimezone: string;
}

// Reads the partner timezone with the column as the source of truth and the
// legacy `settings.timezone` JSONB key as a non-destructive fallback (the column
// is backfilled from that key but the UI still writes the key today — see
// issue #1318 / migration 2026-06-13-c).
export function partnerTimezoneFrom(
  column: string | null | undefined,
  settings: unknown,
): string | null {
  // Canonicalize the column so a non-canonical stored 'utc' (e.g. a row that
  // predates the canonicalize-on-write fix) folds to the 'UTC' sentinel and is
  // correctly treated as "still at the default" rather than an explicit choice.
  const canonicalColumn = canonicalizeTimezone(column);
  if (canonicalColumn !== null && canonicalColumn !== 'UTC') {
    return canonicalColumn;
  }
  const fromSettings =
    settings && typeof settings === 'object'
      ? (settings as Record<string, unknown>).timezone
      : null;
  if (typeof fromSettings === 'string' && fromSettings.length > 0) {
    return fromSettings;
  }
  // Column defaults to 'UTC'; surface it so the resolver can use it as a
  // genuine (if last-resort) candidate rather than treating it as unset.
  return canonicalColumn;
}

/**
 * The partner timezone for an org, resolved with ONE partner-axis escape.
 *
 * Split out so a batch resolver can pay for the escape once instead of per
 * device — every device in an org shares the same partner, so the per-device
 * read is identical N times over (#2822 review). Pinned to the partnerId of an
 * `organizations` row read under the CALLER'S context, so RLS still decides
 * which org is legible and this cannot be aimed at a foreign partner.
 *
 * Returns `undefined` (not null) when the org has no partner, so a caller can
 * tell "not looked up" from "looked up, no partner tz".
 */
export async function resolvePartnerTimezoneForOrg(orgId: string): Promise<string | null> {
  const [org] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);

  if (!org?.partnerId) return null;
  const orgPartnerId = org.partnerId;

  const [partner] = await readWithPartnerAxisVisibility(() =>
    db
      .select({ timezone: partners.timezone, settings: partners.settings })
      .from(partners)
      .where(eq(partners.id, orgPartnerId))
      .limit(1)
  );

  return partnerTimezoneFrom(partner?.timezone, partner?.settings);
}

export async function resolveDeviceTimezone(
  deviceId: string,
  /**
   * Pre-resolved partner timezone, for batch callers that already paid for the
   * partner read once. When supplied, the per-device partner-axis escape is
   * skipped entirely — that is the whole point.
   */
  opts?: { partnerTz?: string | null },
): Promise<string> {
  // The device/site/org half stays in the CALLER'S context so RLS still decides
  // which device is legible; only the partner row is escaped (#2822).
  //
  // leftJoin (not inner) on sites: a device may have no site. The `partners`
  // join was previously here as a leftJoin so that an RLS-invisible partner
  // could not drop the whole device row (#1318) — but that only prevented a
  // regression, it never made the partner's timezone legible. Under an
  // org-scoped caller `partnerTimezone`/`partnerSettings` simply came back null
  // and the chain silently fell through to site -> org -> 'UTC'. Callers reach
  // this from requireScope('organization','partner','system') routes AND from
  // the system-scoped scheduler, so the SAME device resolved a DIFFERENT
  // maintenance window depending on who triggered the job, with no error
  // anywhere.
  const [row] = await db
    .select({
      siteTimezone: sites.timezone,
      orgSettings: organizations.settings,
      partnerId: organizations.partnerId,
    })
    .from(devices)
    .innerJoin(organizations, eq(devices.orgId, organizations.id))
    .leftJoin(sites, eq(devices.siteId, sites.id))
    .where(eq(devices.id, deviceId))
    .limit(1);

  // Escaped separately, pinned to the partnerId of an `organizations` row the
  // caller could already see. Escaping the whole join instead would make the
  // DEVICE row selectable system-wide, demoting device isolation on this path
  // to app-layer-only — which CLAUDE.md forbids — even though today's callers
  // all resolve the device under the caller's context first.
  //
  // Skipped when a batch caller already resolved it (`opts.partnerTz`).
  const partnerTz = opts?.partnerTz !== undefined
    ? opts.partnerTz
    : await resolvePartnerTimezoneForDeviceRow(row?.partnerId ?? null);

  return deviceTimezoneFrom(row, partnerTz);
}

/**
 * `resolveDeviceTimezone` for many devices of ONE partner: one read, in the
 * CALLER'S context like the single-device read. Every requested id gets an
 * entry; an id the caller cannot see resolves to the partner timezone.
 */
export async function resolveDeviceTimezones(
  deviceIds: string[],
  partnerTz: string | null,
): Promise<Map<string, string>> {
  if (deviceIds.length === 0) return new Map();
  const rows = await db
    .select({
      deviceId: devices.id,
      siteTimezone: sites.timezone,
      orgSettings: organizations.settings,
    })
    .from(devices)
    .innerJoin(organizations, eq(devices.orgId, organizations.id))
    .leftJoin(sites, eq(devices.siteId, sites.id))
    .where(sql`${devices.id} = ANY(${sql.param(deviceIds)}::uuid[])`);
  const rowById = new Map(rows.map((row) => [row.deviceId, row]));
  return new Map(deviceIds.map((id) => [id, deviceTimezoneFrom(rowById.get(id), partnerTz)]));
}

/** The row-to-timezone step, shared so the single and bulk reads cannot drift. */
function deviceTimezoneFrom(
  row: { siteTimezone: string | null; orgSettings: unknown } | undefined,
  partnerTz: string | null,
): string {
  const orgTimezone =
    row?.orgSettings && typeof row.orgSettings === 'object'
      ? (row.orgSettings as Record<string, unknown>).timezone
      : null;

  // explicit (n/a for a device — devices have no own tz) -> site -> org -> partner -> UTC
  //
  // BEHAVIORAL CHANGE (issue #1318, intended): the historical chain stopped at
  // site -> org -> UTC with no partner branch, so any device whose site/org had
  // no tz resolved to UTC. Inserting `partner` between org and the UTC floor
  // means an existing device under a partner that has set a non-UTC
  // `partners.timezone` now resolves patch/backup/maintenance schedules in
  // partner-LOCAL time instead of UTC. Patch/maintenance windows for those
  // devices effectively shift on upgrade — this is the explicit intent of
  // #1318 (default to the partner tz), NOT a regression. Partners left at the
  // 'UTC' default are unaffected (UTC stays the resolved value).
  return resolveEffectiveTimezone({
    siteTz: row?.siteTimezone,
    orgTz: typeof orgTimezone === 'string' ? orgTimezone : null,
    partnerTz,
  });
}

/** The partner-axis half of resolveDeviceTimezone, for the single-device path. */
async function resolvePartnerTimezoneForDeviceRow(partnerId: string | null): Promise<string | null> {
  if (!partnerId) return null;
  const [partner] = await readWithPartnerAxisVisibility(() =>
    db
      .select({ timezone: partners.timezone, settings: partners.settings })
      .from(partners)
      .where(eq(partners.id, partnerId))
      .limit(1)
  );
  return partnerTimezoneFrom(partner?.timezone, partner?.settings);
}

export async function resolvePatchConfigDetailsForDevice(
  deviceId: string
): Promise<ResolvedPatchConfigDetails | null> {
  const resolved = await resolvePatchConfigPolicyForDevice(deviceId);
  if (!resolved) return null;
  return { ...resolved, resolvedTimezone: await resolveDeviceTimezone(deviceId) };
}

/**
 * `resolvePatchConfigDetailsForDevice` without `resolvedTimezone` (#7647).
 * The timezone half reads the partner-axis `partners` row through
 * `readWithPartnerAxisVisibility` — a SECOND pooled connection under any
 * non-system request context. Callers that only need WHICH config policy won
 * (the ring-aware approval evaluator behind the device Patches tab) use this
 * so they stay on the caller's one connection. Runs entirely in the caller's
 * context: every read here has an RLS read branch for the caller's own partner.
 */
export async function resolvePatchConfigPolicyForDevice(
  deviceId: string,
  opts?: DeviceHierarchyOpts,
): Promise<Omit<ResolvedPatchConfigDetails, 'resolvedTimezone'> | null> {
  const passed = hierarchyFor(deviceId, opts);
  const loaded = passed ? fromPassedHierarchy(passed) : await loadDeviceHierarchy(deviceId);
  if (!loaded) return null;
  // The patch scheduler expands a group assignment to every stored member and,
  // while reviewed groups run, to the devices a person admitted to it
  // (readProtectiveGroupMembers). The winner reads the same groups, so the
  // device it schedules is the device whose winner is that policy.
  const admitted = await admittedGroupIdsForDevice(deviceId);
  const hierarchy = admitted.length > 0
    ? { ...loaded, groupIds: [...new Set([...loaded.groupIds, ...admitted])] }
    : loaded;

  const targetConditions = buildTargetConditions(hierarchy);
  const roleOsConditions = buildRoleOsFilterConditions(hierarchy);

  // #2930 — the ownership predicate below already admits partner-owned rows,
  // and #4673 W01 makes RLS agree via the SELECT-only `*_partner_wide_select`
  // branch keyed on breeze_current_partner_id(), which W02 populates on agent
  // contexts. So this runs in the CALLER'S OWN context (the agent heartbeat, an
  // org user token) with no second pooled connection — W03 deleted the escape.
  // Self-tenanted by this device's own hierarchy on top of RLS.
  const rows = await db
    .select({
      patchSettings: configPolicyPatchSettings,
      featureLinkId: configPolicyEffectiveFeatureLinks.id,
      configPolicyId: configurationPolicies.id,
      configPolicyName: configurationPolicies.name,
      featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId,
      assignmentTargetId: configPolicyAssignments.targetId,
      assignmentLevel: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
      assignmentId: configPolicyAssignments.id,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy)
      )
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'patch')
      )
    )
    .innerJoin(
      configPolicyPatchSettings,
      eq(configPolicyPatchSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id)
    )
    .where(and(sql`(${sql.join(targetConditions, sql` OR `)})`, ...roleOsConditions))
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt,
      configPolicyAssignments.id
    );

  if (rows.length === 0) return null;

  const sorted = sortByHierarchy(rows);
  const winner = sorted[0]!;

  return {
    settings: winner.patchSettings,
    featureLinkId: winner.featureLinkId,
    configPolicyId: winner.configPolicyId,
    configPolicyName: winner.configPolicyName,
    featurePolicyId: winner.featurePolicyId,
    assignmentLevel: winner.assignmentLevel,
    assignmentTargetId: winner.assignmentTargetId,
    assignmentPriority: winner.assignmentPriority,
  };
}

/** #8142: patch's own rules — the device's partner is dropped (ownership AND target) for an unassigned_pool org. */
const PATCH_APPLICABILITY: ApplicabilityRule = {
  ownership: 'orgOrPartnerUnlessUnassignedPool', partnerTarget: 'partnerUnlessUnassignedPool', roleOs: 'sql',
};

/**
 * The heartbeat's patch_source flag from a loaded policy set: the
 * `settings.exclusiveWindowsUpdate` of the same winner
 * resolvePatchConfigPolicyForDevice picks (sortByHierarchy over candidates
 * with a patch settings row), false when none applies. A projection, not a
 * substitute for the full resolver: it carries only the one column the
 * heartbeat delivers.
 */
export function patchExclusiveWindowsUpdateFromPolicySet(set: DevicePolicySet): boolean {
  const rows = candidatesWithLink(set, 'patch', PATCH_APPLICABILITY).flatMap(({ candidate, link }) =>
    link.patch
      ? [{
        assignmentLevel: candidate.level, assignmentPriority: candidate.priority,
        assignmentCreatedAt: candidate.assignmentCreatedAt, exclusiveWindowsUpdate: link.patch.exclusiveWindowsUpdate,
      }]
      : []);
  if (rows.length === 0) return false;
  return sortByHierarchy(rows)[0]!.exclusiveWindowsUpdate;
}

/**
 * The heartbeat's feature_update_settings block from a loaded policy set: the
 * `feature_updates` of the update ring the same patch winner links
 * (patchExclusiveWindowsUpdateFromPolicySet picks it), read off the set's
 * joined `ring` row so a steady beat costs no extra statement. Fails closed to
 * block when no patch policy applies, the winner links no ring, the ring is
 * not an enabled `ring` row of the device's own partner, or the stored value
 * does not validate.
 */
export function patchFeatureUpdatesFromPolicySet(set: DevicePolicySet): RingFeatureUpdates {
  const rows = candidatesWithLink(set, 'patch', PATCH_APPLICABILITY).flatMap(({ candidate, link }) =>
    link.patch
      ? [{
        assignmentLevel: candidate.level, assignmentPriority: candidate.priority,
        assignmentCreatedAt: candidate.assignmentCreatedAt, ring: link.ring ?? null,
      }]
      : []);
  if (rows.length === 0) return DEFAULT_RING_FEATURE_UPDATES;
  const ring = sortByHierarchy(rows)[0]!.ring;
  if (!ring || ring.kind !== 'ring' || ring.enabled !== true) return DEFAULT_RING_FEATURE_UPDATES;
  // A config policy's featurePolicyId is an unconstrained uuid: never honour
  // another partner's ring (the evaluator denies with ring_reference_invalid).
  const partnerId = set.hierarchy.org?.partnerId ?? null;
  if (!partnerId || ring.partnerId !== partnerId) return DEFAULT_RING_FEATURE_UPDATES;
  const parsed = ringFeatureUpdatesSchema.safeParse(ring.featureUpdates);
  if (!parsed.success) {
    console.warn(`[featureConfigResolver] ring ${ring.id} has malformed feature_updates; sending block to device ${set.deviceId}`);
    return DEFAULT_RING_FEATURE_UPDATES;
  }
  return parsed.data;
}

/** The policy that wins a device's patch hierarchy, as the batch resolver below reports it. */
export interface PatchPolicyWinner {
  /** The ASSIGNED policy whose assignment won (a child, never the parent it inherits from). */
  configPolicyId: string;
  /** The winning effective link's ring (`patch_policies.id`), or null when the link names none. */
  featurePolicyId: string | null;
  assignmentLevel: ConfigAssignmentLevel;
}

/**
 * #9632: the winner {@link resolvePatchConfigPolicyForDevice} picks, for many
 * devices at once. The patch scheduler and the update-ring count use it so a
 * device reached by two patch policies is scheduled (and counted) only by the
 * one its Configuration tab shows, closest level wins.
 *
 * Same rules as the per-device resolver, by construction:
 *  - candidates: active policies with an EFFECTIVE patch link and a
 *    `config_policy_patch_settings` row (the per-device query inner-joins it);
 *  - ownership, targets and the role / OS filter via {@link candidatesWithLink}
 *    with {@link PATCH_APPLICABILITY} (the heartbeat's twin of the same query,
 *    itself parity-tested), over EVERY group membership (no execution-safety
 *    filter: the per-device resolver has none, and the scheduler resolves
 *    refused groups for patching);
 *  - ranking via {@link sortByHierarchy} over rows ordered by assignment
 *    created_at, id, which breaks a full tie the way the per-device ORDER BY does.
 * patchSchedulerClosestWins.integration.test.ts pins it against the per-device
 * resolver on real Postgres. Runs in the caller's context (RLS applies); a
 * device that does not exist, or that no patch policy reaches, maps to null.
 */
export async function resolvePatchPolicyWinnersForDevices(
  deviceIds: readonly string[],
): Promise<Map<string, PatchPolicyWinner | null>> {
  const winners = new Map<string, PatchPolicyWinner | null>();
  const unique = Array.from(new Set(deviceIds));
  const CHUNK = 500;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    for (const [deviceId, winner] of await resolvePatchPolicyWinnerChunk(chunk)) winners.set(deviceId, winner);
  }
  return winners;
}

async function resolvePatchPolicyWinnerChunk(deviceIds: string[]): Promise<Map<string, PatchPolicyWinner | null>> {
  const result = new Map<string, PatchPolicyWinner | null>(deviceIds.map((id) => [id, null] as const));
  if (deviceIds.length === 0) return result;

  // The hierarchy loadDeviceHierarchy builds, for the whole chunk: the org is
  // LEFT joined so an org the caller cannot see reads as "no partner", exactly
  // as the per-device resolver's separate org read does.
  const deviceRows = await db
    .select({
      id: devices.id,
      orgId: devices.orgId,
      siteId: devices.siteId,
      deviceRole: devices.deviceRole,
      osType: devices.osType,
      orgPartnerId: organizations.partnerId,
      orgType: organizations.type,
    })
    .from(devices)
    .leftJoin(organizations, eq(organizations.id, devices.orgId))
    .where(inArray(devices.id, deviceIds));
  if (deviceRows.length === 0) return result;

  // Every stored group of the chunk's devices, unjudged, from the shared member
  // reader, and the groups a person admitted them to while reviewed groups run:
  // the groups the scheduler's protective expansion reaches them through.
  const groupsByDevice = await storedGroupIdsForDevices(deviceRows.map((d) => d.id));
  for (const [deviceId, admitted] of await admittedGroupIdsForDevices(deviceRows.map((d) => d.id))) {
    if (admitted.length === 0) continue;
    groupsByDevice.set(deviceId, [...new Set([...(groupsByDevice.get(deviceId) ?? []), ...admitted])]);
  }

  const orgIds = Array.from(new Set(deviceRows.map((d) => d.orgId)));
  const siteIds = Array.from(new Set(deviceRows.map((d) => d.siteId)));
  const groupIds = Array.from(new Set([...groupsByDevice.values()].flat()));
  // Raw partners: a superset. applicableCandidates drops the partner of an
  // unassigned_pool org per device, as the per-device resolver does.
  const partnerIds = Array.from(new Set(deviceRows.flatMap((d) => (d.orgPartnerId ? [d.orgPartnerId] : []))));

  const ownership = partnerIds.length > 0
    ? or(
      inArray(configurationPolicies.orgId, orgIds),
      and(isNull(configurationPolicies.orgId), inArray(configurationPolicies.partnerId, partnerIds)),
    )!
    : inArray(configurationPolicies.orgId, orgIds);
  const targets: SQL[] = [
    and(eq(configPolicyAssignments.level, 'device'), inArray(configPolicyAssignments.targetId, deviceIds))!,
    and(eq(configPolicyAssignments.level, 'site'), inArray(configPolicyAssignments.targetId, siteIds))!,
    and(eq(configPolicyAssignments.level, 'organization'), inArray(configPolicyAssignments.targetId, orgIds))!,
  ];
  if (groupIds.length > 0) {
    targets.push(and(eq(configPolicyAssignments.level, 'device_group'), inArray(configPolicyAssignments.targetId, groupIds))!);
  }
  if (partnerIds.length > 0) {
    targets.push(and(eq(configPolicyAssignments.level, 'partner'), inArray(configPolicyAssignments.targetId, partnerIds))!);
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
      linkId: configPolicyEffectiveFeatureLinks.id,
      featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      patchSettingsId: configPolicyPatchSettings.id,
      exclusiveWindowsUpdate: configPolicyPatchSettings.exclusiveWindowsUpdate,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        ownership,
      ),
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'patch'),
      ),
    )
    .innerJoin(
      configPolicyPatchSettings,
      eq(configPolicyPatchSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id),
    )
    .where(or(...targets))
    .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id));
  if (rows.length === 0) return result;

  const candidates: PolicyCandidate[] = rows.map((row) => ({
    assignmentId: row.assignmentId,
    level: row.level,
    targetId: row.targetId,
    priority: row.priority,
    roleFilter: row.roleFilter,
    osFilter: row.osFilter,
    assignmentCreatedAt: row.assignmentCreatedAt,
    policyId: row.policyId,
    policyName: row.policyName,
    policyOrgId: row.policyOrgId,
    policyPartnerId: row.policyPartnerId,
    parentPolicyId: row.parentPolicyId,
    links: {
      patch: {
        id: row.linkId,
        featureType: 'patch',
        featurePolicyId: row.featurePolicyId,
        inlineSettings: row.inlineSettings,
        eventLog: null,
        hardwareMonitoring: null,
        patch: { id: row.patchSettingsId, exclusiveWindowsUpdate: row.exclusiveWindowsUpdate },
        timeSync: null,
        onedrive: null,
      },
    },
  }));

  for (const device of deviceRows) {
    const set: DevicePolicySet = {
      deviceId: device.id,
      hierarchy: {
        deviceId: device.id,
        orgId: device.orgId,
        siteId: device.siteId,
        deviceRole: device.deviceRole,
        osType: device.osType,
        org: device.orgPartnerId !== null && device.orgType !== null
          ? { partnerId: device.orgPartnerId, type: device.orgType }
          : null,
        site: null,
        groupIds: groupsByDevice.get(device.id) ?? [],
      },
      candidates,
    };
    const ranked = sortByHierarchy(
      candidatesWithLink(set, 'patch', PATCH_APPLICABILITY).map(({ candidate, link }) => ({
        assignmentLevel: candidate.level,
        assignmentPriority: candidate.priority,
        assignmentCreatedAt: candidate.assignmentCreatedAt,
        configPolicyId: candidate.policyId,
        featurePolicyId: link.featurePolicyId,
      })),
    );
    const winner = ranked[0];
    if (!winner) continue;
    result.set(device.id, {
      configPolicyId: winner.configPolicyId,
      featurePolicyId: winner.featurePolicyId,
      assignmentLevel: winner.assignmentLevel,
    });
  }
  return result;
}

/**
 * Resolves backup settings for a device via the hierarchy.
 * Returns the single backup settings row + metadata from the WINNING assignment, or null.
 */
export async function resolveBackupConfigForDevice(
  deviceId: string
): Promise<{
  settings: typeof configPolicyBackupSettings.$inferSelect | null;
  featureLinkId: string;
  /** Resolved storage destination — see BackupAssignedDevice.configId. */
  configId: string | null;
  selectionSpecs: BackupSelectionSpec[] | null;
  /** Broken profile link — see BackupAssignedDevice.selectionError. */
  selectionError: string | null;
  inlineSettings: Record<string, unknown> | null;
  resolvedTimezone: string;
} | null> {
  const hierarchy = await loadDeviceHierarchy(deviceId);
  if (!hierarchy) return null;

  const targetConditions = buildTargetConditions(hierarchy);
  const roleOsConditions = buildRoleOsFilterConditions(hierarchy);

  // Partner-wide policies + profiles used to be RLS-invisible to org tokens, so
  // this resolved in a system context. #4673 W01 grants them directly —
  // `configuration_policies_partner_wide_select`,
  // `config_policy_backup_settings_partner_wide_select` and
  // `backup_profiles_partner_wide_select` — so W03 deleted that escape and this
  // runs in the CALLER'S OWN context.
  //
  // That makes `DbAccessContext.currentPartnerId` load-bearing for every caller:
  // a hand-built org context that omits it resolves ZERO partner-wide rows, with
  // no error, and the device silently falls back to no backup config. Build
  // contexts with `buildDbAccessContext` / `dbAccessContextFromAuth`, never by
  // hand. Still self-tenanted by this device's hierarchy on top of RLS.
  const rows = await db
    .select({
      backupSettings: configPolicyBackupSettings,
      featureLinkId: configPolicyEffectiveFeatureLinks.id,
      featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      profileSelections: backupProfiles.selections,
      assignmentLevel: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
      assignmentId: configPolicyAssignments.id,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy)
      )
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'backup')
      )
    )
    .leftJoin(
      configPolicyBackupSettings,
      eq(configPolicyBackupSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id)
    )
    // Deliberately NOT filtered on backupProfiles.isActive: deactivating a
    // profile removes it from the pickers (the list API hides inactive rows)
    // but must NOT silently stop backups on policies that already link it —
    // that would be a data-protection change disguised as a UI toggle. The
    // profile editor's helper text states this contract. To stop backups,
    // unlink the profile or deactivate the policy.
    .leftJoin(
      backupProfiles,
      eq(backupProfiles.id, configPolicyBackupSettings.backupProfileId)
    )
    .where(and(sql`(${sql.join(targetConditions, sql` OR `)})`, ...roleOsConditions))
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt
    );

  if (rows.length === 0) return null;

  const sorted = sortByHierarchy(rows);
  const winner = sorted[0]!;
  const profileId = winner.backupSettings?.backupProfileId ?? null;
  const selectionSpecs = profileId
    ? backupSelectionSpecs(winner.profileSelections, {
        profileId,
        hypervStagingDir: hypervStagingDirFromSettings(winner.backupSettings),
        skipAppCaches: skipsAppCaches(winner.backupSettings?.targets),
      })
    : null;
  // A profile link whose profile yields no usable selection is BROKEN, not
  // legacy — surface it instead of falling through to the settings row (which
  // for a profile link has no paths and would back up nothing).
  const selectionError =
    profileId && !selectionSpecs
      ? `Backup profile ${profileId} could not be resolved into any data source`
      : null;
  // Destination chain: explicit link destination → legacy featurePolicyId
  // (pre-profile links stored the destination there) → org default.
  const legacyDestination = profileId ? null : winner.featurePolicyId;
  const configId =
    winner.backupSettings?.destinationConfigId ??
    legacyDestination ??
    (await resolveOrgDefaultBackupConfigId(hierarchy.orgId));
  return {
    settings: winner.backupSettings,
    featureLinkId: winner.featureLinkId,
    configId,
    selectionSpecs,
    selectionError,
    inlineSettings: winner.inlineSettings as Record<string, unknown> | null,
    resolvedTimezone: await resolveDeviceTimezone(deviceId),
  };
}

/**
 * The hierarchy an execution-gated feature (one that installs, removes, runs or
 * suppresses something on the device: CONFIG_POLICY_FEATURE_TRUST_TIER
 * `execution_gated`) reads its candidate assignments through, before
 * {@link keepExecutionGroupRows} sets aside the group rows the device does not
 * execute in: the device's stored groups and, while reviewed groups run, the
 * groups a person admitted it to (an admitted device the rule no longer matches
 * has no membership row).
 */
async function executionGatedHierarchy(loaded: DeviceHierarchy): Promise<DeviceHierarchy> {
  const admitted = await admittedGroupIdsForDevice(loaded.deviceId);
  return admitted.length > 0 ? { ...loaded, groupIds: [...new Set([...loaded.groupIds, ...admitted])] } : loaded;
}

/**
 * The candidate rows of an execution-gated feature for one device, keeping a
 * `device_group` row only when the device executes in that group: an ordinary
 * group it is a stored member of, a reviewed group a person admitted it to.
 * Only the groups that hold a candidate are judged. `scope` is the judge's
 * member check: `group` (each whole group) for a feature with a device set,
 * judged as the shared member reader judges it (`readExecutionGroupMembers`),
 * so the device set and the winner agree; `device` (the device's own rows) for
 * a per-device feature, as the standalone maintenance windows judge theirs.
 */
async function keepExecutionGroupRows<T extends { assignmentLevel: string; assignmentTargetId: string }>(
  deviceId: string,
  rows: T[],
  scope: DeviceGroupJudgeScope,
): Promise<T[]> {
  const groupTargets = [...new Set(rows
    .filter((row) => row.assignmentLevel === 'device_group')
    .map((row) => row.assignmentTargetId.toLowerCase()))];
  if (groupTargets.length === 0) return rows;
  const { executionGroupIds } = scope === 'device'
    ? await executionGroupsForDevice(deviceId, { scope: 'device', candidateGroupIds: groupTargets })
    : await executionGroupsForDevice(deviceId, { scope: 'group', candidateGroupIds: groupTargets });
  const runs = new Set(executionGroupIds.map((id) => id.toLowerCase()));
  return rows.filter((row) => row.assignmentLevel !== 'device_group' || runs.has(row.assignmentTargetId.toLowerCase()));
}

/** The rules of maintenance and system_protection on a loaded set: `buildTargetConditions`, `policyOwnershipCondition` and the role / OS filter. */
const MAINTENANCE_APPLICABILITY: ApplicabilityRule = {
  ownership: 'orgOrPartnerUnlessUnassignedPool', partnerTarget: 'partnerUnlessUnassignedPool', roleOs: 'sql',
};

/**
 * Resolves maintenance settings for a device via the hierarchy.
 * Returns the single maintenance settings row from the WINNING assignment, or null.
 *
 * `maintenance` is execution-gated: a window suppresses alerting, patching,
 * automations and scripts for the device, as the standalone
 * `maintenance_windows` path in `maintenanceService.ts` does. A device_group
 * assignment is a candidate only when the group is one of the device's
 * execution groups ({@link keepExecutionGroupRows}, judged on the device's own
 * rows like a standalone window): its stored members for an ordinary group,
 * the devices a person admitted for a reviewed group, nobody for a refused
 * group. A group set aside this way lets the next-ranked assignment win.
 *
 * With `opts.policySet` (the alert evaluation's, #14571) the winner is ranked
 * from the set; the only read left is the judgement of a group candidate. The
 * set must have been read for `maintenance`, or this throws: the heartbeat's
 * is not.
 */
export async function resolveMaintenanceConfigForDevice(
  deviceId: string,
  opts?: DevicePolicySetOpts,
): Promise<typeof configPolicyMaintenanceSettings.$inferSelect | null> {
  const set = policySetFor(deviceId, opts);
  if (set) {
    const linked = await executionCandidatesWithLink(set, 'maintenance', MAINTENANCE_APPLICABILITY);
    const ranked = sortByHierarchy(linked.flatMap(({ candidate, link }) => (link.maintenance
      ? [{
        assignmentLevel: candidate.level, assignmentPriority: candidate.priority,
        assignmentCreatedAt: candidate.assignmentCreatedAt, maintenanceSettings: link.maintenance,
      }]
      : [])));
    return ranked[0]?.maintenanceSettings ?? null;
  }

  const loaded = await loadDeviceHierarchy(deviceId);
  if (!loaded) return null;
  const hierarchy = await executionGatedHierarchy(loaded);

  const targetConditions = buildTargetConditions(hierarchy);
  const roleOsConditions = buildRoleOsFilterConditions(hierarchy);

  // #2930 — the ownership predicate below admits partner-owned rows; #4673 W01
  // makes RLS agree, via the SELECT-only `*_partner_wide_select` branch keyed on
  // breeze_current_partner_id(). So this runs in the CALLER'S OWN context (W03
  // deleted the system-context escape). Self-tenanted by this device's own
  // hierarchy on top of RLS.
  const rows = await db
    .select({
      maintenanceSettings: configPolicyMaintenanceSettings,
      assignmentLevel: configPolicyAssignments.level,
      assignmentTargetId: configPolicyAssignments.targetId,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
      assignmentId: configPolicyAssignments.id,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy)
      )
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'maintenance')
      )
    )
    .innerJoin(
      configPolicyMaintenanceSettings,
      eq(configPolicyMaintenanceSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id)
    )
    .where(and(sql`(${sql.join(targetConditions, sql` OR `)})`, ...roleOsConditions))
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt,
      // A full tie goes to the lowest id, as in the loaded set.
      configPolicyAssignments.id
    );

  // Per device, as `maintenanceService.ts` judges a standalone window's groups.
  const candidates = await keepExecutionGroupRows(deviceId, rows, 'device');
  if (candidates.length === 0) return null;

  const sorted = sortByHierarchy(candidates);
  return sorted[0]!.maintenanceSettings;
}

export interface ResolvedDeviceComplianceRules {
  /** The ASSIGNED policy whose assignment won the `compliance` feature for this device. */
  configPolicyId: string;
  configPolicyName: string;
  rules: (typeof configPolicyComplianceRules.$inferSelect)[];
}

/**
 * Resolves compliance rules for a device via the hierarchy.
 * Returns all compliance rule rows from the WINNING assignment.
 */
export async function resolveComplianceRulesForDevice(
  deviceId: string
): Promise<(typeof configPolicyComplianceRules.$inferSelect)[]> {
  return (await resolveComplianceAssignmentForDevice(deviceId))?.rules ?? [];
}

/**
 * `resolveComplianceRulesForDevice`, naming the policy whose assignment won.
 * `null` when the device is unknown or no assigned policy carries the
 * Compliance feature. A winning policy with an empty Compliance list returns
 * its id and `rules: []` — the closest policy wins whole (#12488). The
 * compliance-alert reconcile uses it to say which policy took over.
 */
export async function resolveComplianceAssignmentForDevice(
  deviceId: string
): Promise<ResolvedDeviceComplianceRules | null> {
  const hierarchy = await loadDeviceHierarchy(deviceId);
  if (!hierarchy) return null;

  const winner = await resolveListFeatureWinner(hierarchy, 'compliance', db);
  if (!winner) return null;

  const rules = await db
    .select()
    .from(configPolicyComplianceRules)
    .where(eq(configPolicyComplianceRules.featureLinkId, winner.featureLinkId))
    .orderBy(asc(configPolicyComplianceRules.sortOrder));

  return { configPolicyId: winner.policyId, configPolicyName: winner.policyName, rules };
}

/**
 * Resolves the winning software policy ID for a device via config policy hierarchy.
 * Returns the featurePolicyId from the closest config policy assignment, or null.
 */
export async function resolveSoftwarePolicyForDevice(
  deviceId: string
): Promise<string | null> {
  const winner = await resolveSoftwarePolicyWinnerForDevice(deviceId);
  return winner?.featurePolicyId ?? null;
}

/** The assignment that wins a device's `software_policy` hierarchy (#9635). */
export interface SoftwarePolicyWinner {
  featurePolicyId: string | null;
  /** The ASSIGNED config policy whose assignment won. */
  configPolicyId: string;
  assignmentId: string;
  assignmentLevel: ConfigAssignmentLevel;
  assignmentPriority: number;
  assignmentCreatedAt: Date;
}

/**
 * The whole winning assignment behind {@link resolveSoftwarePolicyForDevice}
 * (same query, same ranking — that function is this one's projection), or
 * null when no software policy reaches the device. #9635 uses it to say which
 * policy and config policy win a device, and whether a new assignment would
 * outrank them ({@link compareByHierarchy}).
 *
 * `software_policy` is execution-gated (it installs and removes software, and
 * PAM elevation reads its winner): a device_group assignment is a candidate
 * only when the group is one of the device's execution groups — its stored
 * members for an ordinary group, the devices a person admitted for a reviewed
 * group, nobody for a refused group ({@link keepExecutionGroupRows}). The
 * device set ({@link resolveSoftwarePolicyCoverage}) expands group assignments
 * through the same reader, so the two agree.
 */
export async function resolveSoftwarePolicyWinnerForDevice(
  deviceId: string,
): Promise<SoftwarePolicyWinner | null> {
  const loaded = await loadDeviceHierarchy(deviceId);
  if (!loaded) return null;
  const hierarchy = await executionGatedHierarchy(loaded);

  const targetConditions = buildTargetConditions(hierarchy);
  const roleOsConditions = buildRoleOsFilterConditions(hierarchy);

  // #2930 — the ownership predicate below admits partner-owned rows; #4673 W01
  // makes RLS agree via the SELECT-only `*_partner_wide_select` branch keyed on
  // breeze_current_partner_id(), which W02 populates on agent contexts. So the
  // PAM UAC elevation decision path resolves this inside the agent request's own
  // org-scoped context (W03 deleted the system-context escape). Self-tenanted by
  // this device's own hierarchy on top of RLS.
  const rows = await db
    .select({
      featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId,
      assignmentLevel: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
      assignmentId: configPolicyAssignments.id,
      assignmentTargetId: configPolicyAssignments.targetId,
      configPolicyId: configurationPolicies.id,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy)
      )
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'software_policy')
      )
    )
    .where(and(sql`(${sql.join(targetConditions, sql` OR `)})`, ...roleOsConditions))
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt,
      // A full tie goes to the lowest id, as in the batch resolver.
      configPolicyAssignments.id
    );

  const candidates = await keepExecutionGroupRows(deviceId, rows, 'group');
  if (candidates.length === 0) return null;

  const winner = sortByHierarchy(candidates)[0]!;
  return {
    featurePolicyId: winner.featurePolicyId,
    configPolicyId: winner.configPolicyId,
    assignmentId: winner.assignmentId,
    assignmentLevel: winner.assignmentLevel,
    assignmentPriority: winner.assignmentPriority,
    assignmentCreatedAt: winner.assignmentCreatedAt,
  };
}

/**
 * {@link resolveSoftwarePolicyWinnerForDevice} for many devices, with a fixed
 * number of statements per chunk of 500 instead of four per device: the
 * execution-safe chunk resolver ({@link resolveFeatureLinkWinnerChunk}), with
 * `scan` shared across chunks. A device no software policy reaches (or that
 * does not exist) maps to null. softwarePolicyWinnersBatch.integration.test.ts
 * pins it against the per-device resolver on real Postgres.
 */
export async function resolveSoftwarePolicyWinnersForDevices(
  deviceIds: readonly string[],
  options: { scan?: ExecutionTargetScan } = {},
): Promise<Map<string, SoftwarePolicyWinner | null>> {
  const winners = new Map<string, SoftwarePolicyWinner | null>();
  const unique = Array.from(new Set(deviceIds));
  const scan = options.scan ?? createExecutionTargetScan();
  const CHUNK = 500;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = await resolveFeatureLinkWinnerChunk('software_policy', unique.slice(i, i + CHUNK), { groups: 'executionSafe', scan });
    for (const [deviceId, winner] of chunk) {
      winners.set(deviceId, winner && {
        featurePolicyId: winner.featurePolicyId,
        configPolicyId: winner.assignedPolicyId,
        assignmentId: winner.assignmentId,
        assignmentLevel: winner.assignmentLevel,
        assignmentPriority: winner.assignmentPriority,
        assignmentCreatedAt: winner.assignmentCreatedAt,
      });
    }
  }
  return winners;
}

/**
 * Resolves the winning peripheral policy ID for a device via the config-policy
 * hierarchy (closest level wins, then assignment priority, then createdAt), or
 * null when no active config policy assigned to the device carries a
 * `peripheral_control` link. Partner-wide config policies resolve through the
 * device org's partner (policyOwnershipCondition). #9619.
 */
export async function resolvePeripheralControlPolicyForDevice(
  deviceId: string
): Promise<string | null> {
  const candidates = await loadPeripheralControlLinkCandidates(deviceId);
  return candidates ? peripheralControlLinkWinner(candidates) : null;
}

/** One `peripheral_control` link that reaches the device through a config-policy assignment. */
export interface PeripheralControlLinkCandidate {
  featurePolicyId: string | null;
  assignmentLevel: string;
  assignmentTargetId: string;
  assignmentPriority: number;
  assignmentCreatedAt: Date;
}

/**
 * Every `peripheral_control` link candidate of the device, through its stored
 * groups among the other levels; null when the device is gone. The winner is
 * {@link peripheralControlLinkWinner}.
 */
export async function loadPeripheralControlLinkCandidates(
  deviceId: string
): Promise<PeripheralControlLinkCandidate[] | null> {
  const hierarchy = await loadDeviceHierarchy(deviceId);
  if (!hierarchy) return null;

  return db
    .select({
      featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId,
      assignmentLevel: configPolicyAssignments.level,
      assignmentTargetId: configPolicyAssignments.targetId,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy)
      )
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'peripheral_control'),
        isNotNull(configPolicyEffectiveFeatureLinks.featurePolicyId)
      )
    )
    .where(and(
      sql`(${sql.join(buildTargetConditions(hierarchy), sql` OR `)})`,
      ...buildRoleOsFilterConditions(hierarchy)
    ))
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt
    );
}

/**
 * The winning peripheral policy id of `candidates` (closest level, then
 * priority, then createdAt), leaving out `device_group` rows of
 * `withoutGroupIds`: the winner the device has without those groups.
 */
export function peripheralControlLinkWinner(
  candidates: readonly PeripheralControlLinkCandidate[],
  withoutGroupIds: ReadonlySet<string> = new Set(),
): string | null {
  const kept = candidates.filter((row) =>
    row.assignmentLevel !== 'device_group' || !withoutGroupIds.has(row.assignmentTargetId.toLowerCase()));
  if (kept.length === 0) return null;
  return sortByHierarchy([...kept])[0]!.featurePolicyId;
}

/**
 * Of `policyIds`, the peripheral policies linked (`peripheral_control`) from at
 * least one ACTIVE configuration policy. A linked policy is governed by its
 * link rather than its own targeting (see PeripheralConfigLinkResolution). #9619.
 */
export async function loadLinkedPeripheralPolicyIds(
  deviceId: string,
  policyIds: readonly string[]
): Promise<Set<string>> {
  if (policyIds.length === 0) return new Set();
  const hierarchy = await loadDeviceHierarchy(deviceId);
  if (!hierarchy) return new Set();
  // Tenancy: only config policies the device's own org (or its partner, for
  // partner-wide ones) owns can govern a peripheral policy for this device. A
  // partner-owned peripheral policy linked from ANOTHER org's config policy
  // must keep its standalone targeting here.
  const rows = await db
    .selectDistinct({ featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy)
      )
    )
    .where(and(
      eq(configPolicyEffectiveFeatureLinks.featureType, 'peripheral_control'),
      inArray(configPolicyEffectiveFeatureLinks.featurePolicyId, [...policyIds])
    ));
  return new Set(rows.flatMap((r) => (r.featurePolicyId ? [r.featurePolicyId] : [])));
}

/**
 * The devices one config-policy assignment row reaches, by level, for a
 * feature that installs, removes, runs or changes something on the device (an
 * execution-gated feature: software policies, and the software policies
 * generated from a `security_agents` link). A `device_group` assignment
 * reaches the devices the group executes on, from the shared member reader:
 * an ordinary group's stored members, a reviewed group's admitted devices,
 * nobody for a refused group. `scan` shares whole-group reads across the
 * assignments of one pass. Other levels as
 * {@link resolveAssignmentDeviceIdsForProtection}.
 */
export async function resolveAssignmentDeviceIdsForCapability(
  level: string,
  targetId: string,
  options: { scan?: ExecutionTargetScan } = {},
): Promise<string[]> {
  if (level === 'device_group') {
    const { groups } = await readExecutionGroupMembers([targetId], options.scan ? { scan: options.scan } : {});
    return groups.flatMap((group) => group.deviceIds);
  }
  return resolveLevelAssignmentDeviceIds(level, targetId);
}

/**
 * The devices one config-policy assignment row reaches, by level, for a
 * feature that only restricts, scans or shows (security-scan scheduling, the
 * peripheral reconcile fan-out, the wake status panel). A `device_group`
 * assignment reaches every stored member of the group, unjudged, so a device
 * stays under a restriction or a scan for every group it is a stored member
 * of, admitted or not. Assignment fan-outs skip ephemeral Quick Support
 * devices (and the hidden 'quick_support' org that holds them) — a transient
 * support session is never a policy target. Explicit `device`-level targets
 * are left as-is.
 */
export async function resolveAssignmentDeviceIdsForProtection(level: string, targetId: string): Promise<string[]> {
  if (level === 'device_group') {
    return (await storedDeviceIdsForGroups([targetId])).get(targetId) ?? [];
  }
  return resolveLevelAssignmentDeviceIds(level, targetId);
}

/** The device, site, organization and partner levels both variants share. */
async function resolveLevelAssignmentDeviceIds(level: string, targetId: string): Promise<string[]> {
  switch (level) {
    case 'device': {
      return [targetId];
    }
    case 'site': {
      const rows = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.siteId, targetId), eq(devices.isEphemeral, false)));
      return rows.map((r) => r.id);
    }
    case 'organization': {
      const rows = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.orgId, targetId), eq(devices.isEphemeral, false)));
      return rows.map((r) => r.id);
    }
    case 'partner': {
      const orgs = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.partnerId, targetId), ne(organizations.type, 'quick_support'), notHoldingOrgCondition()));
      if (orgs.length === 0) return [];
      const rows = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(inArray(devices.orgId, orgs.map((o) => o.id)), eq(devices.isEphemeral, false)));
      return rows.map((r) => r.id);
    }
    default:
      return [];
  }
}

export type ResolvedSecurityAgentsLink = {
  /** The winning link's id. For an inherited link this is the PARENT's link id. */
  linkId: string;
  /** The policy that owns the link (the authoring parent for an inherited link). */
  configPolicyId: string;
  /** The assigned policy whose assignment won the hierarchy walk. */
  assignedPolicyId: string;
  inlineSettings: SecurityAgentsInlineSettings;
};

/** Links already logged as unparseable; see resolveSecurityAgentsLinkForDevice. */
const warnedUnparseableSecurityAgentsLinks = new Set<string>();

/**
 * #6960: the winning `security_agents` link for a device. Closest wins WITHIN
 * this feature type, using the same hierarchy walk and effective-links view as
 * every other feature, and the whole link replaces any broader one (a closer
 * link with `agents: []` opts the device out).
 *
 * A stored blob that no longer parses resolves as `agents: []`: install nothing
 * rather than guess at a link the write path would have refused.
 *
 * `security_agents` is execution_gated, so a device_group whose rules key on a
 * field the device reports about itself is not a valid target here: the same
 * field-provenance rule resolveEffectiveConfig applies to its display.
 */
export async function resolveSecurityAgentsLinkForDevice(
  deviceId: string
): Promise<ResolvedSecurityAgentsLink | null> {
  const loaded = await loadDeviceHierarchy(deviceId);
  if (!loaded) return null;
  // Installs an agent: capability-granting, so only the device's execution groups target it.
  const { executionGroupIds } = await executionGroupsForDevice(deviceId, { scope: 'device' });
  const hierarchy: DeviceHierarchy = { ...loaded, groupIds: executionGroupIds };

  const targetConditions = buildTargetConditions(hierarchy);
  const roleOsConditions = buildRoleOsFilterConditions(hierarchy);

  const rows = await db
    .select({
      linkId: configPolicyEffectiveFeatureLinks.id,
      sourcePolicyId: configPolicyEffectiveFeatureLinks.sourcePolicyId,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      assignedPolicyId: configurationPolicies.id,
      assignmentLevel: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
      assignmentId: configPolicyAssignments.id,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy)
      )
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'security_agents')
      )
    )
    .where(and(sql`(${sql.join(targetConditions, sql` OR `)})`, ...roleOsConditions))
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt
    );

  if (rows.length === 0) return null;

  const winner = sortByHierarchy(rows)[0]!;
  const parsed = securityAgentsInlineSettingsSchema.safeParse(winner.inlineSettings);
  if (!parsed.success && !warnedUnparseableSecurityAgentsLinks.has(winner.linkId)) {
    // Once per link per process: a bad partner-wide link would otherwise log
    // for every device it reaches. The write path refuses such blobs, so this
    // means a direct DB edit or a schema change; the policy id lets an operator
    // find and re-save it.
    warnedUnparseableSecurityAgentsLinks.add(winner.linkId);
    console.error('[featureConfigResolver] security_agents link has unparseable settings; resolving as no agents', {
      linkId: winner.linkId,
      configPolicyId: winner.sourcePolicyId,
      issue: parsed.error.issues[0]?.message,
    });
  }
  return {
    linkId: winner.linkId,
    configPolicyId: winner.sourcePolicyId,
    assignedPolicyId: winner.assignedPolicyId,
    inlineSettings: parsed.success ? parsed.data : { version: 1, agents: [] },
  };
}

/**
 * #6960 W02: the winning `security_agents` link id for MANY devices, with a
 * fixed number of queries per chunk of 500 devices (devices, their orgs, their
 * group memberships, every candidate assignment, plus one execution-safe group
 * lookup when the chunk has group memberships) instead of the per-device
 * walk {@link resolveSecurityAgentsLinkForDevice} does. A partner-wide policy
 * can reach thousands of devices and the compliance worker resolves its device
 * set every pass, so the per-device form (3+ queries per device) does not
 * scale.
 *
 * It is the same decision evaluated in memory, rule for rule:
 *  - ownership: the policy is owned by the device's org, or is partner-wide
 *    for the device's partner (none for a device parked in the holding pool,
 *    exactly as loadDeviceHierarchy drops its partner);
 *  - targets: device, execution-safe device groups only, site, org, partner;
 *  - role / OS filters via {@link matchesRoleOsFilter} (the SQL predicate's
 *    twin);
 *  - closest wins via {@link sortByHierarchy}.
 * The integration suite pins it against the per-device resolver on real
 * Postgres. A device no link reaches (or that does not exist) maps to null.
 */
export async function resolveSecurityAgentsLinksForDevices(
  deviceIds: readonly string[],
): Promise<Map<string, string | null>> {
  const winners = new Map<string, string | null>();
  const unique = Array.from(new Set(deviceIds));
  const CHUNK = 500;
  const scan = createExecutionTargetScan();
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    const chunkWinners = await resolveFeatureLinkWinnerChunk('security_agents', chunk, { groups: 'executionSafe', scan });
    for (const [deviceId, winner] of chunkWinners) winners.set(deviceId, winner?.linkId ?? null);
  }
  return winners;
}

type FeatureLinkWinner = {
  linkId: string;
  /** The policy that authored the link (the parent's id for an inherited link). */
  sourcePolicyId: string;
  /** The policy whose assignment won for this device. */
  assignedPolicyId: string;
  featurePolicyId: string | null;
  inlineSettings: unknown;
  assignmentId: string;
  assignmentLevel: ConfigAssignmentLevel;
  assignmentPriority: number;
  assignmentCreatedAt: Date;
};

/**
 * The winning link of one feature type for each device of a chunk, evaluated in
 * memory from a fixed number of statements. `groups` picks which device groups
 * count as targets: 'executionSafe' for execution_gated features (a group keyed
 * on a self-reported field is not a valid target), 'all' for protective ones.
 * A device no link reaches (or that does not exist) maps to null.
 */
async function resolveFeatureLinkWinnerChunk(
  featureType: ConfigFeatureType,
  deviceIds: string[],
  // executionSafe: a group's member check runs once for the whole scan (`scan`), not per chunk.
  opts: { groups: 'all' } | { groups: 'executionSafe'; scan: ExecutionTargetScan },
): Promise<Map<string, FeatureLinkWinner | null>> {
  const result = new Map<string, FeatureLinkWinner | null>(deviceIds.map((id) => [id, null] as const));
  if (deviceIds.length === 0) return result;

  const deviceRows = await db
    .select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId, deviceRole: devices.deviceRole, osType: devices.osType })
    .from(devices)
    .where(inArray(devices.id, deviceIds));
  if (deviceRows.length === 0) return result;

  const orgIds = Array.from(new Set(deviceRows.map((d) => d.orgId)));
  const orgRows = await db
    .select({ id: organizations.id, partnerId: organizations.partnerId, type: organizations.type })
    .from(organizations)
    .where(inArray(organizations.id, orgIds));
  const partnerByOrg = new Map<string, string | null>(
    orgRows.map((org) => [org.id, isUnassignedPoolOrgType(org.type) ? null : org.partnerId ?? null] as const),
  );

  // 'all' (protective): every stored group. 'executionSafe' (capability-granting):
  // the device's execution groups from the shared member reader, judged whole.
  const groupsByDevice = opts.groups === 'all'
    ? await storedGroupIdsForDevices(deviceIds)
    : new Map([...await executionGroupsForDevices(deviceIds, { scope: 'group', scan: opts.scan })]
      .map(([deviceId, groups]) => [deviceId, groups.executionGroupIds] as const));

  const partnerIds = Array.from(new Set(Array.from(partnerByOrg.values()).filter((p): p is string => !!p)));
  const ownership = partnerIds.length > 0
    ? or(
      inArray(configurationPolicies.orgId, orgIds),
      and(isNull(configurationPolicies.orgId), inArray(configurationPolicies.partnerId, partnerIds)),
    )
    : inArray(configurationPolicies.orgId, orgIds);
  // Only assignments that target this chunk: an owner can hold thousands of others.
  // By id alone: a condition on `level` (an enum) would run after each row's RLS check.
  const targetIds = Array.from(new Set([
    ...deviceRows.flatMap((d) => [d.id, d.siteId]), ...orgIds, ...partnerIds, ...Array.from(groupsByDevice.values()).flat(),
  ]));

  const candidates = await db
    .select({
      linkId: configPolicyEffectiveFeatureLinks.id,
      sourcePolicyId: configPolicyEffectiveFeatureLinks.sourcePolicyId,
      featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      assignmentId: configPolicyAssignments.id,
      assignedPolicyId: configurationPolicies.id,
      policyOrgId: configurationPolicies.orgId,
      policyPartnerId: configurationPolicies.partnerId,
      assignmentLevel: configPolicyAssignments.level,
      assignmentTargetId: configPolicyAssignments.targetId,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        ownership,
      ),
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, featureType),
      ),
    )
    .where(inArray(configPolicyAssignments.targetId, targetIds))
    // Same ORDER BY as the per-device walk, so sortByHierarchy breaks a full
    // tie the same way in both.
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt,
      ...(featureType === 'software_policy' ? [configPolicyAssignments.id] : []),
    );

  for (const device of deviceRows) {
    const partnerId = partnerByOrg.get(device.orgId) ?? null;
    const groups = groupsByDevice.get(device.id) ?? [];
    const applicable = candidates.filter((row) => {
      const owned = row.policyOrgId === device.orgId
        || (row.policyOrgId === null && partnerId !== null && row.policyPartnerId === partnerId);
      if (!owned) return false;
      const targeted =
        (row.assignmentLevel === 'device' && row.assignmentTargetId === device.id)
        || (row.assignmentLevel === 'device_group' && groups.includes(row.assignmentTargetId))
        || (row.assignmentLevel === 'site' && row.assignmentTargetId === device.siteId)
        || (row.assignmentLevel === 'organization' && row.assignmentTargetId === device.orgId)
        || (row.assignmentLevel === 'partner' && partnerId !== null && row.assignmentTargetId === partnerId);
      return targeted && matchesRoleOsFilter(row, device);
    });
    if (applicable.length === 0) continue;
    const winner = sortByHierarchy([...applicable])[0]!;
    result.set(device.id, {
      linkId: winner.linkId,
      sourcePolicyId: winner.sourcePolicyId,
      assignedPolicyId: winner.assignedPolicyId,
      featurePolicyId: winner.featurePolicyId,
      inlineSettings: winner.inlineSettings,
      assignmentId: winner.assignmentId,
      assignmentLevel: winner.assignmentLevel,
      assignmentPriority: winner.assignmentPriority,
      assignmentCreatedAt: winner.assignmentCreatedAt,
    });
  }
  return result;
}

// ============================================
// wake_on_lan (#10838): the wake button's visibility mode
// ============================================

/**
 * What a stored blob that no longer parses resolves as: the restrictive
 * reading (the button only shows where readiness is proven). The write path
 * refuses such blobs, so this is a direct DB edit or a schema change.
 */
const WAKE_ON_LAN_UNPARSEABLE_SETTINGS: WakeOnLanInlineSettings = { configureSettings: false, buttonMode: 'verified' };

/** Links already logged as unparseable (once per link per process). */
const warnedUnparseableWakeOnLanLinks = new Set<string>();

/**
 * wake_on_lan is `protective`: every device group counts, like oem_updates,
 * because dropping a self-selected group's override could expose a broader
 * policy. Its applicability is the batch resolver's exactly (ownership and the
 * partner target both drop the partner for a parked device; role/OS in SQL).
 */
const WAKE_ON_LAN_APPLICABILITY: ApplicabilityRule = {
  ownership: 'orgOrPartnerUnlessUnassignedPool', partnerTarget: 'partnerUnlessUnassignedPool', roleOs: 'sql',
};

export type ResolvedWakeOnLanWinner = {
  settings: WakeOnLanInlineSettings;
  linkId: string;
  sourcePolicyId: string;
  assignedPolicyId: string;
};

function parseWakeOnLanWinner(
  winner: Pick<FeatureLinkWinner, 'linkId' | 'sourcePolicyId' | 'assignedPolicyId' | 'inlineSettings'>,
): ResolvedWakeOnLanWinner {
  const parsed = wakeOnLanInlineSettingsSchema.safeParse(winner.inlineSettings);
  if (!parsed.success && !warnedUnparseableWakeOnLanLinks.has(winner.linkId)) {
    warnedUnparseableWakeOnLanLinks.add(winner.linkId);
    console.error('[featureConfigResolver] wake_on_lan link has unparseable settings; resolving as verified', {
      linkId: winner.linkId,
      configPolicyId: winner.sourcePolicyId,
      issue: parsed.error.issues[0]?.message,
    });
    captureException(
      new Error('wake_on_lan link has unparseable settings; resolving as verified'),
      undefined,
      { linkId: winner.linkId, configPolicyId: winner.sourcePolicyId },
    );
  }
  return {
    settings: parsed.success ? parsed.data : WAKE_ON_LAN_UNPARSEABLE_SETTINGS,
    linkId: winner.linkId,
    sourcePolicyId: winner.sourcePolicyId,
    assignedPolicyId: winner.assignedPolicyId,
  };
}

/**
 * The winning `wake_on_lan` link (with parsed settings) for many devices, a
 * fixed number of statements per chunk of 500. A device no link reaches, or
 * that does not exist, maps to null.
 */
export async function resolveWakeOnLanWinnersForDevices(
  deviceIds: readonly string[],
): Promise<Map<string, ResolvedWakeOnLanWinner | null>> {
  const winners = new Map<string, ResolvedWakeOnLanWinner | null>();
  const unique = Array.from(new Set(deviceIds));
  const CHUNK = 500;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunkWinners = await resolveFeatureLinkWinnerChunk('wake_on_lan', unique.slice(i, i + CHUNK), { groups: 'all' });
    for (const [deviceId, winner] of chunkWinners) winners.set(deviceId, winner ? parseWakeOnLanWinner(winner) : null);
  }
  return winners;
}

/** {@link resolveWakeOnLanWinnersForDevices}, settings only. */
export async function resolveWakeOnLanSettingsForDevices(
  deviceIds: readonly string[],
): Promise<Map<string, WakeOnLanInlineSettings | null>> {
  const settings = new Map<string, WakeOnLanInlineSettings | null>();
  for (const [deviceId, winner] of await resolveWakeOnLanWinnersForDevices(deviceIds)) {
    settings.set(deviceId, winner?.settings ?? null);
  }
  return settings;
}

/**
 * The heartbeat's per-device form. With the caller's loaded policy set it ranks
 * the set's candidates (no statement); without one it delegates to the batch
 * resolver, so both paths decide identically (the integration parity suite
 * pins that on real Postgres).
 */
export async function resolveWakeOnLanSettingsForDevice(
  deviceId: string,
  opts?: DevicePolicySetOpts,
): Promise<WakeOnLanInlineSettings | null> {
  const set = policySetFor(deviceId, opts);
  if (!set) return (await resolveWakeOnLanSettingsForDevices([deviceId])).get(deviceId) ?? null;
  const ranked = sortByHierarchy(
    candidatesWithLink(set, 'wake_on_lan', WAKE_ON_LAN_APPLICABILITY).map(({ candidate, link }) => ({
      assignmentLevel: candidate.level,
      assignmentPriority: candidate.priority,
      assignmentCreatedAt: candidate.assignmentCreatedAt,
      linkId: link.id,
      // The set does not carry the authoring policy of an inherited link; the
      // assigned policy only feeds the unparseable-settings log line here.
      sourcePolicyId: candidate.policyId,
      assignedPolicyId: candidate.policyId,
      inlineSettings: link.inlineSettings,
    })),
  );
  const winner = ranked[0];
  return winner ? parseWakeOnLanWinner(winner).settings : null;
}

/**
 * Device ids of every candidate device that holds one of these config-policy
 * assignments, expanded as an execution-gated feature expands them
 * ({@link resolveAssignmentDeviceIdsForCapability}): the generated software
 * policy installs a security agent. Used by the managed (security_agents)
 * dimension below, whose winner walk reads the same execution groups; the
 * customer software_policy path still inlines the same steps.
 */
async function resolveCandidateDeviceIdsForConfigPolicies(configPolicyIds: string[]): Promise<string[]> {
  if (configPolicyIds.length === 0) return [];
  const assignments = await db
    .select({
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
    })
    .from(configPolicyAssignments)
    .where(inArray(configPolicyAssignments.configPolicyId, configPolicyIds));

  const candidateDeviceIds = new Set<string>();
  const scan = createExecutionTargetScan();
  for (const assignment of assignments) {
    for (const id of await resolveAssignmentDeviceIdsForCapability(assignment.level, assignment.targetId, { scan })) {
      candidateDeviceIds.add(id);
    }
  }
  return Array.from(candidateDeviceIds);
}

/**
 * #6960: device set of a software policy GENERATED from a `security_agents`
 * link. It does not compete with customer `software_policy` links (neither
 * shadows the other): candidates are the effective assignments of the managed
 * link (the owning policy plus every child that inherits it), kept only where
 * that link wins the `security_agents` hierarchy walk for the device.
 */
async function resolveDeviceIdsForManagedSoftwarePolicy(managedByLinkId: string): Promise<string[]> {
  const holders = await db
    .select({ configPolicyId: configPolicyEffectiveFeatureLinks.configPolicyId })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active')
      )
    )
    .where(
      and(
        eq(configPolicyEffectiveFeatureLinks.featureType, 'security_agents'),
        eq(configPolicyEffectiveFeatureLinks.id, managedByLinkId)
      )
    );

  const candidates = await resolveCandidateDeviceIdsForConfigPolicies(holders.map((h) => h.configPolicyId));
  // Batched winner walk: a fixed number of queries per 500 candidates.
  const winners = await resolveSecurityAgentsLinksForDevices(candidates);
  return candidates.filter((deviceId) => winners.get(deviceId) === managedByLinkId);
}

/**
 * Batch resolver: finds all device IDs that should be governed by a given software policy
 * via config policy assignments. Used by the compliance worker.
 *
 * Steps:
 * 1. Find all config policies that link to this software policy
 * 2. Get all assignments for those config policies
 * 3. Resolve each assignment to device IDs based on level/targetId
 * 4. For each device, verify this software policy is the "winning" one
 *    (closest wins — if a device has a closer assignment linking to a different policy, exclude it)
 */
export async function resolveDeviceIdsForSoftwarePolicy(
  softwarePolicyId: string
): Promise<string[]> {
  return (await resolveSoftwarePolicyCoverage(softwarePolicyId)).appliesToDeviceIds;
}

/** Candidate devices of a software policy that another software policy wins. */
export interface SoftwarePolicyOverride {
  /** The winning software policy (null when the winning link names none). */
  softwarePolicyId: string | null;
  /** The config policy whose assignment won (the first seen for this winner). */
  configPolicyId: string;
  deviceCount: number;
}

export interface SoftwarePolicyCoverage {
  /** Devices that hold an assignment of a config policy linking this software policy. */
  candidateDeviceIds: string[];
  /** The subset this policy actually governs (what the compliance worker evaluates). */
  appliesToDeviceIds: string[];
  /** Candidates lost to another software policy, most devices first. */
  overriddenBy: SoftwarePolicyOverride[];
}

/**
 * #9635: {@link resolveDeviceIdsForSoftwarePolicy} plus WHY a candidate device
 * is not governed — the per-device winner from
 * {@link resolveSoftwarePolicyWinnerForDevice}, the same resolver the compliance
 * worker relies on. Powers the "applies to 0 devices / overridden by X"
 * indicator. `restrictToDeviceIds` narrows candidates (site-ceiling callers).
 */
export async function resolveSoftwarePolicyCoverage(
  softwarePolicyId: string,
  opts: { restrictToDeviceIds?: readonly string[] } = {},
): Promise<SoftwarePolicyCoverage> {
  const restrict = opts.restrictToDeviceIds ? new Set(opts.restrictToDeviceIds) : null;
  const narrow = (ids: string[]) => (restrict ? ids.filter((id) => restrict.has(id)) : ids);
  const empty: SoftwarePolicyCoverage = { candidateDeviceIds: [], appliesToDeviceIds: [], overriddenBy: [] };

  // #6960: a generated (managed) policy resolves through its own dimension and
  // ignores the software_policy winner entirely.
  const [owner] = await db
    .select({ managedByLinkId: softwarePolicies.managedByLinkId })
    .from(softwarePolicies)
    .where(eq(softwarePolicies.id, softwarePolicyId))
    .limit(1);
  if (owner?.managedByLinkId) {
    const ids = narrow(await resolveDeviceIdsForManagedSoftwarePolicy(owner.managedByLinkId));
    return { candidateDeviceIds: ids, appliesToDeviceIds: ids, overriddenBy: [] };
  }

  // 1. Find config policies linking to this software policy
  const links = await db
    .select({
      configPolicyId: configPolicyEffectiveFeatureLinks.configPolicyId,
    })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active')
      )
    )
    .where(
      and(
        eq(configPolicyEffectiveFeatureLinks.featureType, 'software_policy'),
        eq(configPolicyEffectiveFeatureLinks.featurePolicyId, softwarePolicyId)
      )
    );

  if (links.length === 0) return empty;

  const configPolicyIds = links.map((l) => l.configPolicyId);

  // 2. Get all assignments for those config policies
  const assignments = await db
    .select({
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
    })
    .from(configPolicyAssignments)
    .where(inArray(configPolicyAssignments.configPolicyId, configPolicyIds));

  if (assignments.length === 0) return empty;

  // 3. Resolve each assignment to device IDs. A software policy installs and
  // removes software: a group assignment reaches the devices the group
  // executes on (a reviewed group's admitted devices), and the winner below
  // reads the same execution groups, judged once for the pass (`scan`).
  const candidateDeviceIds = new Set<string>();
  const scan = createExecutionTargetScan();

  for (const assignment of assignments) {
    const assignedDeviceIds = await resolveAssignmentDeviceIdsForCapability(assignment.level, assignment.targetId, { scan });
    for (const id of assignedDeviceIds) {
      candidateDeviceIds.add(id);
    }
  }

  const candidates = narrow(Array.from(candidateDeviceIds));
  if (candidates.length === 0) return empty;

  // 4. Verify each candidate — the winning software policy must be this one.
  // A device is included only if its closest config policy points to this
  // software policy; otherwise record which policy won it.
  const verifiedDeviceIds: string[] = [];
  const overrides = new Map<string | null, SoftwarePolicyOverride>();

  const winners = await resolveSoftwarePolicyWinnersForDevices(candidates, { scan });
  for (const deviceId of candidates) {
    const winner = winners.get(deviceId) ?? null;
    if (winner?.featurePolicyId === softwarePolicyId) {
      verifiedDeviceIds.push(deviceId);
    } else if (winner) {
      const entry = overrides.get(winner.featurePolicyId);
      if (entry) entry.deviceCount += 1;
      else overrides.set(winner.featurePolicyId, { softwarePolicyId: winner.featurePolicyId, configPolicyId: winner.configPolicyId, deviceCount: 1 });
    }
  }

  return {
    candidateDeviceIds: candidates,
    appliesToDeviceIds: verifiedDeviceIds,
    overriddenBy: Array.from(overrides.values()).sort((a, b) => b.deviceCount - a.deviceCount),
  };
}

// ============================================
// Vulnerability scanning gate (BE-16 correlation)
// ============================================

/**
 * Resolve whether per-device vulnerability correlation is enabled for a device,
 * via the config-policy hierarchy ("closest wins"). Reads the winning
 * `vulnerability` feature link's `inlineSettings.enabled`.
 *
 * DEFAULT DISABLED: no `vulnerability` policy anywhere in the hierarchy → false,
 * and a closer assignment with `enabled:false` correctly overrides a broader
 * `enabled:true` (e.g. a device- or group-level opt-out under an org-wide opt-in).
 * Pattern B inline toggle — there is no normalized table; the flag lives in the
 * feature link's JSONB `inlineSettings`.
 */
export async function resolveVulnerabilityEnabledForDevice(deviceId: string): Promise<boolean> {
  const hierarchy = await loadDeviceHierarchy(deviceId);
  if (!hierarchy) return false;

  const targetConditions = buildTargetConditions(hierarchy);
  const roleOsConditions = buildRoleOsFilterConditions(hierarchy);

  // #2930 — the ownership predicate below admits partner-owned rows; #4673 W01
  // makes RLS agree, via the SELECT-only `*_partner_wide_select` branch keyed on
  // breeze_current_partner_id(). So this runs in the CALLER'S OWN context (W03
  // deleted the system-context escape). Self-tenanted by this device's own
  // hierarchy on top of RLS.
  const rows = await db
    .select({
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      assignmentLevel: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy)
      )
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'vulnerability')
      )
    )
    .where(and(sql`(${sql.join(targetConditions, sql` OR `)})`, ...roleOsConditions))
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt
    );

  if (rows.length === 0) return false;

  const winner = sortByHierarchy(rows)[0]!;
  const settings = winner.inlineSettings as { enabled?: unknown } | null;
  return settings?.enabled === true;
}

/**
 * Batch resolver: every device for which vulnerability correlation is enabled,
 * grouped by orgId. Drives the daily `vuln-correlate` job so correlation only
 * touches opted-in devices.
 *
 * Mirrors {@link resolveDeviceIdsForSoftwarePolicy}: gather candidate devices
 * from every active config policy that carries a `vulnerability` feature link,
 * then verify each candidate's WINNING vulnerability link is enabled (closest-
 * wins, so a device/group-level `enabled:false` suppresses a broader opt-in).
 * Returns an empty map when nothing is enabled.
 *
 * Run inside `withSystemDbAccessContext` (config-policy tables are RLS-scoped).
 */
export async function resolveAllVulnerabilityEnabledDevices(): Promise<Map<string, string[]>> {
  // 1. Active config policies that carry a vulnerability feature link.
  const links = await db
    .select({ configPolicyId: configPolicyEffectiveFeatureLinks.configPolicyId })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active')
      )
    )
    .where(eq(configPolicyEffectiveFeatureLinks.featureType, 'vulnerability'));

  if (links.length === 0) return new Map();

  const configPolicyIds = [...new Set(links.map((l) => l.configPolicyId))];

  // 2. Assignments for those policies → candidate device IDs.
  const assignments = await db
    .select({ level: configPolicyAssignments.level, targetId: configPolicyAssignments.targetId })
    .from(configPolicyAssignments)
    .where(inArray(configPolicyAssignments.configPolicyId, configPolicyIds));

  if (assignments.length === 0) return new Map();

  const candidateDeviceIds = new Set<string>();
  for (const assignment of assignments) {
    let ids: string[];
    switch (assignment.level) {
      case 'device':
        ids = [assignment.targetId];
        break;
      case 'device_group': {
        ids = (await storedDeviceIdsForGroups([assignment.targetId])).get(assignment.targetId) ?? [];
        break;
      }
      case 'site': {
        const rows = await db.select({ id: devices.id }).from(devices).where(and(eq(devices.siteId, assignment.targetId), eq(devices.isEphemeral, false)));
        ids = rows.map((r) => r.id);
        break;
      }
      case 'organization': {
        const rows = await db.select({ id: devices.id }).from(devices).where(and(eq(devices.orgId, assignment.targetId), eq(devices.isEphemeral, false)));
        ids = rows.map((r) => r.id);
        break;
      }
      case 'partner': {
        const orgs = await db
          .select({ id: organizations.id })
          .from(organizations)
          .where(and(eq(organizations.partnerId, assignment.targetId), ne(organizations.type, 'quick_support'), notHoldingOrgCondition()));
        if (orgs.length === 0) {
          ids = [];
          break;
        }
        const rows = await db
          .select({ id: devices.id })
          .from(devices)
          .where(and(inArray(devices.orgId, orgs.map((o) => o.id)), eq(devices.isEphemeral, false)));
        ids = rows.map((r) => r.id);
        break;
      }
      default:
        ids = [];
    }
    for (const id of ids) candidateDeviceIds.add(id);
  }

  if (candidateDeviceIds.size === 0) return new Map();

  // 3. Verify each candidate (closest-wins) — batched to bound parallel queries.
  const candidates = [...candidateDeviceIds];
  const enabledIds: string[] = [];
  const BATCH_SIZE = 50;
  for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
    const batch = candidates.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (deviceId) => ({
        deviceId,
        enabled: await resolveVulnerabilityEnabledForDevice(deviceId),
      }))
    );
    for (const { deviceId, enabled } of results) {
      if (enabled) enabledIds.push(deviceId);
    }
  }

  if (enabledIds.length === 0) return new Map();

  // 4. Group enabled devices by org.
  const orgRows = await db
    .select({ id: devices.id, orgId: devices.orgId })
    .from(devices)
    .where(inArray(devices.id, enabledIds));

  const byOrg = new Map<string, string[]>();
  for (const row of orgRows) {
    const list = byOrg.get(row.orgId) ?? [];
    list.push(row.id);
    byOrg.set(row.orgId, list);
  }
  return byOrg;
}

// ============================================
// Batch Scan Helpers (for workers)
// ============================================

export interface ScheduledAutomationWithTarget {
  automation: typeof configPolicyAutomations.$inferSelect;
  /** #13838 — one candidate per schedule trigger of the item (C10). */
  trigger: { key: string; cron: string | null; timezone: string };
  assignmentLevel: AutomationAssignmentLevel;
  assignmentTargetId: string;
  policyId: string;
  policyName: string;
}

/**
 * Scans all scheduled automations that are enabled and belong to active policies.
 * Used by the automation scheduler worker to find due cron-based automations.
 *
 * #13838 (C10) — one candidate per (automation, assignment, schedule trigger):
 * an item runs each schedule trigger in its list. A row is read when it has a
 * schedule trigger row, or has no trigger rows and its legacy columns name a
 * schedule (an item saved by code that writes no trigger rows reads as its
 * legacy single trigger, keyed by the item's own key).
 */
export async function scanScheduledAutomations(): Promise<ScheduledAutomationWithTarget[]> {
  const hasScheduleTrigger = sql`EXISTS (
    SELECT 1 FROM ${configPolicyAutomationTriggers} t
     WHERE t.automation_id = ${configPolicyAutomations.id} AND t.kind = 'schedule')`;
  const hasNoTriggerRows = sql`NOT EXISTS (
    SELECT 1 FROM ${configPolicyAutomationTriggers} t WHERE t.automation_id = ${configPolicyAutomations.id})`;
  const rows = await db
    .select({
      automation: configPolicyAutomations,
      assignmentLevel: configPolicyAssignments.level,
      assignmentTargetId: configPolicyAssignments.targetId,
      policyId: configurationPolicies.id,
      policyName: configurationPolicies.name,
    })
    .from(configPolicyAutomations)
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      eq(configPolicyAutomations.featureLinkId, configPolicyEffectiveFeatureLinks.id)
    )
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active')
      )
    )
    .innerJoin(
      configPolicyAssignments,
      eq(configPolicyAssignments.configPolicyId, configurationPolicies.id)
    )
    .where(
      and(
        or(hasScheduleTrigger, and(eq(configPolicyAutomations.triggerType, 'schedule'), hasNoTriggerRows)),
        eq(configPolicyAutomations.enabled, true),
        isNull(configPolicyAutomations.retiredAt)
      )
    )
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.targetId,
      asc(configPolicyAutomations.sortOrder)
    );

  const triggers = await loadItemTriggers(rows.map((row) => row.automation));
  return rows.flatMap((row) => (triggers.get(row.automation.id) ?? [])
    .flatMap((trigger) => (trigger.kind === 'schedule'
      ? [{ ...row, trigger: { key: trigger.id, cron: trigger.cron, timezone: trigger.timezone } }]
      : [])));
}

export interface ComplianceRuleWithTarget {
  complianceRule: typeof configPolicyComplianceRules.$inferSelect;
  assignmentLevel: string;
  assignmentTargetId: string;
  policyId: string;
  policyName: string;
  policyOrgId: string | null;
  policyPartnerId: string | null;
}

/**
 * Scans all active compliance rules with their assignment targets.
 * Used by the compliance checker worker to find rules that need evaluation.
 */
export async function scanDueComplianceChecks(): Promise<ComplianceRuleWithTarget[]> {
  const rows = await db
    .select({
      complianceRule: configPolicyComplianceRules,
      assignmentLevel: configPolicyAssignments.level,
      assignmentTargetId: configPolicyAssignments.targetId,
      policyId: configurationPolicies.id,
      policyName: configurationPolicies.name,
      policyOrgId: configurationPolicies.orgId,
      policyPartnerId: configurationPolicies.partnerId,
    })
    .from(configPolicyComplianceRules)
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      eq(configPolicyComplianceRules.featureLinkId, configPolicyEffectiveFeatureLinks.id)
    )
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active')
      )
    )
    .innerJoin(
      configPolicyAssignments,
      eq(configPolicyAssignments.configPolicyId, configurationPolicies.id)
    )
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.targetId,
      asc(configPolicyComplianceRules.sortOrder)
    );

  return rows;
}

// ============================================
// Backup: All Assigned Devices for an Org
// ============================================

export interface BackupAssignedDevice {
  deviceId: string;
  featureLinkId: string;
  /** Resolved storage destination (backup_configs id): explicit link
   *  destination → legacy featurePolicyId destination → org default. NULL
   *  when none resolves — job creation then skips the device LOUDLY (worker
   *  error log + policy-UI warning); it never creates a job row, because
   *  backup_jobs.config_id is NOT NULL. */
  configId: string | null;
  settings: typeof configPolicyBackupSettings.$inferSelect | null;
  inlineSettings: Record<string, unknown> | null;
  /** One spec per enabled profile selection; null for legacy custom links
   *  (dispatch falls back to the settings row's backupMode/targets). */
  selectionSpecs: BackupSelectionSpec[] | null;
  /** Set when the winning link points at a profile that could not be resolved
   *  into any usable selection (RLS-hidden, deleted, or malformed selections).
   *  Job creation MUST skip the device loudly: the legacy settings row on a
   *  profile link carries no paths, so falling through would back up nothing. */
  selectionError: string | null;
  resolvedTimezone: string;
}

// ── Backup profile fan-out (spec 2026-07-13) ─────────────────────────────────

export type BackupSelectionSpec = {
  backupMode: 'file' | 'hyperv' | 'mssql' | 'system_image';
  targets: Record<string, unknown>;
};

/**
 * Maps a backup profile's `selections` jsonb to per-mode job specs, in
 * fan-out order (must stay in sync with `enabledBackupSelections` in
 * @breeze/shared). Returns null when nothing usable is enabled.
 *
 * A caller holding a backupProfileId MUST treat null as a BROKEN link and skip
 * the device loudly — never fall through to the legacy settings row, which for
 * a profile link carries no paths and would dispatch a backup that reports
 * success while protecting nothing.
 *
 * Keys match backup_mode_enum by design (see backupProfileSelectionsSchema).
 */
export function backupSelectionSpecs(
  selections: unknown,
  context?: {
    profileId?: string | null;
    hypervStagingDir?: string;
    /**
     * "Skip application caches" from the winning policy link (#14580). Only an
     * explicit false is carried onto the file spec; absent means on, which is
     * also how the dispatch worker reads a job created before the setting.
     */
    skipAppCaches?: boolean;
  }
): BackupSelectionSpec[] | null {
  if (!selections || typeof selections !== 'object' || Array.isArray(selections)) return null;
  const s = selections as Record<string, Record<string, unknown> | undefined>;
  const specs: BackupSelectionSpec[] = [];
  if (s.file?.enabled === true) {
    const paths = Array.isArray(s.file.paths)
      ? s.file.paths.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
      : [];
    // An enabled file selection with no paths dispatches an empty backup that
    // completes green. `volumes` is rejected at the validator until job
    // creation can expand it into paths (spec phase 3), so this only fires on
    // pre-validator or hand-forged rows: drop the selection, never protect
    // nothing silently.
    if (paths.length === 0) {
      console.error(
        `[BackupResolver] Profile ${context?.profileId ?? '(unknown)'} has an enabled file selection with no paths — dropping it (drive/volume selection is not honored yet)`
      );
    } else {
      specs.push({
        backupMode: 'file',
        targets: {
          paths,
          excludes: Array.isArray(s.file.excludes) ? s.file.excludes : [],
          ...(context?.skipAppCaches === false ? { skipAppCaches: false } : {}),
        },
      });
    }
  }
  if (s.system_image?.enabled === true) {
    specs.push({
      backupMode: 'system_image',
      targets: {
        includeSystemState: s.system_image.includeSystemState !== false,
        // #5493: wholeMachine tells resolveBackupTargets to walk the device's
        // OS root alongside layout.json + system state, so the fan-out
        // produces one snapshot instead of a files-only + files-less pair.
        wholeMachine: s.system_image.wholeMachine === true,
        excludes: Array.isArray(s.system_image.excludes) ? s.system_image.excludes : [],
      },
    });
  }
  if (s.mssql?.enabled === true) {
    specs.push({
      backupMode: 'mssql',
      targets: {
        backupType: typeof s.mssql.backupType === 'string' ? s.mssql.backupType : 'full',
        excludeDatabases: Array.isArray(s.mssql.excludeDatabases) ? s.mssql.excludeDatabases : [],
      },
    });
  }
  if (s.hyperv?.enabled === true) {
    specs.push({
      backupMode: 'hyperv',
      targets: {
        consistencyType:
          typeof s.hyperv.consistencyType === 'string' ? s.hyperv.consistencyType : 'application',
        excludeVms: Array.isArray(s.hyperv.excludeVms) ? s.hyperv.excludeVms : [],
        // Backup method (#13125 W07a): read through hypervMethodFromResolvedConfig
        // and dispatched only where the rollout flag allows the device's org.
        ...hypervMethodFromTargets(s.hyperv),
        // The staging location is set on the policy link, not the profile
        // (#13125 W03): the caller passes the winning link's value.
        ...(context?.hypervStagingDir ? { stagingDir: context.hypervStagingDir } : {}),
      },
    });
  }
  return specs.length > 0 ? specs : null;
}

/**
 * The Hyper-V staging location a resolved backup settings row sets (#13125
 * W03), stored as `targets.stagingDir`. Re-validated on the way out so a value
 * written before validation existed, or by hand, never reaches an agent: an
 * invalid one is dropped with a warning naming the feature link, and the agent
 * then stages where agent.yaml or its default says.
 */
export function hypervStagingDirFromSettings(
  settings: { targets: unknown; featureLinkId?: string | null } | null | undefined
): string | undefined {
  const targets = settings?.targets;
  if (!targets || typeof targets !== 'object' || Array.isArray(targets)) return undefined;
  const raw = (targets as Record<string, unknown>).stagingDir;
  if (raw === undefined || raw === null) return undefined;
  const parsed = hypervStagingDirSchema.safeParse(raw);
  if (!parsed.success) {
    console.warn(
      `[BackupResolver] Feature link ${settings?.featureLinkId ?? '(unknown)'} stores an invalid Hyper-V staging location; ignoring it`
    );
    return undefined;
  }
  return parsed.data;
}

/**
 * Effective backup modes for a resolved entry — a profile's enabled
 * selections, or the legacy settings row's single backupMode. Mode-filtered
 * readers (currently the Hyper-V and MSSQL views) must use this instead of
 * `settings.backupMode === X`, which is blind to profiles. SLA and readiness
 * consume the resolver but are mode-agnostic today.
 */
export function effectiveBackupModes(entry: {
  selectionSpecs: BackupSelectionSpec[] | null;
  settings: { backupMode: string } | null;
  selectionError?: string | null;
}): string[] {
  // A broken profile link protects nothing — don't report the legacy row's
  // stale mode as if it were live.
  if (entry.selectionError) return [];
  if (entry.selectionSpecs) return entry.selectionSpecs.map((spec) => spec.backupMode);
  return entry.settings ? [entry.settings.backupMode] : [];
}

/** The org's default backup destination (active), or null. */
export async function resolveOrgDefaultBackupConfigId(orgId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: backupConfigs.id })
    .from(backupConfigs)
    .where(
      and(
        eq(backupConfigs.orgId, orgId),
        eq(backupConfigs.isDefault, true),
        eq(backupConfigs.isActive, true)
      )
    )
    .limit(1);
  return row?.id ?? null;
}

export type ResolvedBackupProtection = {
  legalHold: boolean;
  legalHoldReason: string | null;
  immutabilityMode: 'application' | 'provider' | null;
  immutableDays: number | null;
  sourceFeatureLinkIds: string[];
};

function parseBackupRetentionObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function getRetentionLegalHoldReason(retention: Record<string, unknown> | null): string | null {
  if (!retention) return null;
  const reason = retention.legalHoldReason;
  return typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : null;
}

function getRetentionImmutabilityMode(retention: Record<string, unknown> | null): 'application' | 'provider' | null {
  if (!retention) return null;
  return retention.immutabilityMode === 'application' || retention.immutabilityMode === 'provider'
    ? retention.immutabilityMode
    : null;
}

function getRetentionImmutableDays(retention: Record<string, unknown> | null): number | null {
  if (!retention) return null;
  const value = retention.immutableDays;
  return typeof value === 'number' && value > 0 ? value : null;
}

/**
 * The device rows a backup policy is allowed to target (#3968).
 *
 * `decommissioned` is this schema's soft delete — `DELETE /devices/:id` only
 * flips `status`, so the row (and every backup assignment reaching it) survives
 * indefinitely — and an ephemeral device is a Quick Support session box the
 * reaper purges a few hours after the session ends. Neither can ever complete a
 * backup, so fanning out to them buys a guaranteed-failing `backup_jobs` row per
 * schedule tick, forever, plus a `recovery_readiness` row scoring 0 that pins
 * the low-readiness alert.
 *
 * Built as ONE predicate every branch of the fan-out switch reuses: the bug this
 * fixes was five independent WHERE clauses of which zero carried the exclusion,
 * and a sixth branch written later must not be able to miss it. Same pair used
 * by `GET /metrics/`, `readFleetGauges`, and the fleet workers.
 *
 * A function rather than a module constant so the `sql` template is built at
 * call time — module-level evaluation would run inside every suite that mocks
 * `drizzle-orm` at import.
 */
function backupTargetableDeviceCondition(): SQL {
  // Never a device parked in its partner's holding org.
  return sql`${devices.status} <> 'decommissioned' AND ${devices.isEphemeral} = false AND ${notParkedDeviceCondition()}`;
}

/**
 * Finds ALL devices with backup config policy assignments for an org.
 * Used by the backup scheduler (to know which devices to back up) and the run-all endpoint.
 *
 * Steps:
 * 1. Query all active backup feature links for the org
 * 2. For each, resolve assignment targets to device IDs
 * 3. Deduplicate: first (highest priority) assignment wins per device
 */
export async function resolveAllBackupAssignedDevices(
  orgId: string
): Promise<BackupAssignedDevice[]> {
  // Partner-wide policies (org_id NULL) cover this org when owned by its
  // partner — never filter on org equality alone (that silently no-ops on
  // partner-wide rows; see the partner-wide-first playbook).
  const [org] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  const orgPartnerId = org?.partnerId ?? null;
  const ownershipCondition = orgPartnerId
    ? sql`(${configurationPolicies.orgId} = ${orgId} OR (${configurationPolicies.orgId} IS NULL AND ${configurationPolicies.partnerId} = ${orgPartnerId}))`
    : sql`${configurationPolicies.orgId} = ${orgId}`;

  // 1. Load all active backup feature links + settings + assignments for this org
  // LEFT JOIN backup settings so devices are still found even when the
  // normalized settings row is missing (e.g. feature link predates migration).
  // Runs in the caller's own context (#4673 W03): partner-wide policies and
  // profiles (org_id NULL) are legible through the `*_partner_wide_select`
  // branches on configuration_policies / config_policy_* / backup_profiles, and
  // the query is self-tenanted by ownershipCondition on top of that.
  const rows = await db
    .select({
      backupSettings: configPolicyBackupSettings,
      featureLinkId: configPolicyEffectiveFeatureLinks.id,
      featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      profileSelections: backupProfiles.selections,
      assignmentLevel: configPolicyAssignments.level,
      assignmentTargetId: configPolicyAssignments.targetId,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
      // #6001: role/OS targeting, applied per expanded device below. The
      // per-device resolver enforces the same two columns in SQL
      // (buildRoleOsFilterConditions); this one cannot, because it expands one
      // assignment to many devices with different roles and OSes.
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
    })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        ownershipCondition
      )
    )
    .innerJoin(
      configPolicyAssignments,
      eq(configPolicyAssignments.configPolicyId, configurationPolicies.id)
    )
    .leftJoin(
      configPolicyBackupSettings,
      eq(configPolicyBackupSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id)
    )
    // Deliberately NOT filtered on backupProfiles.isActive: deactivating a
    // profile removes it from the pickers (the list API hides inactive rows)
    // but must NOT silently stop backups on policies that already link it —
    // that would be a data-protection change disguised as a UI toggle. The
    // profile editor's helper text states this contract. To stop backups,
    // unlink the profile or deactivate the policy.
    .leftJoin(
      backupProfiles,
      eq(backupProfiles.id, configPolicyBackupSettings.backupProfileId)
    )
    .where(eq(configPolicyEffectiveFeatureLinks.featureType, 'backup'));

  if (rows.length === 0) return [];

  // Org default destination, resolved once per call (used by profile links
  // without an explicit destination and by partner-wide links).
  const orgDefaultConfigId = await resolveOrgDefaultBackupConfigId(orgId);

  // Sort by hierarchy priority (device > group > site > org > partner)
  const sorted = sortByHierarchy(rows);

  // 2. Resolve each assignment to device IDs and collect results
  // Track which devices we've already seen — first (highest priority) wins
  const seen = new Map<string, BackupAssignedDevice>();

  // EVERY branch of the switch below must ALSO exclude decommissioned and
  // ephemeral rows — see `backupTargetableDeviceCondition`. Bound once and
  // reused because the bug was that all five branches independently forgot it
  // (#3968); a sixth branch should have to reach for this same name.
  const targetableDevice = backupTargetableDeviceCondition();

  for (const row of sorted) {
    // Candidates carry role/os so the role/OS filter can be applied per device
    // (#6001). Selecting the two columns here costs nothing — the branch
    // queries already read the `devices` row.
    let candidates: { id: string; deviceRole: string | null; osType: string | null }[];

    // EVERY branch must re-tenant to `orgId`. A partner-wide policy is visible
    // to every org under the partner, so its assignment can name a target in a
    // DIFFERENT org (e.g. an org-level assignment to org B, resolved here for
    // org A). Returning that target's devices would attribute org B's devices
    // to org A — and since a partner-wide link pins no destination, the worker
    // would back them up into org A's storage bucket and file the backup_jobs
    // rows under org A. The worker runs in a system context, so RLS is NOT a
    // backstop here: this function must tenant itself.
    switch (row.assignmentLevel) {
      case 'device': {
        const [device] = await db
          .select({ id: devices.id, deviceRole: devices.deviceRole, osType: devices.osType })
          .from(devices)
          .where(
            and(
              eq(devices.id, row.assignmentTargetId),
              eq(devices.orgId, orgId),
              targetableDevice
            )
          )
          .limit(1);
        candidates = device ? [device] : [];
        break;
      }
      case 'device_group': {
        // The group's stored members (shared member reader), then re-tenanted
        // to `orgId` and narrowed to targetable devices like every branch.
        const memberIds = (await storedDeviceIdsForGroups([row.assignmentTargetId])).get(row.assignmentTargetId) ?? [];
        candidates = memberIds.length === 0
          ? []
          : await db
            .select({ id: devices.id, deviceRole: devices.deviceRole, osType: devices.osType })
            .from(devices)
            .where(
              and(
                sql`${devices.id} = ANY(${sql.param(memberIds)}::uuid[])`,
                eq(devices.orgId, orgId),
                targetableDevice
              )
            );
        break;
      }
      case 'site': {
        candidates = await db
          .select({ id: devices.id, deviceRole: devices.deviceRole, osType: devices.osType })
          .from(devices)
          .where(
            and(
              eq(devices.siteId, row.assignmentTargetId),
              eq(devices.orgId, orgId),
              targetableDevice
            )
          );
        break;
      }
      case 'organization': {
        // An org-level assignment contributes devices ONLY to the org it names.
        if (row.assignmentTargetId !== orgId) {
          candidates = [];
          break;
        }
        candidates = await db
          .select({ id: devices.id, deviceRole: devices.deviceRole, osType: devices.osType })
          .from(devices)
          .where(and(eq(devices.orgId, orgId), targetableDevice));
        break;
      }
      case 'partner': {
        candidates = await db
          .select({ id: devices.id, deviceRole: devices.deviceRole, osType: devices.osType })
          .from(devices)
          .innerJoin(organizations, eq(devices.orgId, organizations.id))
          .where(
            and(
              eq(organizations.partnerId, row.assignmentTargetId),
              eq(devices.orgId, orgId),
              targetableDevice
            )
          );
        break;
      }
      default:
        candidates = [];
    }

    // #6001: role/OS targeting, applied with the SAME predicate the per-device
    // resolver enforces in SQL (`matchesRoleOsFilter` mirrors
    // `buildRoleOsFilterConditions`). Without it this resolver's candidate set
    // was a strict SUPERSET of the manual one, so an assignment the device page
    // excludes could outrank — and silently replace — the one it picks. Both
    // are first-wins-by-hierarchy, so the two entry points then dispatched
    // different links for the same device: manual backups succeeded while the
    // nightly sweep shipped a pathless one.
    //
    // Filtering HERE (before `seen`) and not after is what makes the two agree:
    // an excluded device must leave the slot open for the next assignment down
    // the hierarchy, exactly as the manual resolver's WHERE clause does.
    const deviceIds = candidates
      .filter((device) => matchesRoleOsFilter(row, device))
      .map((device) => device.id);

    // First assignment wins per device (sorted is already highest-priority-first)
    const profileId = row.backupSettings?.backupProfileId ?? null;
    const selectionSpecs = profileId
      ? backupSelectionSpecs(row.profileSelections, {
          profileId,
          hypervStagingDir: hypervStagingDirFromSettings(row.backupSettings),
          skipAppCaches: skipsAppCaches(row.backupSettings?.targets),
        })
      : null;
    // Broken profile link: keep the device in `seen` (the winning policy still
    // governs it — a lower-priority policy must not silently take over) but
    // carry the error so job creation skips it loudly.
    const selectionError =
      profileId && !selectionSpecs
        ? `Backup profile ${profileId} could not be resolved into any data source`
        : null;
    const legacyDestination = profileId ? null : row.featurePolicyId;
    const configId =
      row.backupSettings?.destinationConfigId ?? legacyDestination ?? orgDefaultConfigId;
    for (const deviceId of deviceIds) {
      if (!seen.has(deviceId)) {
        seen.set(deviceId, {
          deviceId,
          featureLinkId: row.featureLinkId,
          configId,
          settings: row.backupSettings,
          inlineSettings: row.inlineSettings as Record<string, unknown> | null,
          selectionSpecs,
          selectionError,
          resolvedTimezone: 'UTC',
        });
      }
    }
  }

  // Timezones resolved with ONE partner-axis escape for the whole batch (#2822).
  //
  // `resolveDeviceTimezone` takes an escape of its own, and each escape is a
  // real `baseDb.transaction` on its own pooled connection. Called per device
  // inside a bare `Promise.all` that is N SIMULTANEOUS connection acquires, on
  // top of the caller's own held request transaction. This resolver runs on
  // org-scoped REQUEST routes (routes/backup/{jobs,dashboard,hyperv,mssql}.ts,
  // routes/backup/readinessCalculator.ts) where the skip-when-system branch does
  // NOT fire, so an org with a few dozen backup-assigned devices loading the
  // backup dashboard would exhaust the 25-connection pool — and postgres-js has
  // no acquire timeout, so it hangs rather than erroring (#1105 class).
  //
  // Every device here belongs to `orgId`, so they all share ONE partner and one
  // partner timezone. Resolving it once and passing it down means the batch
  // costs a single escape AND avoids N redundant identical `partners` reads
  // serialized inside a held transaction (which would trip the
  // DB_CONTEXT_HELD_WARN_MS tripwire on large orgs). Device expansion above
  // already happened in the caller's context, so RLS still decided which devices
  // are in `seen`, and the one bulk site/org read stays caller-scoped.
  const entries = Array.from(seen.values());
  if (entries.length === 0) return [];

  const partnerTz = await resolvePartnerTimezoneForOrg(orgId);
  const timezones = await resolveDeviceTimezones(entries.map((entry) => entry.deviceId), partnerTz);

  return entries.map((entry) => ({ ...entry, resolvedTimezone: timezones.get(entry.deviceId)! }));
}

export async function resolveBackupProtectionForDevice(
  deviceId: string
): Promise<ResolvedBackupProtection | null> {
  const hierarchy = await loadDeviceHierarchy(deviceId);
  if (!hierarchy) return null;

  const targetConditions = buildTargetConditions(hierarchy);
  const roleOsConditions = buildRoleOsFilterConditions(hierarchy);

  // #2930 — the ownership predicate below admits partner-owned rows; #4673 W01
  // makes RLS agree, via the SELECT-only `*_partner_wide_select` branch keyed on
  // breeze_current_partner_id(). So this runs in the CALLER'S OWN context (W03
  // deleted the system-context escape). Self-tenanted by this device's own
  // hierarchy on top of RLS.
  // The leftJoin to configPolicyBackupSettings is RLS-chained to
  // configuration_policies (same feature-link id); it resolves here because
  // config_policy_backup_settings carries its own partner-wide SELECT branch.
  const rows = await db
    .select({
      featureLinkId: configPolicyEffectiveFeatureLinks.id,
      retention: configPolicyBackupSettings.retention,
      assignmentLevel: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy)
      )
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'backup')
      )
    )
    .leftJoin(
      configPolicyBackupSettings,
      eq(configPolicyBackupSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id)
    )
    .where(and(sql`(${sql.join(targetConditions, sql` OR `)})`, ...roleOsConditions))
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt
    );

  if (rows.length === 0) return null;

  const sorted = sortByHierarchy(rows);
  const legalHoldRows = sorted.filter((row) => parseBackupRetentionObject(row.retention)?.legalHold === true);
  const legalHoldReason = legalHoldRows
    .map((row) => getRetentionLegalHoldReason(parseBackupRetentionObject(row.retention)))
    .find((reason) => reason !== null) ?? null;

  const immutabilityRows = sorted
    .map((row) => {
      const retention = parseBackupRetentionObject(row.retention);
      return {
        featureLinkId: row.featureLinkId,
        mode: getRetentionImmutabilityMode(retention),
        immutableDays: getRetentionImmutableDays(retention),
      };
    })
    .filter((row): row is { featureLinkId: string; mode: 'application' | 'provider'; immutableDays: number } =>
      row.mode !== null && row.immutableDays !== null
    );

  const maxImmutableDays = immutabilityRows.reduce<number | null>(
    (current, row) => current === null ? row.immutableDays : Math.max(current, row.immutableDays),
    null,
  );

  const maxDurationRows = maxImmutableDays === null
    ? []
    : immutabilityRows.filter((row) => row.immutableDays === maxImmutableDays);

  const immutabilityMode =
    maxDurationRows.some((row) => row.mode === 'provider')
      ? 'provider'
      : maxDurationRows.some((row) => row.mode === 'application')
        ? 'application'
        : null;

  return {
    legalHold: legalHoldRows.length > 0,
    legalHoldReason,
    immutabilityMode,
    immutableDays: maxImmutableDays,
    sourceFeatureLinkIds: Array.from(new Set([
      ...legalHoldRows.map((row) => row.featureLinkId),
      ...maxDurationRows.map((row) => row.featureLinkId),
    ])),
  };
}

/**
 * The devices among `deviceIds` that a configuration-policy backup legal hold
 * covers: for each device, exactly `resolveBackupProtectionForDevice(id)?.legalHold`
 * (any effective assignment whose backup settings set the hold), but from a
 * fixed number of statements per chunk of 500 devices instead of a handful per
 * device. Same applicability as that resolver: the policy is owned by the
 * device's org or partner-wide for its partner, the assignment targets the
 * device, one of its groups, its site, its org or its partner, and the
 * role/OS filters match; a device in an unassigned-pool org gets nothing
 * partner-wide. A device that does not exist is not held. Runs in the
 * caller's context.
 */
export async function resolveBackupLegalHeldDeviceIds(deviceIds: readonly string[]): Promise<Set<string>> {
  const held = new Set<string>();
  const unique = Array.from(new Set(deviceIds));
  const CHUNK = 500;
  for (let i = 0; i < unique.length; i += CHUNK) {
    for (const id of await resolveBackupLegalHeldChunk(unique.slice(i, i + CHUNK))) held.add(id);
  }
  return held;
}

async function resolveBackupLegalHeldChunk(deviceIds: string[]): Promise<string[]> {
  if (deviceIds.length === 0) return [];
  const deviceRows = await db
    .select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId, deviceRole: devices.deviceRole, osType: devices.osType })
    .from(devices)
    .where(inArray(devices.id, deviceIds));
  if (deviceRows.length === 0) return [];

  const orgIds = Array.from(new Set(deviceRows.map((d) => d.orgId)));
  const orgRows = await db
    .select({ id: organizations.id, partnerId: organizations.partnerId, type: organizations.type })
    .from(organizations)
    .where(inArray(organizations.id, orgIds));
  const partnerByOrg = new Map<string, string | null>(
    orgRows.map((org) => [org.id, isUnassignedPoolOrgType(org.type) ? null : org.partnerId ?? null] as const),
  );
  const partnerIds = Array.from(new Set(Array.from(partnerByOrg.values()).filter((p): p is string => !!p)));
  const ownership = partnerIds.length > 0
    ? or(
      inArray(configurationPolicies.orgId, orgIds),
      and(isNull(configurationPolicies.orgId), inArray(configurationPolicies.partnerId, partnerIds)),
    )
    : inArray(configurationPolicies.orgId, orgIds);

  // Every stored group of the page's devices, unjudged, from the shared member reader.
  const storedGroups = await storedGroupIdsForDevices(deviceRows.map((d) => d.id));
  const groupsByDevice = new Map<string, Set<string>>(
    [...storedGroups].map(([deviceId, groupIds]) => [deviceId, new Set(groupIds)] as const),
  );

  // Only assignments that could hold a device of this batch: the hold set in
  // the stored settings, and a target among the batch's devices, groups,
  // sites, orgs and partners. Ownership and the role/OS filters are judged per
  // device below.
  const groupIds = Array.from(new Set([...storedGroups.values()].flat()));
  const siteIds = Array.from(new Set(deviceRows.map((d) => d.siteId)));
  const targetsFor = (level: 'device' | 'device_group' | 'site' | 'organization' | 'partner', ids: string[]) =>
    ids.length > 0
      ? [and(eq(configPolicyAssignments.level, level), inArray(configPolicyAssignments.targetId, ids))]
      : [];
  const targetMatch = or(
    ...targetsFor('device', deviceRows.map((d) => d.id)),
    ...targetsFor('device_group', groupIds),
    ...targetsFor('site', siteIds),
    ...targetsFor('organization', orgIds),
    ...targetsFor('partner', partnerIds),
  );

  const candidates = await db
    .select({
      retention: configPolicyBackupSettings.retention,
      policyOrgId: configurationPolicies.orgId,
      policyPartnerId: configurationPolicies.partnerId,
      assignmentLevel: configPolicyAssignments.level,
      assignmentTargetId: configPolicyAssignments.targetId,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        ownership,
      ),
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'backup'),
      ),
    )
    .innerJoin(
      configPolicyBackupSettings,
      eq(configPolicyBackupSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id),
    )
    // Same test as parseBackupRetentionObject(retention)?.legalHold === true.
    .where(and(sql`${configPolicyBackupSettings.retention} -> 'legalHold' = 'true'::jsonb`, targetMatch));
  if (candidates.length === 0) return [];

  return deviceRows
    .filter((device) => {
      const partnerId = partnerByOrg.get(device.orgId) ?? null;
      const groups = groupsByDevice.get(device.id);
      return candidates.some((row) => {
        const owned = row.policyOrgId === device.orgId
          || (row.policyOrgId === null && partnerId !== null && row.policyPartnerId === partnerId);
        if (!owned) return false;
        const targeted =
          (row.assignmentLevel === 'device' && row.assignmentTargetId === device.id)
          || (row.assignmentLevel === 'device_group' && (groups?.has(row.assignmentTargetId) ?? false))
          || (row.assignmentLevel === 'site' && row.assignmentTargetId === device.siteId)
          || (row.assignmentLevel === 'organization' && row.assignmentTargetId === device.orgId)
          || (row.assignmentLevel === 'partner' && partnerId !== null && row.assignmentTargetId === partnerId);
        return targeted && matchesRoleOsFilter(row, device);
      });
    })
    .map((device) => device.id);
}

// ============================================
// Maintenance Window Helper
// ============================================

export interface MaintenanceWindowStatus {
  active: boolean;
  suppressAlerts: boolean;
  suppressPatching: boolean;
  suppressAutomations: boolean;
  suppressScripts: boolean;
  rebootIfPending: boolean;
  /**
   * When the active window closes, as a real instant. Null whenever the window
   * is not active. #3207 uses it as the ceiling on a reboot deadline: a user
   * may not postpone a maintenance-window reboot past the end of the window.
   */
  windowEndsAt: Date | null;
}

// The maintenance windowStart grammar lives in @breeze/shared so the write-time
// gate (maintenanceInlineSettingsSchema, #6312) and this evaluator cannot drift
// apart about what a stored value means. `migrateToConfigPolicies` writes a
// `toISOString()` (offset-bearing) value for migrated `once` windows, which is
// why the offset form stays legal for `once` and only recurring rejects it.
const TIME_OF_DAY_PATTERN = MAINTENANCE_TIME_OF_DAY_PATTERN;
const DATETIME_TIME_PATTERN = MAINTENANCE_DATETIME_TIME_PATTERN;
const EXPLICIT_UTC_OFFSET_PATTERN = MAINTENANCE_EXPLICIT_UTC_OFFSET_PATTERN;

/** The anchor recurring windows used before issue #4224, and the fallback still. */
const MIDNIGHT_ANCHOR = { hours: 0, minutes: 0 } as const;

/**
 * Reads the time-of-day anchor for a recurring maintenance window out of
 * `config_policy_maintenance_settings.window_start`.
 *
 * That column is recurrence-discriminated: for `once` it holds a full
 * ISO-8601 local datetime, and for `daily`/`weekly`/`monthly` it holds an
 * "HH:MM" time of day. A *naive* datetime is accepted for the recurring
 * cadences too, using only its time component, so a policy switched from
 * `once` keeps a sensible anchor instead of jumping to midnight.
 *
 * A datetime carrying `Z` or a numeric offset is rejected rather than read
 * digit-for-digit: it names an instant, and treating its UTC hour as local
 * wall-clock time would shift the window by the zone's offset invisibly.
 *
 * Returns `'invalid'` for a value that parses as none of these — the caller
 * warns and falls back to midnight rather than treating the window as never
 * open.
 */
export function parseRecurringWindowAnchor(
  rawWindowStart: string | null
): { hours: number; minutes: number } | 'invalid' {
  const value = (rawWindowStart ?? '').trim();
  // Absent is not a defect: every pre-#4224 recurring row has window_start
  // NULL and must keep the midnight schedule it has been running on.
  if (value === '') return MIDNIGHT_ANCHOR;
  if (EXPLICIT_UTC_OFFSET_PATTERN.test(value)) return 'invalid';

  const match = TIME_OF_DAY_PATTERN.exec(value) ?? DATETIME_TIME_PATTERN.exec(value);
  if (!match) return 'invalid';

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return 'invalid';
  return { hours, minutes };
}

/**
 * Determines whether a maintenance window is currently active based on
 * the recurrence pattern, duration, and timezone.
 *
 * Recurrence values (all times in the configured timezone):
 *   - 'once'    — window starts at the `windowStart` datetime
 *   - 'daily'   — window starts every day at the `windowStart` time of day
 *   - 'weekly'  — window starts every `dayOfWeek` (default Sunday) at the `windowStart` time of day
 *   - 'monthly' — window starts on day `dayOfMonth` (default the 1st; the last day of a
 *                 shorter month) of each month at the `windowStart` time of day
 *
 * Recurring cadences fall back to 00:00 when no `windowStart` is stored, which
 * is what every recurring window did before issue #4224.
 *
 * The window lasts for `durationHours` from the start time. Because the start
 * time may sit late in its period, the evaluated occurrence is the most recent
 * one at or before `now` — a 23:00 daily window is still open at 00:30 the
 * next morning.
 */
/**
 * The wall clock in `tz` at `instant`, rendered as a Date whose LOCAL fields
 * carry the wall-clock digits ("wall clock rendered as a Date"). Not a real
 * instant — only comparisons and differences between values built this way
 * are meaningful. Shared by `isInMaintenanceWindow` and the next-occurrence
 * projector (`maintenanceWindowProjection.ts`, AI patch agent W04 #5750) so
 * the two can never disagree about what time it is in the window's zone.
 */
export function maintenanceWallClock(instant: Date, timezone: string | null | undefined): Date {
  const tz = timezone || 'UTC';
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(instant);
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
    // UTC field space, deliberately: a wall-clock Date built with the local
    // constructor (`new Date('YYYY-MM-DDTHH:mm:ss')`) is parsed in the
    // SERVER's zone, so on a server whose own zone has a DST gap that day
    // (a Denver dev box on the US spring-forward Sunday) a 02:00 UTC window
    // silently became 03:00. Every consumer reads these values back with the
    // UTC getters, so the server's zone never enters the arithmetic.
    return new Date(Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')));
  } catch (err) {
    console.warn(`[FeatureConfigResolver] Invalid timezone "${timezone}", falling back to UTC:`, err);
    return instant;
  }
}

/**
 * A `once` window's `windowStart` as a wall-clock Date in the
 * `maintenanceWallClock` space. A naive datetime is read digit-for-digit as
 * wall time in the window's zone; a value carrying `Z`/an offset names an
 * instant and is rendered into the zone first.
 */
function onceWindowStartWallClock(rawWindowStart: string, timezone: string | null | undefined): Date | null {
  const value = rawWindowStart.trim();
  if (value === '') return null;
  if (EXPLICIT_UTC_OFFSET_PATTERN.test(value)) {
    const instant = new Date(value);
    return Number.isNaN(instant.getTime()) ? null : maintenanceWallClock(instant, timezone);
  }
  const wall = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(wall.getTime()) ? null : wall;
}

/**
 * The start of the maintenance occurrence that governs `localNow` — the most
 * recent occurrence at or before it for a recurring window (so a 23:00 daily
 * window is still that day's occurrence at 00:30), or the fixed start for a
 * `once` window (which may be in the future). Both arguments and the result
 * live in the wall-clock space of `maintenanceWallClock`. `null` when the
 * settings describe no window at all (a `once` window with no/invalid start,
 * or an unknown recurrence). This is THE recurrence arithmetic: the W04
 * projector advances from this value rather than re-deriving the cadence.
 */
/**
 * The settings fields the recurrence arithmetic reads. The #9574 day fields
 * are optional: every stored row carries them (NOT NULL), but settings
 * assembled from an older inline-settings blob may not, and absent means the
 * pre-#9574 day (Sunday / the 1st).
 */
export type MaintenanceRecurrenceSettings = Pick<
  typeof configPolicyMaintenanceSettings.$inferSelect,
  'recurrence' | 'windowStart' | 'timezone'
> & {
  dayOfWeek?: string | null;
  dayOfMonth?: number | null;
};

/**
 * The configured weekday as a `getUTCDay()` index (0 = Sunday). Absent — a
 * settings object assembled before #9574 — is Sunday, the day weekly windows
 * were pinned to. A present-but-unknown value cannot be written (shared schema
 * + DB CHECK), so it warns and also falls back to Sunday rather than never
 * opening.
 */
export function maintenanceWeekdayIndex(dayOfWeek: string | null | undefined): number {
  if (dayOfWeek === null || dayOfWeek === undefined) return 0;
  const index = (MAINTENANCE_DAYS_OF_WEEK as readonly string[]).indexOf(dayOfWeek);
  if (index === -1) {
    console.warn(`[FeatureConfigResolver] Unknown maintenance dayOfWeek "${dayOfWeek}"; opening the weekly window on Sunday`);
    return 0;
  }
  return index;
}

/** The configured day of month (1–31). Absent or out of range → the 1st, as `maintenanceWeekdayIndex`. */
export function maintenanceDayOfMonth(dayOfMonth: number | null | undefined): number {
  if (dayOfMonth === null || dayOfMonth === undefined) return 1;
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > MAINTENANCE_DAY_OF_MONTH_MAX) {
    console.warn(`[FeatureConfigResolver] Out-of-range maintenance dayOfMonth "${dayOfMonth}"; opening the monthly window on the 1st`);
    return 1;
  }
  return dayOfMonth;
}

/**
 * The monthly occurrence in (`year`, `month`), wall-clock space. `month` may
 * run past either end of the year (Date.UTC normalizes it). A `dayOfMonth`
 * beyond the month's length lands on its last day — 31 opens on 28/29
 * February and 30 April — so no month is skipped and none overflows into the
 * next one.
 */
function monthlyOccurrenceStart(year: number, month: number, dayOfMonth: number, hours: number, minutes: number): Date {
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(dayOfMonth, daysInMonth), hours, minutes, 0, 0));
}

export function maintenanceOccurrenceStart(
  settings: MaintenanceRecurrenceSettings,
  localNow: Date
): Date | null {
  // Lazily resolved so the `once` branch — which reads windowStart as a full
  // datetime — never warns about a value that is valid for its own recurrence.
  const resolveRecurringAnchor = (): { hours: number; minutes: number } => {
    const anchor = parseRecurringWindowAnchor(settings.windowStart);
    if (anchor === 'invalid') {
      console.warn(
        `[FeatureConfigResolver] Unparseable maintenance windowStart "${settings.windowStart}" for ` +
          `'${settings.recurrence}' recurrence; anchoring the window to midnight`
      );
      return MIDNIGHT_ANCHOR;
    }
    return anchor;
  };

  let windowStart: Date;
  switch (settings.recurrence) {
    case 'once': {
      // Window starts at the stored windowStart datetime (in the configured timezone).
      // If no windowStart is stored, treat as inactive.
      if (!settings.windowStart) return null;
      return onceWindowStartWallClock(settings.windowStart, settings.timezone);
    }
    case 'daily': {
      // Window starts at the configured time of day, every day. If today's
      // occurrence has not begun yet, yesterday's may still be running.
      const { hours, minutes } = resolveRecurringAnchor();
      windowStart = new Date(localNow);
      windowStart.setUTCHours(hours, minutes, 0, 0);
      if (windowStart > localNow) {
        windowStart.setUTCDate(windowStart.getUTCDate() - 1);
      }
      return windowStart;
    }
    case 'weekly': {
      // Window starts at the configured time of day on the configured weekday
      // (#9574; Sunday before it). If this week's occurrence has not begun
      // yet, last week's may still run.
      const { hours, minutes } = resolveRecurringAnchor();
      const weekday = maintenanceWeekdayIndex(settings.dayOfWeek);
      windowStart = new Date(localNow);
      windowStart.setUTCDate(windowStart.getUTCDate() - ((windowStart.getUTCDay() - weekday + 7) % 7));
      windowStart.setUTCHours(hours, minutes, 0, 0);
      if (windowStart > localNow) {
        windowStart.setUTCDate(windowStart.getUTCDate() - 7);
      }
      return windowStart;
    }
    case 'monthly': {
      // Window starts at the configured time of day on the configured day of
      // the month (#9574; the 1st before it), clamped to the month's last day.
      // If this month's occurrence has not begun yet, last month's may still
      // run — computed afresh for that month, never by rolling this month's
      // date back (31 March minus a month overflows to 3 March).
      const { hours, minutes } = resolveRecurringAnchor();
      const day = maintenanceDayOfMonth(settings.dayOfMonth);
      const year = localNow.getUTCFullYear();
      const month = localNow.getUTCMonth();
      windowStart = monthlyOccurrenceStart(year, month, day, hours, minutes);
      if (windowStart > localNow) {
        windowStart = monthlyOccurrenceStart(year, month - 1, day, hours, minutes);
      }
      return windowStart;
    }
    default:
      // Unknown recurrence type; treat as inactive
      return null;
  }
}

/**
 * The occurrence after `occurrenceStart` for a recurring window, in the same
 * wall-clock space; `null` for `once` (there is no next) and for unknown
 * recurrences. Daily and weekly step a whole day / week at the same wall
 * time. Monthly re-derives the day from the CONFIGURED `dayOfMonth` rather
 * than stepping `occurrenceStart`: a day-31 window clamped to 28 February
 * must next open on 31 March, not 28 March.
 */
export function maintenanceNextOccurrenceStart(
  settings: Pick<MaintenanceRecurrenceSettings, 'recurrence' | 'dayOfMonth'>,
  occurrenceStart: Date
): Date | null {
  const next = new Date(occurrenceStart);
  switch (settings.recurrence) {
    case 'daily':
      next.setUTCDate(next.getUTCDate() + 1);
      return next;
    case 'weekly':
      next.setUTCDate(next.getUTCDate() + 7);
      return next;
    case 'monthly':
      return monthlyOccurrenceStart(
        occurrenceStart.getUTCFullYear(),
        occurrenceStart.getUTCMonth() + 1,
        maintenanceDayOfMonth(settings.dayOfMonth),
        occurrenceStart.getUTCHours(),
        occurrenceStart.getUTCMinutes()
      );
    default:
      return null;
  }
}

export function isInMaintenanceWindow(
  settings: typeof configPolicyMaintenanceSettings.$inferSelect,
  now?: Date
): MaintenanceWindowStatus {
  const inactive: MaintenanceWindowStatus = {
    active: false,
    suppressAlerts: false,
    suppressPatching: false,
    suppressAutomations: false,
    suppressScripts: false,
    rebootIfPending: false,
    windowEndsAt: null,
  };

  const currentTime = now ?? new Date();

  // Get the current time in the maintenance window's timezone
  const localNow = maintenanceWallClock(currentTime, settings.timezone);

  const durationMs = settings.durationHours * 60 * 60 * 1000;

  // The occurrence that governs now: shared with the next-window projector.
  const windowStart = maintenanceOccurrenceStart(settings, localNow);
  if (windowStart === null) {
    return inactive;
  }

  const windowEnd = new Date(windowStart.getTime() + durationMs);
  const isActive = localNow >= windowStart && localNow < windowEnd;

  if (!isActive) {
    return inactive;
  }

  return {
    active: true,
    suppressAlerts: settings.suppressAlerts,
    suppressPatching: settings.suppressPatching,
    suppressAutomations: settings.suppressAutomations,
    suppressScripts: settings.suppressScripts,
    rebootIfPending: settings.rebootIfPending,
    // windowStart/windowEnd/localNow all live in the same "wall clock rendered
    // as UTC" space, so their difference is a real duration even though none of
    // them is a real instant. Projecting the remaining time off `currentTime`
    // is what turns it back into one.
    windowEndsAt: new Date(currentTime.getTime() + (windowEnd.getTime() - localNow.getTime())),
  };
}

/**
 * Check if a device is currently in a maintenance window (from config policy).
 * Returns the maintenance window status, or inactive if no maintenance policy applies.
 */
export async function checkDeviceMaintenanceWindow(deviceId: string, now?: Date): Promise<MaintenanceWindowStatus> {
  return maintenanceWindowStatusOf(await resolveMaintenanceConfigForDevice(deviceId), now);
}

/** The window status of a device's winning maintenance settings; inactive when it has none. */
export function maintenanceWindowStatusOf(
  settings: Awaited<ReturnType<typeof resolveMaintenanceConfigForDevice>>,
  now?: Date,
): MaintenanceWindowStatus {
  if (!settings) {
    return { active: false, suppressAlerts: false, suppressPatching: false, suppressAutomations: false, suppressScripts: false, rebootIfPending: false, windowEndsAt: null };
  }
  return isInMaintenanceWindow(settings, now);
}

/**
 * Whether any maintenance window that suppresses automations is open now,
 * among the settings the caller can read. A cheap first question for readers
 * that would otherwise ask {@link checkDeviceMaintenanceWindow} of many
 * devices: `false` means none of them can be in one. `true` says nothing about
 * a particular device.
 */
export async function anyAutomationSuppressingWindowOpen(now: Date): Promise<boolean> {
  const rows = await db
    .select()
    .from(configPolicyMaintenanceSettings)
    .where(eq(configPolicyMaintenanceSettings.suppressAutomations, true));
  return rows.some((settings) => isInMaintenanceWindow(settings, now).active);
}

// ============================================
// Security IOC scan settings (#6263 W01)
// ============================================

/**
 * The winning `security` feature link's inline settings for a device, or null
 * when no active config policy in the device's hierarchy carries one.
 *
 * `null` is NOT "use the defaults" — a device nobody configured must not be
 * scanned on a default schedule. The scheduler treats null as "skip".
 *
 * Shape copied from {@link resolveVulnerabilityEnabledForDevice}: closest level
 * wins, then assignment priority, then age. Runs in the CALLER'S OWN RLS
 * context; it is self-tenanted by the device's own hierarchy.
 */
export async function resolveSecurityScanSettingsForDevice(
  deviceId: string,
): Promise<SecurityScanSettings | null> {
  return (await resolveSecurityScanPolicyForDevice(deviceId))?.settings ?? null;
}

/**
 * {@link resolveSecurityScanSettingsForDevice} plus the id of the winning
 * `security` feature link (for an inherited link, the PARENT's link id — the
 * row that carries the auto-quarantine authority stamp).
 */
export async function resolveSecurityScanPolicyForDevice(
  deviceId: string,
): Promise<{ settings: SecurityScanSettings; featureLinkId: string } | null> {
  const hierarchy = await loadDeviceHierarchy(deviceId);
  if (!hierarchy) return null;

  const targetConditions = buildTargetConditions(hierarchy);
  const roleOsConditions = buildRoleOsFilterConditions(hierarchy);

  const rows = await db
    .select({
      featureLinkId: configPolicyEffectiveFeatureLinks.id,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      assignmentLevel: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy),
      ),
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'security'),
      ),
    )
    .where(and(sql`(${sql.join(targetConditions, sql` OR `)})`, ...roleOsConditions))
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt,
      configPolicyAssignments.id,
    );

  if (rows.length === 0) return null;
  const winner = sortByHierarchy(rows)[0]!;
  return { settings: parseSecurityScanSettings(winner.inlineSettings), featureLinkId: winner.featureLinkId };
}

/** security's own rules on a loaded set: `buildTargetConditions`, `policyOwnershipCondition` and the role / OS filter. */
const SECURITY_SCAN_APPLICABILITY: ApplicabilityRule = {
  ownership: 'orgOrPartnerUnlessUnassignedPool', partnerTarget: 'partnerUnlessUnassignedPool', roleOs: 'sql',
};

export interface SecurityScanPolicyWinner {
  /** The ASSIGNED policy whose assignment won (a child, never the parent it inherits from). */
  configPolicyId: string;
  /** The winning effective link (for an inherited link, the PARENT's link id). */
  featureLinkId: string;
}

/**
 * The winner {@link resolveSecurityScanPolicyForDevice} picks, for many devices
 * at once (#14572): two statements per 500 devices. Same rules by construction:
 * the device's own candidates (`loadDevicePolicySets`) through
 * {@link candidatesWithLink}, ranked by {@link sortByHierarchy} over rows
 * ordered by assignment created_at, id. Scans only detect, so a group counts
 * for every STORED member, unjudged, and an admission alone does not count.
 * securityScanPolicyWinners.integration.test.ts pins it against the per-device
 * resolver on real Postgres. Runs in the caller's context (RLS applies). A
 * device that is gone, or that no `security` link reaches, maps to null.
 */
export async function resolveSecurityScanPolicyWinnersForDevices(
  deviceIds: readonly string[],
): Promise<Map<string, SecurityScanPolicyWinner | null>> {
  const winners = new Map<string, SecurityScanPolicyWinner | null>(deviceIds.map((id) => [id, null] as const));
  for (const [deviceId, set] of await loadDevicePolicySets(deviceIds, ['security'])) {
    const [winner] = sortByHierarchy(
      candidatesWithLink(set, 'security', SECURITY_SCAN_APPLICABILITY).map(({ candidate, link }) => ({
        assignmentLevel: candidate.level,
        assignmentPriority: candidate.priority,
        assignmentCreatedAt: candidate.assignmentCreatedAt,
        configPolicyId: candidate.policyId,
        featureLinkId: link.id,
      })),
    );
    if (winner) winners.set(deviceId, { configPolicyId: winner.configPolicyId, featureLinkId: winner.featureLinkId });
  }
  return winners;
}

export interface SecurityScanSchedulable {
  configPolicyId: string;
  /** The POLICY's org — NULL for a partner-wide policy. Never a device's org. */
  orgId: string | null;
  partnerId: string | null;
  settings: SecurityScanSettings;
  deviceIds: string[];
}

/** A policy with scheduled scans, before its devices are looked up. */
export interface SecurityScanScheduledPolicy {
  configPolicyId: string;
  settings: SecurityScanSettings;
  /** Of the owning org's partner, as {@link resolvePartnerTimezoneForOrg} reads it; null for a partner-wide policy. */
  partnerTimezone: string | null;
}

/**
 * Every device whose WINNING `security` link has `scheduledScans: true`,
 * grouped by the config policy that won.
 *
 * Mirrors {@link resolveAllVulnerabilityEnabledDevices}: gather candidates from
 * every active policy carrying a `security` link, then verify per device that
 * the winner is this policy — so a device- or group-level policy with
 * `scheduledScans:false` suppresses a broader org-wide opt-in.
 *
 * Partner-wide policies (`org_id NULL`) reach devices only through their
 * assignments, which is why the fan-out below never filters on the policy's own
 * org. Run inside `withSystemDbAccessContext` — config-policy tables are RLS-scoped.
 *
 * `couldBeDue` leaves policies out before their devices are looked up. It never
 * changes a winner: those are picked from every link of a device.
 */
export async function resolveAllSecurityScanScheduledDevices(
  couldBeDue: (policy: SecurityScanScheduledPolicy) => boolean = () => true,
): Promise<SecurityScanSchedulable[]> {
  const links = await db
    .select({
      configPolicyId: configPolicyEffectiveFeatureLinks.configPolicyId,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      orgId: configurationPolicies.orgId,
      partnerId: configurationPolicies.partnerId,
      timezoneColumn: partners.timezone,
      timezoneSetting: sql<string | null>`${partners.settings}->>'timezone'`,
    })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
      ),
    )
    .leftJoin(organizations, eq(organizations.id, configurationPolicies.orgId))
    .leftJoin(partners, eq(partners.id, organizations.partnerId))
    .where(eq(configPolicyEffectiveFeatureLinks.featureType, 'security'));

  const scheduled = links
    .map((l) => ({ ...l, settings: parseSecurityScanSettings(l.inlineSettings) }))
    .filter((l) => l.settings.scheduledScans && couldBeDue({
      configPolicyId: l.configPolicyId,
      settings: l.settings,
      partnerTimezone: partnerTimezoneFrom(l.timezoneColumn, { timezone: l.timezoneSetting }),
    }));
  if (scheduled.length === 0) return [];

  const assignments = await db
    .select({
      configPolicyId: configPolicyAssignments.configPolicyId,
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
    })
    .from(configPolicyAssignments)
    .where(inArray(configPolicyAssignments.configPolicyId, scheduled.map((l) => l.configPolicyId)));
  if (assignments.length === 0) return [];

  // Candidate devices per policy.
  const candidatesByPolicy = new Map<string, Set<string>>();
  for (const assignment of assignments) {
    // Scheduled scans only detect: every stored member stays covered.
    const ids = await resolveAssignmentDeviceIdsForProtection(assignment.level, assignment.targetId);
    const set = candidatesByPolicy.get(assignment.configPolicyId) ?? new Set<string>();
    for (const id of ids) set.add(id);
    candidatesByPolicy.set(assignment.configPolicyId, set);
  }

  // One winner lookup for every candidate device of the tick, then each policy
  // keeps the devices it wins.
  const winners = await resolveSecurityScanPolicyWinnersForDevices([...candidatesByPolicy.values()].flatMap((ids) => [...ids]));
  const out: SecurityScanSchedulable[] = [];
  for (const link of scheduled) {
    const verified = [...(candidatesByPolicy.get(link.configPolicyId) ?? [])]
      .filter((deviceId) => winners.get(deviceId)?.configPolicyId === link.configPolicyId);
    if (verified.length === 0) continue;
    out.push({
      configPolicyId: link.configPolicyId,
      orgId: link.orgId,
      partnerId: link.partnerId,
      settings: link.settings,
      deviceIds: verified,
    });
  }
  return out;
}

// ============================================
// System Restore checkpoint policy (#4609)
// ============================================

export interface ResolvedSystemProtection {
  settings: SystemProtectionInlineSettings;
  /**
   * The winning effective feature link's updatedAt as an ISO string (for an
   * inherited link, the PARENT link that actually carries the settings); null
   * when nothing is assigned.
   */
  policyRevision: string | null;
  /** True when no policy exists anywhere in the hierarchy -- the UI must say so. */
  isPlatformDefault: boolean;
  /**
   * True when a policy WON but its stored settings failed the strict schema, so
   * `settings` fell back to the platform defaults. Callers should surface this
   * rather than present the defaults as the policy's choice.
   */
  invalidStoredSettings: boolean;
}

/**
 * Resolve the `system_protection` toggles for a device via the config-policy
 * hierarchy ("closest wins"). Inline settings only -- there is no normalized
 * table; the toggles live in the feature link's JSONB.
 *
 * Same join as {@link resolveSecurityScanPolicyForDevice}: runs in the CALLER'S
 * OWN RLS context, self-tenanted by the device's hierarchy;
 * `policyOwnershipCondition` admits partner-owned (org_id NULL) policies for the
 * device's partner, so a partner-wide policy reaches devices in every child org
 * through its assignments.
 *
 * PARSES rather than casts. Writes are strictly validated, so a stored blob that
 * fails the schema can only come from a bypass (direct DB edit, a downgrade).
 * It NEVER throws into the caller: it falls back to the platform defaults --
 * which are legacy parity (beforePatching true), never "everything off" -- logs
 * a warning, and sets `invalidStoredSettings` so the fallback is reportable.
 *
 * With `opts.policySet` (read for `system_protection`) no statement is run.
 */
export async function resolveSystemProtectionForDevice(
  deviceId: string,
  opts?: DevicePolicySetOpts,
): Promise<ResolvedSystemProtection> {
  const set = policySetFor(deviceId, opts);
  if (set) {
    const linked = candidatesWithLink(set, 'system_protection', MAINTENANCE_APPLICABILITY);
    return systemProtectionOf(deviceId, set.hierarchy.orgId, linked.map(({ candidate, link }) => ({
      featureLinkId: link.id, sourcePolicyId: link.sourcePolicyId ?? null, inlineSettings: link.inlineSettings,
      linkUpdatedAt: link.updatedAt ?? null, assignmentLevel: candidate.level,
      assignmentPriority: candidate.priority, assignmentCreatedAt: candidate.assignmentCreatedAt,
    })));
  }

  const hierarchy = await loadDeviceHierarchy(deviceId);
  if (!hierarchy) return systemProtectionPlatformDefault();

  const targetConditions = buildTargetConditions(hierarchy);
  const roleOsConditions = buildRoleOsFilterConditions(hierarchy);

  const rows = await db
    .select({
      featureLinkId: configPolicyEffectiveFeatureLinks.id,
      sourcePolicyId: configPolicyEffectiveFeatureLinks.sourcePolicyId,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      linkUpdatedAt: configPolicyEffectiveFeatureLinks.updatedAt,
      assignmentLevel: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy),
      ),
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'system_protection'),
      ),
    )
    .where(and(sql`(${sql.join(targetConditions, sql` OR `)})`, ...roleOsConditions))
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt,
      configPolicyAssignments.id,
    );

  return systemProtectionOf(deviceId, hierarchy.orgId, rows);
}

/** The settings of the closest candidate, or the platform defaults. */
function systemProtectionOf(deviceId: string, orgId: string, rows: ReadonlyArray<{
  featureLinkId: string;
  sourcePolicyId: string | null;
  inlineSettings: unknown;
  linkUpdatedAt: Date | null;
  assignmentLevel: PolicyCandidate['level'];
  assignmentPriority: number;
  assignmentCreatedAt: Date;
}>): ResolvedSystemProtection {
  if (rows.length === 0) return systemProtectionPlatformDefault();

  const winner = sortByHierarchy([...rows])[0]!;
  const policyRevision = winner.linkUpdatedAt ? new Date(winner.linkUpdatedAt).toISOString() : null;
  const parsed = systemProtectionInlineSettingsSchema.safeParse(winner.inlineSettings ?? {});
  if (!parsed.success) {
    reportInvalidStoredSettings({
      feature: 'system_protection',
      orgId,
      deviceId,
      featureLinkId: winner.featureLinkId,
      sourcePolicyId: winner.sourcePolicyId,
      issues: parsed.error.issues.map((i) => i.path.join('.') || '(root)'),
    });
    return { settings: { ...SYSTEM_PROTECTION_DEFAULTS }, policyRevision, isPlatformDefault: false, invalidStoredSettings: true };
  }

  return { settings: parsed.data, policyRevision, isPlatformDefault: false, invalidStoredSettings: false };
}

function systemProtectionPlatformDefault(): ResolvedSystemProtection {
  return {
    settings: { ...SYSTEM_PROTECTION_DEFAULTS },
    policyRevision: null,
    isPlatformDefault: true,
    invalidStoredSettings: false,
  };
}

// ============================================
// Containment configuration (#10100, config-only)
// ============================================

export type ContainmentPolicy = ContainmentInlineSettings & {
  isPlatformDefault: boolean;
  invalidStoredSettings: boolean;
  sourcePolicyId: string | null;
  featureLinkId: string | null;
  /** The device's groups whose containment policy was not applied because they are execution-unsafe. */
  refusedGroups: RefusedExecutionGroup[];
  /**
   * Set when a containment row from such a group would have won: it is applied
   * only as a restriction over the winner (or the defaults), see
   * `containmentRestriction.ts`. Null otherwise.
   */
  restriction: { sourcePolicyId: string; featureLinkId: string; groupId: string } | null;
};

/**
 * Closest assignment wins, in the caller's own RLS context. The effective-link
 * view preserves inherited settings and their source. Extra permits grant a
 * capability, so a group keyed on fields the device reports about itself
 * cannot supply this policy; the ones that tried are named in `refusedGroups`
 * for the caller to audit. Such a group's row may still restrict: when it is
 * the row that would have won, the device gets the stricter of it and the
 * winner (or the defaults), so dropping it can never loosen isolation.
 * Malformed stored settings fail closed to the fixed W1 defaults; a malformed
 * restriction stands for the most isolating settings.
 */
export async function resolveContainmentPolicy(
  deviceId: string,
): Promise<ContainmentPolicy & { revision: string }> {
  const loaded = await loadDeviceHierarchy(deviceId);
  if (!loaded) return containmentPlatformDefault();
  // Permits grant a capability: only execution groups supply the policy.
  // Every other group of the device may only restrict (below): a refused one,
  // and a stored group that is no execution group without being a refusal (a
  // reviewed group the device waits to be admitted to), so a member stays
  // under the group's row admitted or not.
  const { storedGroupIds, executionGroupIds, refusedGroups: refusedMemberships } = await executionGroupsForDevice(deviceId, { scope: 'device' });
  const executionKeys = new Set(executionGroupIds.map((id) => id.toLowerCase()));
  const restrictOnlyGroupIds = [...new Map([
    ...refusedMemberships.map((group) => group.id),
    ...storedGroupIds.filter((id) => !executionKeys.has(id.toLowerCase())),
  ].map((id) => [id.toLowerCase(), id])).values()];
  const hierarchy: DeviceHierarchy = { ...loaded, groupIds: executionGroupIds };
  const targetConditions = buildTargetConditions(hierarchy);
  const roleOsConditions = buildRoleOsFilterConditions(hierarchy);

  const rows = await db
    .select({
      featureLinkId: configPolicyEffectiveFeatureLinks.id,
      sourcePolicyId: configPolicyEffectiveFeatureLinks.sourcePolicyId,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      assignmentLevel: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy),
      ),
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'containment'),
      ),
    )
    .where(and(sql`(${sql.join(targetConditions, sql` OR `)})`, ...roleOsConditions))
    .orderBy(
      configPolicyAssignments.level,
      configPolicyAssignments.priority,
      configPolicyAssignments.createdAt,
    );

  // A separate query, not a filter on the one above: a refused group must never reach that candidate set.
  const refusedRows = await refusedGroupContainmentRows(hierarchy, restrictOnlyGroupIds, roleOsConditions);
  const refusedTargets = new Set(refusedRows.map((r) => r.targetId));
  const refusedGroups = refusedMemberships.filter((group) => refusedTargets.has(group.id));

  // The refused row that would have won without the gate restricts; one a
  // trusted row outranks changes nothing.
  const winner = rows.length > 0 ? sortByHierarchy(rows)[0]! : null;
  const bestRefused = refusedRows.length > 0 ? sortByHierarchy(refusedRows)[0]! : null;
  const restricting = bestRefused && (!winner || compareByHierarchy(bestRefused, winner) < 0) ? bestRefused : null;
  const restrict = (resolved: ContainmentPolicy & { revision: string }): ContainmentPolicy & { revision: string } => {
    if (!restricting) return resolved;
    const { revision: _revision, isPlatformDefault, invalidStoredSettings, sourcePolicyId, featureLinkId, refusedGroups: groups, restriction: _r, ...base } = resolved;
    const { settings, restrictionValid, issues } = applyContainmentRestriction(base, restricting.inlineSettings);
    if (!restrictionValid) {
      reportInvalidStoredSettings({
        feature: 'containment',
        orgId: hierarchy.orgId,
        deviceId,
        featureLinkId: restricting.featureLinkId,
        sourcePolicyId: restricting.sourcePolicyId,
        issues,
        fallback: 'the most isolating settings',
      });
    }
    return {
      ...settings,
      revision: invalidStoredSettings ? resolved.revision : containmentRevision(settings),
      isPlatformDefault,
      invalidStoredSettings,
      sourcePolicyId,
      featureLinkId,
      refusedGroups: groups,
      restriction: { sourcePolicyId: restricting.sourcePolicyId, featureLinkId: restricting.featureLinkId, groupId: restricting.targetId },
    };
  };

  if (!winner) return restrict({ ...containmentPlatformDefault(), refusedGroups });

  const parsed = containmentInlineSettingsSchema.safeParse(winner.inlineSettings);
  if (!parsed.success) {
    reportInvalidStoredSettings({
      feature: 'containment',
      orgId: hierarchy.orgId,
      deviceId,
      featureLinkId: winner.featureLinkId,
      sourcePolicyId: winner.sourcePolicyId,
      // Paths only: messages can contain rejected values or unknown key names.
      issues: parsed.error.issues.map((issue) => issue.path.join('.') || '(root)'),
    });
    return restrict({
      ...containmentPlatformDefault(),
      // Distinct from the no-policy revision, so a policy going invalid (or being
      // repaired) is itself a revision change a consumer can detect.
      revision: 'c1i:' + createHash('sha256').update(`invalid|${winner.featureLinkId}`).digest('hex').slice(0, 32),
      isPlatformDefault: false,
      invalidStoredSettings: true,
      sourcePolicyId: winner.sourcePolicyId,
      featureLinkId: winner.featureLinkId,
      refusedGroups,
    });
  }
  return restrict({
    ...parsed.data,
    revision: containmentRevision(parsed.data),
    isPlatformDefault: false,
    invalidStoredSettings: false,
    sourcePolicyId: winner.sourcePolicyId,
    featureLinkId: winner.featureLinkId,
    refusedGroups,
    restriction: null,
  });
}

/**
 * The containment rows of the device's restrict-only groups (refused, or
 * stored without being an execution group): which of them a containment
 * policy is actually assigned to, and the rows themselves, ranked like the
 * main candidate set so the one that would have won can restrict.
 */
async function refusedGroupContainmentRows(
  hierarchy: DeviceHierarchy,
  restrictOnlyGroupIds: string[],
  roleOsConditions: SQL[],
): Promise<Array<{
  targetId: string;
  featureLinkId: string;
  sourcePolicyId: string;
  inlineSettings: unknown;
  assignmentLevel: string;
  assignmentPriority: number;
  assignmentCreatedAt: Date;
}>> {
  if (restrictOnlyGroupIds.length === 0) return [];
  return db
    .select({
      targetId: configPolicyAssignments.targetId,
      featureLinkId: configPolicyEffectiveFeatureLinks.id,
      sourcePolicyId: configPolicyEffectiveFeatureLinks.sourcePolicyId,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      assignmentLevel: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition(hierarchy),
      ),
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'containment'),
      ),
    )
    .where(and(
      eq(configPolicyAssignments.level, 'device_group'),
      inArray(configPolicyAssignments.targetId, restrictOnlyGroupIds),
      ...roleOsConditions,
    ));
}

function containmentRevision(settings: ContainmentInlineSettings): string {
  // Strict Zod objects emit keys in schema order, including every extraAllow
  // item. Hash only that parsed, default-filled JSON, never source metadata.
  const stableJson = JSON.stringify(containmentInlineSettingsSchema.parse(settings));
  return 'c1:' + createHash('sha256').update(stableJson).digest('hex').slice(0, 32);
}

function containmentPlatformDefault(): ContainmentPolicy & { revision: string } {
  const settings = containmentInlineSettingsSchema.parse(CONTAINMENT_POLICY_DEFAULTS);
  return {
    ...settings,
    revision: containmentRevision(settings),
    isPlatformDefault: true,
    invalidStoredSettings: false,
    sourcePolicyId: null,
    featureLinkId: null,
    refusedGroups: [],
    restriction: null,
  };
}
