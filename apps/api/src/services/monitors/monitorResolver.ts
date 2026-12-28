import { monitorsInheritanceSchema, type MonitorsInheritance } from '@breeze/shared';
import { hierarchyFor } from '../deviceHierarchy';
import {
  applicableCandidates, policySetFor, requireFeatureRead,
  type ApplicabilityRule, type DevicePolicySet, type DevicePolicySetOpts,
} from '../devicePolicySet';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../db';
import { devices } from '../../db/schema/devices';
import { organizations } from '../../db/schema/orgs';
import { isQuickSupportOrgType } from '../quickSupportOrg';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
} from '../../db/schema/configurationPolicies';
import { configPolicyMonitors, monitorDefinitions } from '../../db/schema/monitorDefinitions';
import { candidateGroupIdsForDevice, keepExecutionGroupAssignments, withAdmittedGroups } from '../executionGatedAssignments';
import { buildRoleOsFilterConditions } from '../featureConfigResolver';
import { isUnassignedPoolOrgType } from '../unassignedPool/orgType';

/**
 * Monitor resolution for one device (#5287 W02).
 *
 * CUMULATIVE by default, unlike `resolveEffectiveConfig`'s closest-wins
 * algorithm for every other feature type. A technician who attaches three
 * monitors at the org level and one more at a site expects the site device to
 * run all four — "closest wins" would silently drop the org's three the moment
 * a site policy gained its own monitors link. Per MONITOR, the closest
 * attachment still wins, which is what makes a site-level `enabled: false` or
 * a threshold override work.
 *
 * A policy's PARENT contributes its attachments too (one level, #5080's
 * parent model), ranked below the child's own row for the same monitor.
 * A link opting into REPLACE contributes only its own attachments when it is
 * the closest replace assignment; more distant replace links are shadowed,
 * including their parents. Cumulative links continue to contribute.
 *
 * Group assignments (#13824 A3c). A monitor that acts on the device (a
 * `script` monitor, whose probe runs a script there, or one with responses or
 * recurrence actions, which run when its alert fires) takes a `device_group`
 * assignment only from a group the device executes in: an ordinary group it is
 * a stored member of, a reviewed group a person admitted it to. For it, a
 * stored member of a reviewed group no person admitted, or of a refused group,
 * falls to the next assignment that applies. A monitor that only detects
 * keeps the group assignments of every group the device is a stored member
 * of and of every group it is admitted to, whether or not it executes in them.
 */

export type AssignmentLevel = 'partner' | 'organization' | 'site' | 'device_group' | 'device';

// Mirrors LEVEL_PRIORITY in configurationPolicy.ts — higher wins. Kept as its
// own constant rather than imported so this module stays free of that file's
// import graph, and pinned by monitorResolver.test.ts.
const LEVEL_PRIORITY: Record<AssignmentLevel, number> = {
  device: 5,
  device_group: 4,
  site: 3,
  organization: 2,
  partner: 1,
};

export interface EffectiveMonitor {
  monitorId: string;
  enabled: boolean;
  overrides: Record<string, unknown> | null;
  /** The policy whose attachment row won. */
  sourcePolicyId: string;
  sourceLevel: AssignmentLevel;
  inheritedFromParent: boolean;
}

export interface MonitorCandidate extends EffectiveMonitor {
  /** configPolicyAssignments.priority — LOWER wins, as everywhere else. */
  priority: number;
  assignedAt: number;
}

/**
 * Discriminated result of resolution (#5677). `resolveMonitorsForDevice` used
 * to return `[]` both when the device genuinely has zero applicable monitors
 * AND when the device row itself vanished mid-request (raced a delete/org
 * move) — indistinguishable to every caller. A caller that treats an empty
 * array as "confirmed zero, deliver/clear accordingly" (e.g. the agent
 * heartbeat's monitoring-watch delivery) would then wipe whatever the device
 * already has on a mere race, not a real "no monitors apply" answer. Callers
 * MUST branch on `kind` and never fold `device_missing` into "resolved with
 * zero monitors".
 */
export type MonitorResolution =
  | { kind: 'device_missing' }
  | { kind: 'resolved'; monitors: EffectiveMonitor[] };

type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export function compareCandidates(a: MonitorCandidate, b: MonitorCandidate): number {
  const levelDiff = LEVEL_PRIORITY[b.sourceLevel] - LEVEL_PRIORITY[a.sourceLevel];
  if (levelDiff !== 0) return levelDiff;
  // A policy's own attachment beats the one it inherits from its parent.
  const inheritedDiff = Number(a.inheritedFromParent) - Number(b.inheritedFromParent);
  if (inheritedDiff !== 0) return inheritedDiff;
  const priorityDiff = a.priority - b.priority;
  if (priorityDiff !== 0) return priorityDiff;
  return a.assignedAt - b.assignedAt;
}

export function pickWinner(candidates: MonitorCandidate[]): MonitorCandidate {
  const [winner] = [...candidates].sort(compareCandidates);
  if (!winner) throw new Error('pickWinner called with no candidates');
  return winner;
}

/**
 * Proof-of-presence for the converter's prerequisite check (spec §Risks, last
 * row). `roleOsFilters` is true because this module applies assignment
 * roleFilter/osFilter (#6344) — the grep in conversion/prerequisites.test.ts
 * pins that the filter helper is referenced here. `inheritance` is W05c1.
 */
export const MONITOR_RESOLVER_CAPABILITIES = { roleOsFilters: true, inheritance: true } as const;

type AssignmentRow = {
  policyId: string;
  parentPolicyId: string | null;
  level: string;
  /** The assignment's target (a group id for a `device_group` row). */
  targetId: string;
  priority: number;
  createdAt: Date;
};
type AttachmentRow = {
  configPolicyId: string;
  monitorId: string;
  enabled: boolean;
  overrides: Record<string, unknown> | null;
};

function compareAssignments(a: AssignmentRow, b: AssignmentRow): number {
  const levelDiff = LEVEL_PRIORITY[b.level as AssignmentLevel] - LEVEL_PRIORITY[a.level as AssignmentLevel];
  if (levelDiff !== 0) return levelDiff;
  const priorityDiff = a.priority - b.priority;
  if (priorityDiff !== 0) return priorityDiff;
  return a.createdAt.getTime() - b.createdAt.getTime();
}

/**
 * Which attachment rows compete for this device (W05c1 §Inheritance correction).
 *
 * Walk assignments closest-first. A CUMULATIVE policy contributes its own rows
 * and its parent's (today's behaviour). The FIRST REPLACE policy contributes
 * its own rows only — its parent is not consulted — and every later REPLACE
 * policy contributes nothing. Cumulative policies after it still add. This is
 * exactly how the legacy `alert_rule` feature was selected (closest policy
 * holding the feature wins, whole-feature), applied only to links that opted
 * in, so partner-wide built-ins attached cumulatively keep reaching the device.
 */
export function selectContributingAttachments(args: {
  assignments: AssignmentRow[];
  byPolicy: Map<string, AttachmentRow[]>;
  inheritanceByPolicy: Map<string, MonitorsInheritance>;
}): MonitorCandidate[] {
  const out: MonitorCandidate[] = [];
  const add = (row: AttachmentRow, assignment: AssignmentRow, inheritedFromParent: boolean) => {
    out.push({
      monitorId: row.monitorId,
      enabled: row.enabled,
      overrides: row.overrides ?? null,
      sourcePolicyId: row.configPolicyId,
      sourceLevel: assignment.level as AssignmentLevel,
      inheritedFromParent,
      priority: assignment.priority,
      assignedAt: assignment.createdAt.getTime(),
    });
  };
  let replaceTaken = false;
  for (const assignment of [...args.assignments].sort(compareAssignments)) {
    const mode = args.inheritanceByPolicy.get(assignment.policyId) ?? 'cumulative';
    if (mode === 'replace') {
      if (replaceTaken) continue;
      replaceTaken = true;
      for (const row of args.byPolicy.get(assignment.policyId) ?? []) add(row, assignment, false);
      continue;
    }
    for (const row of args.byPolicy.get(assignment.policyId) ?? []) add(row, assignment, false);
    if (assignment.parentPolicyId) {
      for (const row of args.byPolicy.get(assignment.parentPolicyId) ?? []) add(row, assignment, true);
    }
  }
  return out;
}

/** #8142: monitors' own rules — raw partner for ownership, NO partner-level target for quick_support / unassigned_pool, SQL role/OS only. */
const MONITOR_APPLICABILITY: ApplicabilityRule = {
  ownership: 'orgOrPartner', partnerTarget: 'partnerUnlessQuickSupportOrUnassignedPool', roleOs: 'sql',
};

/**
 * A monitor acts on the device when its probe runs there (`script`) or its
 * alert runs something (responses, recurrence actions). A definition this
 * context cannot read counts as acting: it is held to the stricter rule.
 */
function monitorActs(definition: { kind: string | null; responses: unknown; recurrenceActions: unknown }): boolean {
  if (definition.kind === null) return true;
  const nonEmpty = (value: unknown) => Array.isArray(value) && value.length > 0;
  return definition.kind === 'script' || nonEmpty(definition.responses) || nonEmpty(definition.recurrenceActions);
}

/** One raw `monitors` link of a policy with one attached monitor (a null monitor: the link attaches none). */
type AttachmentLinkRow = Awaited<ReturnType<typeof readAttachmentLinks>>[number];

function readAttachmentLinks(policyIds: readonly string[], executor: DbExecutor) {
  return executor
    .select({
      configPolicyId: configPolicyFeatureLinks.configPolicyId,
      monitorId: configPolicyMonitors.monitorId,
      enabled: configPolicyMonitors.enabled,
      overrides: configPolicyMonitors.overrides,
      inlineSettings: configPolicyFeatureLinks.inlineSettings,
      kind: monitorDefinitions.kind,
      responses: monitorDefinitions.responses,
      recurrenceActions: monitorDefinitions.recurrenceActions,
    })
    .from(configPolicyFeatureLinks)
    .leftJoin(
      configPolicyMonitors,
      eq(configPolicyMonitors.featureLinkId, configPolicyFeatureLinks.id),
    )
    .leftJoin(monitorDefinitions, eq(monitorDefinitions.id, configPolicyMonitors.monitorId))
    .where(
      and(
        inArray(configPolicyFeatureLinks.configPolicyId, [...policyIds]),
        eq(configPolicyFeatureLinks.featureType, 'monitors'),
      ),
    );
}

/** The attachment rows of the policies a batch read, by policy id; a policy with no `monitors` link has an empty list. */
export type MonitorAttachmentRows = ReadonlyMap<string, readonly AttachmentLinkRow[]>;

/** Every attachment the resolution of `sets` reads (each assigned policy's and its parent's), in one statement. */
export async function readMonitorAttachments(sets: Iterable<DevicePolicySet>, executor: DbExecutor = db): Promise<MonitorAttachmentRows> {
  const byPolicy = new Map<string, AttachmentLinkRow[]>();
  for (const set of sets) {
    for (const candidate of set.candidates) {
      byPolicy.set(candidate.policyId, []);
      if (candidate.parentPolicyId) byPolicy.set(candidate.parentPolicyId, []);
    }
  }
  if (byPolicy.size === 0) return byPolicy;
  for (const row of await readAttachmentLinks([...byPolicy.keys()], executor)) byPolicy.get(row.configPolicyId)!.push(row);
  return byPolicy;
}

/** A policy the batch did not read must not pass for one without monitors. */
function attachmentsOf(read: MonitorAttachmentRows, policyIds: Iterable<string>): AttachmentLinkRow[] {
  return [...policyIds].flatMap((id) => {
    const rows = read.get(id);
    if (!rows) throw new Error(`monitor attachments were not read for policy ${id}`);
    return rows;
  });
}

/** Cumulative/replace attachment resolution over the RAW links of each assigned policy and its parent. */
async function monitorsFromAssignments(
  deviceId: string,
  assignments: AssignmentRow[],
  executor: DbExecutor,
  everyMonitorActs = false,
  set?: DevicePolicySet,
  attachments?: MonitorAttachmentRows,
): Promise<MonitorResolution> {
  if (assignments.length === 0) return { kind: 'resolved', monitors: [] };

  const policyIds = new Set<string>();
  for (const a of assignments) {
    policyIds.add(a.policyId);
    if (a.parentPolicyId) policyIds.add(a.parentPolicyId);
  }

  // Every monitor this resolver returns comes from a `config_policy_monitors`
  // row read here. The alert sweep's skip test (`alertSweepScope.ts`, #13616)
  // relies on that: it treats a monitor no policy attaches as unable to reach
  // any device. A second source of monitors must be added there too, or the
  // sweep will skip devices it should evaluate
  // (`alertSweepScope.integration.test.ts` runs both against each other).
  // A link with no attachment returns one row with a null monitor: it adds no
  // monitor, but a REPLACE link still shadows the farther replace links.
  const attachmentRows = attachments
    ? attachmentsOf(attachments, policyIds)
    : await readAttachmentLinks([...policyIds], executor);

  const byPolicy = new Map<string, AttachmentRow[]>();
  const inheritanceByPolicy = new Map<string, MonitorsInheritance>();
  const acting = new Set<string>();
  for (const row of attachmentRows) {
    if (!inheritanceByPolicy.has(row.configPolicyId)) {
      const parsed = monitorsInheritanceSchema.safeParse((row.inlineSettings as { inheritance?: unknown } | null)?.inheritance);
      inheritanceByPolicy.set(row.configPolicyId, parsed.success ? parsed.data : 'cumulative');
    }
    if (row.monitorId === null || row.enabled === null) continue;
    if (everyMonitorActs || monitorActs(row)) acting.add(row.monitorId);
    const list = byPolicy.get(row.configPolicyId) ?? [];
    list.push({ configPolicyId: row.configPolicyId, monitorId: row.monitorId, enabled: row.enabled, overrides: row.overrides ?? null });
    byPolicy.set(row.configPolicyId, list);
  }

  const contributing = selectContributingAttachments({ assignments, byPolicy, inheritanceByPolicy });
  // An acting monitor reached through a group: walk the assignments again
  // without the group rows the device does not execute in, and take the acting
  // monitors' candidates from that walk (the next assignment that applies).
  const groupActs = acting.size > 0 && assignments.some((a) => a.level === 'device_group')
    && contributing.some((c) => c.sourceLevel === 'device_group' && acting.has(c.monitorId));
  let actingContributing = contributing;
  if (groupActs) {
    const executing = await keepExecutionGroupAssignments(deviceId, assignments, executor, set);
    if (executing.length !== assignments.length) {
      actingContributing = selectContributingAttachments({ assignments: executing, byPolicy, inheritanceByPolicy });
    }
  }

  const candidates = new Map<string, MonitorCandidate[]>();
  const collect = (list: MonitorCandidate[], keep: (monitorId: string) => boolean) => {
    for (const candidate of list) {
      if (!keep(candidate.monitorId)) continue;
      const entries = candidates.get(candidate.monitorId) ?? [];
      entries.push(candidate);
      candidates.set(candidate.monitorId, entries);
    }
  };
  collect(contributing, (monitorId) => !acting.has(monitorId));
  collect(actingContributing, (monitorId) => acting.has(monitorId));

  const monitors = [...candidates.values()].map((list) => {
    const winner = pickWinner(list);
    return {
      monitorId: winner.monitorId,
      enabled: winner.enabled,
      overrides: winner.overrides,
      sourcePolicyId: winner.sourcePolicyId,
      sourceLevel: winner.sourceLevel,
      inheritedFromParent: winner.inheritedFromParent,
    };
  });
  return { kind: 'resolved', monitors };
}

/**
 * Every monitor that applies to this device, winner-per-monitor.
 *
 * Disabled winners are RETURNED, not filtered: the sweep filters them out, but
 * the API's "which monitors apply to this device" view has to be able to show
 * that a site policy explicitly turned one off.
 */
export async function resolveMonitorsForDevice(
  deviceId: string,
  executor: DbExecutor = db,
  opts?: DevicePolicySetOpts,
  /**
   * Resolve every monitor as one that acts: a `device_group` assignment
   * counts only where the device executes in the group. For a caller that
   * acts because of a monitor's alert (`alertRuleGroupReach.ts`).
   */
  resolveOptions: {
    everyMonitorActs?: boolean;
    /** With `opts.policySet`: the attachments a batch already read (`monitorBatchResolver.ts`, #14572). */
    attachments?: MonitorAttachmentRows;
  } = {},
): Promise<MonitorResolution> {
  const everyMonitorActs = resolveOptions.everyMonitorActs ?? false;
  // The heartbeat (#8053 W1a-1) and the alert evaluation (#14571) pass what they read; other callers read below.
  const passed = hierarchyFor(deviceId, opts);
  const set = policySetFor(deviceId, opts);
  if (set) {
    requireFeatureRead(set, 'monitors');
    if (!set.hierarchy.org) return { kind: 'device_missing' };
    // Group candidates: the stored groups and the groups a person admitted the device to.
    const applicable = applicableCandidates(withAdmittedGroups(set), MONITOR_APPLICABILITY);
    // Exact, statement-free: no effective monitors link => no attachment rows.
    if (!applicable.some((c) => c.links.monitors)) return { kind: 'resolved', monitors: [] };
    return monitorsFromAssignments(deviceId, applicable.map((c) => ({
      policyId: c.policyId, parentPolicyId: c.parentPolicyId, level: c.level, targetId: c.targetId, priority: c.priority, createdAt: c.assignmentCreatedAt,
    })), executor, everyMonitorActs, set, resolveOptions.attachments);
  }
  const [device] = passed
    ? [{ id: passed.deviceId, orgId: passed.orgId, siteId: passed.siteId, deviceRole: passed.deviceRole, osType: passed.osType }]
    : await executor
      .select({
        id: devices.id,
        orgId: devices.orgId,
        siteId: devices.siteId,
        deviceRole: devices.deviceRole,
        osType: devices.osType,
      })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);
  if (!device) return { kind: 'device_missing' };

  const [org] = passed
    ? (passed.org ? [{ partnerId: passed.org.partnerId, type: passed.org.type }] : [])
    : await executor
      .select({ partnerId: organizations.partnerId, type: organizations.type })
      .from(organizations)
      .where(eq(organizations.id, device.orgId))
      .limit(1);
  // Without the org row the partner-level assignments and partner-wide
  // monitors below silently drop out, so a partial answer would pass for
  // "resolved". Report it as unresolvable, like a vanished device (#2949).
  if (!org) return { kind: 'device_missing' };

  // The stored groups and the groups a person admitted the device to.
  const groupIds = await candidateGroupIdsForDevice(deviceId, passed, executor);

  const targetConditions = [
    and(eq(configPolicyAssignments.level, 'device'), eq(configPolicyAssignments.targetId, deviceId))!,
    and(
      eq(configPolicyAssignments.level, 'organization'),
      eq(configPolicyAssignments.targetId, device.orgId),
    )!,
  ];
  if (groupIds.length > 0) {
    targetConditions.push(
      and(
        eq(configPolicyAssignments.level, 'device_group'),
        inArray(configPolicyAssignments.targetId, groupIds),
      )!,
    );
  }
  if (device.siteId) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'site'), eq(configPolicyAssignments.targetId, device.siteId))!,
    );
  }
  // A partner-level assignment must never reach an ephemeral Quick Support
  // device — the hidden quick_support org is a stranger's own machine mid
  // support session, not fleet the partner authored partner-wide policies
  // against. Same exclusion as monitorScriptWorker.ts's partner-wide fan-out.
  // Same for a device parked in its partner's holding org: not managed yet.
  if (org?.partnerId && !isQuickSupportOrgType(org.type) && !isUnassignedPoolOrgType(org.type)) {
    targetConditions.push(
      and(
        eq(configPolicyAssignments.level, 'partner'),
        eq(configPolicyAssignments.targetId, org.partnerId),
      )!,
    );
  }

  const assignments = await executor
    .select({
      policyId: configurationPolicies.id,
      parentPolicyId: configurationPolicies.parentPolicyId,
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      priority: configPolicyAssignments.priority,
      createdAt: configPolicyAssignments.createdAt,
    })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
        // Org-owned policies for this device's org, OR partner-wide policies
        // (org_id NULL) for this device's partner. RLS is the real boundary;
        // this is the app-layer mirror of it.
        org?.partnerId
          ? sql`(${configurationPolicies.orgId} = ${device.orgId} OR (${configurationPolicies.orgId} IS NULL AND ${configurationPolicies.partnerId} = ${org.partnerId}))`
          : eq(configurationPolicies.orgId, device.orgId),
      ),
    )
    .where(and(
      sql`(${sql.join(targetConditions, sql` OR `)})`,
      ...buildRoleOsFilterConditions(device),
    ))
    .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id));

  return monitorsFromAssignments(deviceId, assignments, executor, everyMonitorActs);
}

export async function resolveMonitorOverrideForDevice(
  deviceId: string,
  monitorId: string,
  executor: DbExecutor = db,
): Promise<Record<string, unknown> | null> {
  const resolution = await resolveMonitorsForDevice(deviceId, executor);
  if (resolution.kind === 'device_missing') return null;
  return resolution.monitors.find((m) => m.monitorId === monitorId)?.overrides ?? null;
}
