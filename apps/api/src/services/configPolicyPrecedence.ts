/**
 * "Outranked on N devices", per feature (#12472, plan W05a O1).
 *
 * For each feature a configuration policy has in effect (its own links, or its
 * parent's, through `config_policy_effective_feature_links`), on how many of
 * the devices the policy's own rows reach does ANOTHER policy win that
 * feature?
 *
 * SEMANTICS
 *  - `reached`: distinct devices the policy's own assignment rows reach (the
 *    W02a `direct` set), inside the caller's ceiling. The same for every feature.
 *  - A device parked in its partner's holding org takes no MSP-owned policy
 *    (the resolver drops its partner), so on it neither this policy's nor a
 *    competitor's MSP-owned rows decide anything. It still counts as reached,
 *    as in reach.
 *  - `outranked`: those of them where `resolveEffectiveConfig` would pick a
 *    different policy for the feature. The order is the resolver's own: level
 *    (device › device group › site › organization › all organizations), then
 *    priority ascending, then assignment age. A full tie is not counted: the
 *    resolver's order there is undefined, so it is not "another policy wins".
 *  - The policy's own status is ignored (owner decision Q6: an inactive policy
 *    is evaluated as if it were active). Competitors must be `active`, as in the
 *    resolver, and the policy never competes with itself.
 *  - A device reaches a policy's EXECUTION-GATED feature only through rows that
 *    are not a refused dynamic group, exactly as the resolver holds such rows
 *    back (see `resolveEffectiveConfigWithExecutor`, step 6). So on a gated
 *    feature a refused group of this policy delivers nothing (any competitor
 *    wins), and a competitor's refused group never wins.
 *  - `restricting` (remote_access and containment only): where this policy's
 *    refused-group row is the one that would have won, the resolver keeps it
 *    as a restriction over the winner. Those devices are counted here, not as
 *    outranked, with the policy's own groups that do it.
 *  - `peripheral_control` (#14069): a `device_group` row applies in full to a
 *    device that is a stored member of the group and executes in it (an
 *    ordinary group's member, a reviewed group's admitted member); to a stored
 *    member that does not (waiting for admission, dismissed, or a refused
 *    group) only per device class where it is at least as strict (#13824 A3d),
 *    so it is a restriction there, as above; to a device the group reaches only
 *    through an admission (no membership row) it does not apply at all, as in
 *    the resolver, which matches a protective row on stored groups. A
 *    competitor row that only restricts a device never outranks this policy
 *    there. `awaitingAdmission` counts the restricted devices that wait in a
 *    reviewed group (or were dismissed from it): there the row applies in full
 *    once a person admits the device. Groups are judged whole for this
 *    (`executionGroupsForDevices`, scope `group`), as the gated verdict here is.
 *
 * WHAT IT REVEALS. Counts only: no competitor policy id, name, target or row
 * ever leaves this function. The one list it returns, `restrictingGroups`,
 * names this policy's own assignment targets. Competitors are read under RLS alone, with no
 * `policyAccessCondition`, because a policy the caller may not list (an
 * MSP-managed one, for an organization tech) still really wins on the caller's
 * devices. The number is about the policy the caller asked for, on devices the
 * caller can see. That is the caller's own policy, or, since read scoping
 * (W03a), an MSP-managed policy that applies to the caller's organization: the
 * route reads it with `{ access: 'read' }`, so an organization caller can ask
 * for it. Reach and the caller's site ceiling / device pin decide which
 * devices are counted (`callerMaySeeDevice`, shared with reach), before any
 * cap is compared.
 *
 * TENANCY. Every statement runs on the ambient `db`, in the caller's request
 * context (`withDbAccessContext`) under forced RLS: never a system context and
 * never the resolver's partner-visibility widening. The partner-wide SELECT
 * branches make an organization caller's own partner's policies legible.
 *
 * ONE RESOLVER (plan D11). Rows are expanded with the W02a
 * `expandAssignmentsToDevices`, the shared resolver with the per-request memo,
 * under each row's OWN policy's owner clamp.
 *
 * COST (bounded). Six fixed reads (policy, features, own rows, the device read
 * over the reach, the competitor rows, the group gating), plus the reached
 * devices' groups the competitor rows are matched on (one read through the
 * shared member reader, two while reviewed groups run; not charged to the
 * budget, as the subquery it replaced was not), for `peripheral_control` with
 * a group row the reached devices' standing in those groups (one read and one
 * judgement through the shared member reader, likewise not charged), one read
 * of this policy's own group names when one of them restricts, then one expansion
 * per distinct (row, owner) key, all charged to one REACH_STATEMENT_BUDGET.
 * Competitor rows are read only where they can touch a reached device (the
 * device, site, organization, partner or group of one), at most
 * PRECEDENCE_COMPETITOR_ROW_LIMIT of them, and a row that cannot beat this
 * policy's weakest own row is never expanded. Past any bound (the budget, the
 * row limit, or PRECEDENCE_SCAN_CAP reached devices) the answer is
 * `{ capped: true }`: an incomplete scan would undercount, so no numbers are
 * returned at all.
 */
import { and, eq, inArray, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import {
  configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  deviceGroups,
  devices,
  organizations,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import type { AssignmentExpansionScope, AssignmentToExpand } from './configPolicyAssignmentDevices';
import {
  REACH_STATEMENT_BUDGET,
  callerMaySeeDevice,
  expandAssignmentsToDevices,
  type ReachBudget,
} from './configPolicyReach';
import {
  RETIRED_CONFIG_FEATURE_TYPES,
  isExecutionGatedFeatureType,
  isRestrictOnlyFromSelfReportedGroup,
  type ConfigFeatureType,
} from './configFeatureTypes';
import { createExecutionTargetScan, resolveExecutionSafeGroupIds } from './executionTargetGating';
import { admittedGroupIdsForDevices, executionGroupsForDevices, storedGroupIdsForDevices } from './executionGroupMembers';
import { isRestrictOnlyFromNonExecutionGroup } from './peripheralStrictness';
import { isUnassignedPoolOrgType } from './unassignedPool/orgType';

/** Past this many reached devices (inside the caller's ceiling) the answer is `capped`. */
export const PRECEDENCE_SCAN_CAP = 5000;

/** The most competitor assignment rows one request reads. Past it, `capped`. */
export const PRECEDENCE_COMPETITOR_ROW_LIMIT = 500;

export interface FeaturePrecedence {
  reached: number;
  outranked: number;
  /**
   * Restrict-only features (remote_access, containment) only: devices where
   * this policy's row from a group keyed on device-reported fields is the one
   * that would have won, so it applies as a restriction over the winner. Those
   * devices are not counted in `outranked`.
   */
  restricting?: number;
  /** This policy's own groups that restrict at least one of those devices. */
  restrictingGroups?: Array<{ id: string; name: string | null }>;
  /**
   * `peripheral_control` only: of the `restricting` devices, those that wait
   * for admission to (or were dismissed from) the reviewed group the row comes
   * through. The row applies to them in full once a person admits them.
   */
  awaitingAdmission?: number;
}

export type PolicyPrecedence =
  | { capped: true }
  | { capped: false; features: Partial<Record<ConfigFeatureType, FeaturePrecedence>> };

export interface PrecedenceLimits {
  scanCap: number;
  statementBudget: number;
  competitorRowLimit: number;
}

const PRECEDENCE_LIMITS: PrecedenceLimits = {
  scanCap: PRECEDENCE_SCAN_CAP,
  statementBudget: REACH_STATEMENT_BUDGET,
  competitorRowLimit: PRECEDENCE_COMPETITOR_ROW_LIMIT,
};

/** Policy, features, own rows, the device read, the competitor rows, the group gating. */
const FIXED_READS = 6;

/**
 * The resolver's level order (`LEVEL_PRIORITY` in configurationPolicy.ts,
 * `resolveEffectiveConfigWithExecutor` step 5b). The parity integration test
 * pins the two together.
 */
const LEVEL_RANK: Record<string, number> = {
  device: 5,
  device_group: 4,
  site: 3,
  organization: 2,
  partner: 1,
};

interface RankedRow {
  level: string;
  priority: number;
  createdAt: Date;
}

/** True when `a` is strictly ahead of `b` in the resolver's order. */
function outranks(a: RankedRow, b: RankedRow): boolean {
  const levelDiff = (LEVEL_RANK[a.level] ?? 0) - (LEVEL_RANK[b.level] ?? 0);
  if (levelDiff !== 0) return levelDiff > 0;
  if (a.priority !== b.priority) return a.priority < b.priority;
  return a.createdAt.getTime() < b.createdAt.getTime();
}

type OwnRow = AssignmentToExpand & RankedRow & { id: string };
type CompetitorRow = OwnRow & {
  configPolicyId: string;
  policyOrgId: string | null;
  policyPartnerId: string | null;
  featureTypes: string[];
};

const CAPPED: PolicyPrecedence = { capped: true };

interface Restricting {
  devices: Set<string>;
  groups: Array<{ id: string; name: string | null }>;
  awaitingAdmission: Set<string>;
}

/**
 * How a `peripheral_control` row stands on one device: it applies in full, it
 * only restricts (a group the device is a stored member of but does not
 * execute in), or it does not apply (a group the device is no stored member of).
 */
type PeripheralStanding = 'applies' | 'restricts' | 'none';

function uuidArray(ids: Iterable<string>): SQL {
  return sql`${sql.param([...ids])}::uuid[]`;
}

/**
 * Per feature, where another policy wins on the devices this policy reaches.
 * `null` when the caller's context cannot read the policy. See the header for
 * the semantics and the bound; `limits` exists for tests.
 */
export async function computePolicyPrecedence(
  auth: AuthContext,
  policyId: string,
  limits: Partial<PrecedenceLimits> = {},
): Promise<PolicyPrecedence | null> {
  const { scanCap, statementBudget, competitorRowLimit } = { ...PRECEDENCE_LIMITS, ...limits };

  const [policy] = await db
    .select({ id: configurationPolicies.id, orgId: configurationPolicies.orgId, partnerId: configurationPolicies.partnerId })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, policyId))
    .limit(1);
  if (!policy) return null;

  const featureRows = await db
    .selectDistinct({ featureType: configPolicyEffectiveFeatureLinks.featureType })
    .from(configPolicyEffectiveFeatureLinks)
    .where(and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, policyId),
      notInArray(configPolicyEffectiveFeatureLinks.featureType, [...RETIRED_CONFIG_FEATURE_TYPES]),
    ));
  const features = featureRows.map((row) => row.featureType as ConfigFeatureType);
  if (features.length === 0) return { capped: false, features: {} };

  const counts = (
    reached: number,
    outranked: Map<ConfigFeatureType, Set<string>> = new Map(),
    restricting: Map<ConfigFeatureType, Restricting> = new Map(),
  ): PolicyPrecedence => ({
    capped: false,
    features: Object.fromEntries(
      features.map((ft) => {
        const entry: FeaturePrecedence = { reached, outranked: outranked.get(ft)?.size ?? 0 };
        const perClass = isRestrictOnlyFromNonExecutionGroup(ft);
        if (isRestrictOnlyFromSelfReportedGroup(ft) || perClass) {
          const r = restricting.get(ft);
          entry.restricting = r?.devices.size ?? 0;
          entry.restrictingGroups = r?.groups ?? [];
          if (perClass) entry.awaitingAdmission = r?.awaitingAdmission.size ?? 0;
        }
        return [ft, entry];
      }),
    ) as Partial<Record<ConfigFeatureType, FeaturePrecedence>>,
  });

  const ownRows: OwnRow[] = await db
    .select({
      id: configPolicyAssignments.id,
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
      priority: configPolicyAssignments.priority,
      createdAt: configPolicyAssignments.createdAt,
    })
    .from(configPolicyAssignments)
    .where(eq(configPolicyAssignments.configPolicyId, policyId))
    .orderBy(configPolicyAssignments.id);
  if (ownRows.length === 0) return counts(0);

  const memo = new Map<string, string[]>();
  const budget: ReachBudget = { remaining: statementBudget - FIXED_READS };
  const ownScope: AssignmentExpansionScope = { policyOrgId: policy.orgId, policyPartnerId: policy.partnerId };

  // One row at a time: the best own row per device needs each row's own set.
  const ownDevices = new Map<string, Set<string>>();
  for (const row of ownRows) {
    const { deviceIds, complete } = await expandAssignmentsToDevices([row], ownScope, memo, budget);
    if (!complete) return CAPPED;
    ownDevices.set(row.id, deviceIds);
  }

  const union = new Set<string>();
  for (const ids of ownDevices.values()) for (const id of ids) union.add(id);
  // The final say on which devices count: RLS, then the caller's site ceiling
  // and device pin. One array parameter, as in reach.
  // It also says which devices are parked in their partner's holding org: the
  // resolver delivers no MSP-owned policy to those (it drops the device's
  // partner), so an MSP-owned row never decides a feature there.
  const visible = new Map<string, { orgId: string; siteId: string | null }>();
  const parked = new Set<string>();
  if (union.size > 0) {
    const rows = await db
      .select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId, orgType: organizations.type })
      .from(devices)
      .innerJoin(organizations, eq(devices.orgId, organizations.id))
      .where(sql`${devices.id} = ANY(${uuidArray(union)})`);
    for (const row of rows) {
      if (!callerMaySeeDevice(auth, row.id, row.siteId)) continue;
      visible.set(row.id, { orgId: row.orgId, siteId: row.siteId });
      if (isUnassignedPoolOrgType(row.orgType)) parked.add(row.id);
    }
  }
  /** Whether a row of a policy with this owner can decide a feature on this device. */
  const deliversTo = (policyOrgId: string | null, deviceId: string) =>
    visible.has(deviceId) && (policyOrgId !== null || !parked.has(deviceId));
  if (visible.size > scanCap) return CAPPED;
  if (visible.size === 0) return counts(0);

  const deviceIds = [...visible.keys()];
  const siteIds = [...new Set([...visible.values()].flatMap((d) => (d.siteId ? [d.siteId] : [])))];
  const orgIds = [...new Set([...visible.values()].map((d) => d.orgId))];

  // The reached devices' groups, from the shared execution member reader
  // (#13824), as the resolver matches them: every group a device is a stored
  // member of (where a protective row comes from), and every group it was
  // admitted to (none while reviewed groups do not run, and nothing is read).
  // Read in place of a subquery of the competitor read, so not charged
  // separately to the budget.
  const reachedGroupIds = new Map<string, string>();
  const storedByDevice = await storedGroupIdsForDevices(deviceIds);
  const admittedByDevice = await admittedGroupIdsForDevices(deviceIds);
  for (const byDevice of [storedByDevice, admittedByDevice]) {
    for (const groupIds of byDevice.values()) for (const id of groupIds) reachedGroupIds.set(id.toLowerCase(), id);
  }

  // Only rows that can touch a reached device. Read under RLS alone (see the
  // header): no policyAccessCondition.
  const touchesReach = or(
    and(eq(configPolicyAssignments.level, 'device'), sql`${configPolicyAssignments.targetId} = ANY(${uuidArray(deviceIds)})`),
    and(eq(configPolicyAssignments.level, 'site'), sql`${configPolicyAssignments.targetId} = ANY(${uuidArray(siteIds)})`),
    and(eq(configPolicyAssignments.level, 'organization'), sql`${configPolicyAssignments.targetId} = ANY(${uuidArray(orgIds)})`),
    and(
      eq(configPolicyAssignments.level, 'partner'),
      sql`${configPolicyAssignments.targetId} IN (SELECT ${organizations.partnerId} FROM ${organizations} WHERE ${organizations.id} = ANY(${uuidArray(orgIds)}))`,
    ),
    reachedGroupIds.size > 0
      ? and(eq(configPolicyAssignments.level, 'device_group'), sql`${configPolicyAssignments.targetId} = ANY(${uuidArray(reachedGroupIds.values())})`)
      : undefined,
  );
  const competitorRead: CompetitorRow[] = await db
    .select({
      id: configPolicyAssignments.id,
      configPolicyId: configPolicyAssignments.configPolicyId,
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
      priority: configPolicyAssignments.priority,
      createdAt: configPolicyAssignments.createdAt,
      policyOrgId: configurationPolicies.orgId,
      policyPartnerId: configurationPolicies.partnerId,
      featureTypes: sql<string[]>`array_agg(DISTINCT ${configPolicyEffectiveFeatureLinks.featureType}::text)`,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, and(
      eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
      eq(configurationPolicies.status, 'active'),
      ne(configurationPolicies.id, policyId),
    ))
    .innerJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      inArray(configPolicyEffectiveFeatureLinks.featureType, features),
    ))
    .where(touchesReach)
    .groupBy(configPolicyAssignments.id, configurationPolicies.id)
    .orderBy(configPolicyAssignments.id)
    .limit(competitorRowLimit + 1);
  if (competitorRead.length > competitorRowLimit) return CAPPED;

  const anyGated = features.some((ft) => isExecutionGatedFeatureType(ft));
  const groupTargets = [...ownRows, ...competitorRead]
    .filter((row) => row.level === 'device_group')
    .map((row) => row.targetId);
  const refused = new Set<string>();
  if (anyGated && groupTargets.length > 0) {
    const { refusedGroups } = await resolveExecutionSafeGroupIds(groupTargets, { members: { scope: 'group' } });
    for (const group of refusedGroups) refused.add(group.id);
  }
  const isRefused = (row: AssignmentToExpand) => row.level === 'device_group' && refused.has(row.targetId);

  // Peripheral control: each reached device's stored, execution and
  // not-admitted groups among the group rows read (see the header).
  const perClassFeature = features.some((ft) => isRestrictOnlyFromNonExecutionGroup(ft));
  const groupStanding = new Map<string, { stored: Set<string>; executing: Set<string>; notAdmitted: Set<string> }>();
  if (perClassFeature && groupTargets.length > 0) {
    const lower = (ids: readonly string[]) => new Set(ids.map((id) => id.toLowerCase()));
    const byDevice = await executionGroupsForDevices(deviceIds, {
      scope: 'group',
      candidateGroupIds: [...new Set(groupTargets)],
      scan: createExecutionTargetScan(),
    });
    for (const [deviceId, groups] of byDevice) {
      groupStanding.set(deviceId, {
        stored: lower(groups.storedGroupIds),
        executing: lower(groups.executionGroupIds),
        notAdmitted: lower(groups.notAdmittedGroupIds),
      });
    }
  }
  const peripheralStanding = (row: AssignmentToExpand, deviceId: string): PeripheralStanding => {
    if (row.level !== 'device_group') return 'applies';
    const standing = groupStanding.get(deviceId);
    const groupId = row.targetId.toLowerCase();
    if (!standing?.stored.has(groupId)) return 'none';
    return standing.executing.has(groupId) ? 'applies' : 'restricts';
  };

  // A competitor that cannot beat the weakest own row cannot beat any device's
  // best own row, unless a device can have no own row at all: a gated feature
  // losing its own rows to the gating, or an MSP-owned policy on a parked device.
  let competitors = competitorRead;
  const ownCanBeAbsent = ownRows.some(isRefused)
    || (policy.orgId === null && parked.size > 0)
    || (perClassFeature && ownRows.some((row) => row.level === 'device_group'));
  if (!ownCanBeAbsent) {
    const weakest = ownRows.reduce((worst, row) => (outranks(worst, row) ? row : worst));
    competitors = competitors.filter((row) => outranks(row, weakest));
  }

  const competitorDevices = new Map<string, Set<string>>();
  for (const row of competitors) {
    const { deviceIds: reachedByRow, complete } = await expandAssignmentsToDevices(
      [row],
      { policyOrgId: row.policyOrgId, policyPartnerId: row.policyPartnerId },
      memo,
      budget,
    );
    if (!complete) return CAPPED;
    competitorDevices.set(row.id, reachedByRow);
  }

  // Best own row per visible device: over every row, and over the rows the
  // execution gating keeps (what a gated feature resolves through).
  // Peripheral control: over the rows that apply or restrict (what the
  // resolver matches), and over the rows that apply in full.
  const bestOwn = new Map<string, OwnRow>();
  const bestOwnUngated = new Map<string, OwnRow>();
  const bestOwnPeripheral = new Map<string, OwnRow>();
  const bestOwnPeripheralApplies = new Map<string, OwnRow>();
  const keepBest = (map: Map<string, OwnRow>, deviceId: string, row: OwnRow) => {
    const best = map.get(deviceId);
    if (!best || outranks(row, best)) map.set(deviceId, row);
  };
  for (const row of ownRows) {
    const rowRefused = isRefused(row);
    for (const deviceId of ownDevices.get(row.id) ?? []) {
      if (!deliversTo(policy.orgId, deviceId)) continue;
      keepBest(bestOwn, deviceId, row);
      if (!rowRefused) keepBest(bestOwnUngated, deviceId, row);
      if (!perClassFeature) continue;
      const standing = peripheralStanding(row, deviceId);
      if (standing !== 'none') keepBest(bestOwnPeripheral, deviceId, row);
      if (standing === 'applies') keepBest(bestOwnPeripheralApplies, deviceId, row);
    }
  }

  const featureSet = new Set<string>(features);
  const outranked = new Map<ConfigFeatureType, Set<string>>();
  // Restrict-only features: devices where some competitor row, refused or not,
  // ranks above this policy's best row overall (so that row would not have won).
  const beatenOverall = new Map<ConfigFeatureType, Set<string>>();
  const add = (map: Map<ConfigFeatureType, Set<string>>, ft: ConfigFeatureType, deviceId: string) => {
    const bucket = map.get(ft) ?? new Set<string>();
    bucket.add(deviceId);
    map.set(ft, bucket);
  };
  for (const row of competitors) {
    const rowRefused = isRefused(row);
    for (const deviceId of competitorDevices.get(row.id) ?? []) {
      if (!deliversTo(row.policyOrgId, deviceId)) continue;
      for (const raw of row.featureTypes) {
        if (!featureSet.has(raw)) continue;
        const ft = raw as ConfigFeatureType;
        if (isRestrictOnlyFromNonExecutionGroup(ft)) {
          const standing = peripheralStanding(row, deviceId);
          if (standing === 'none') continue;
          const bestOverall = bestOwnPeripheral.get(deviceId);
          if (!bestOverall || outranks(row, bestOverall)) add(beatenOverall, ft, deviceId);
          // A row that only restricts the device never takes the feature from this policy.
          if (standing === 'restricts') continue;
          const own = bestOwnPeripheralApplies.get(deviceId);
          if (own && !outranks(row, own)) continue;
          add(outranked, ft, deviceId);
          continue;
        }
        if (isRestrictOnlyFromSelfReportedGroup(ft)) {
          const bestOverall = bestOwn.get(deviceId);
          if (!bestOverall || outranks(row, bestOverall)) add(beatenOverall, ft, deviceId);
        }
        const gated = isExecutionGatedFeatureType(ft);
        if (gated && rowRefused) continue;
        const own = gated ? bestOwnUngated.get(deviceId) : bestOwn.get(deviceId);
        if (own && !outranks(row, own)) continue;
        add(outranked, ft, deviceId);
      }
    }
  }

  // This policy restricts a device when its best row there is a refused
  // group's (the row the resolver keeps as a restriction), no competitor ranks
  // above that row, and it is not also the winner through a trusted row.
  // Peripheral control the same way, by the row's standing on each device.
  const restricting = new Map<ConfigFeatureType, Restricting>();
  const restrictingGroupIds = new Set<string>();
  // The row that restricts each device, per feature, for the group names below.
  const restrictingRow = new Map<ConfigFeatureType, Map<string, OwnRow>>();
  for (const ft of features) {
    const perClass = isRestrictOnlyFromNonExecutionGroup(ft);
    if (!isRestrictOnlyFromSelfReportedGroup(ft) && !perClass) continue;
    const entry: Restricting = { devices: new Set(), groups: [], awaitingAdmission: new Set() };
    const rows = new Map<string, OwnRow>();
    const bestOverall = perClass ? bestOwnPeripheral : bestOwn;
    const bestTrusted = perClass ? bestOwnPeripheralApplies : bestOwnUngated;
    for (const [deviceId, best] of bestOverall) {
      const restricts = perClass ? peripheralStanding(best, deviceId) === 'restricts' : isRefused(best);
      if (!restricts || beatenOverall.get(ft)?.has(deviceId)) continue;
      if (bestTrusted.has(deviceId) && !outranked.get(ft)?.has(deviceId)) continue;
      entry.devices.add(deviceId);
      outranked.get(ft)?.delete(deviceId);
      restrictingGroupIds.add(best.targetId);
      rows.set(deviceId, best);
      if (perClass && groupStanding.get(deviceId)?.notAdmitted.has(best.targetId.toLowerCase())) entry.awaitingAdmission.add(deviceId);
    }
    restricting.set(ft, entry);
    restrictingRow.set(ft, rows);
  }
  if (restrictingGroupIds.size > 0) {
    // This policy's own targets only, read under the caller's RLS.
    const groupRows = await db
      .select({ id: deviceGroups.id, name: deviceGroups.name })
      .from(deviceGroups)
      .where(inArray(deviceGroups.id, [...restrictingGroupIds]));
    const names = new Map(groupRows.map((row) => [row.id, row.name]));
    for (const [ft, entry] of restricting) {
      const ids = new Set<string>();
      for (const row of restrictingRow.get(ft)?.values() ?? []) ids.add(row.targetId);
      entry.groups = [...ids].sort().map((id) => ({ id, name: names.get(id) ?? null }));
    }
  }

  return counts(visible.size, outranked, restricting);
}
