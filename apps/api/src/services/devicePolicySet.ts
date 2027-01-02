/**
 * A device's candidate configuration-policy assignments for every feature the
 * agent heartbeat delivers, read in ONE statement (#8142, scaling W03 / W1a-2).
 *
 * Before this, each of ten heartbeat resolvers ran its own assignment query
 * (ten statements per beat). The set is a SUPERSET of every one of them:
 * ownership = the device's org OR its partner's partner-wide policies (raw
 * partner), targets = device / site / org / its stored and admitted groups /
 * its partner (raw), NO role/OS predicate. `applicableCandidates` matches a
 * group assignment on the stored groups (the protective resolvers' rule); the
 * execution-gated resolvers select theirs through
 * `executionGatedAssignments.ts`. Each resolver then applies ITS OWN rules in TypeScript
 * (`applicableCandidates` with its `ApplicabilityRule`, plus whatever filtering
 * and ranking it already did) and must produce exactly what its own SQL did —
 * the parity suite proves that per resolver against real Postgres.
 *
 * Tenancy: the heartbeat loads this inside an ORG-scoped context
 * (accessibleOrgIds [deviceOrg], currentPartnerId = the device's partner), so
 * RLS — not the WHERE clause below — bounds every row to the device's own org
 * plus its own partner's partner-wide rows (the SELECT-only
 * *_partner_wide_select branches). The selectors only decide which of the
 * tenant's own assignments target THIS device. A set is for ONE device:
 * `policySetFor` throws when a resolver for device A is handed B's set.
 *
 * Settings: the five 1:1 settings tables are LEFT JOINed per feature type; a
 * null sub-object means "no settings row", which every inner-joining resolver
 * treats as "this candidate does not exist" — never as defaults.
 *
 * A set may be read for fewer features (`featureTypes`): the alert evaluation's
 * (`alertEvaluationPolicySet.ts`, #14571) carries only `monitors` and
 * `maintenance`. `requireFeatureRead` refuses a resolver whose feature the set
 * was not read for, so "not read" can never pass for "no policy".
 *
 * Order: assignment created_at, id, then link feature_type. Ranking ties that
 * today's SQL left to plan order are therefore won by the earliest assignment
 * (the legacy queries got the same ORDER BY, so both paths agree).
 */
import { and, asc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import {
  configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
  configPolicyEventLogSettings,
  configPolicyHardwareMonitoringSettings,
  configPolicyMaintenanceSettings,
  configPolicyOnedriveSettings,
  configPolicyPatchSettings,
  configPolicyTimeSyncSettings,
  configurationPolicies,
  patchPolicies,
} from '../db/schema';
import type { DeviceHierarchy, DeviceHierarchyOpts } from './deviceHierarchy';
import type { DbExecutor } from './monitors/monitorCompiler';
import { isQuickSupportOrgType } from './quickSupportOrg';
import { isUnassignedPoolOrgType } from './unassignedPool/orgType';

/**
 * `security_agents` and `software_policy` ride the set as LINK PRESENCE ONLY
 * (#6958 PR E): no settings table is joined for them, so their nested settings
 * are always null. The derived software-service-watch resolver uses their
 * presence as an exact, statement-free pre-filter (a device none of whose
 * applicable policies carries either link can hold no compliance row the
 * worker wrote for it), keeping a typical beat at zero extra statements.
 */
export const POLICY_SET_FEATURE_TYPES = [
  'event_log', 'hardware_monitoring', 'helper', 'monitors', 'onedrive_helper',
  'pam', 'patch', 'security_agents', 'software_policy', 'time_sync', 'wake_on_lan', 'warranty',
] as const;
/**
 * Never read by the heartbeat's set: `maintenance` is read by the alert evaluation's
 * (`alertEvaluationPolicySet.ts`) and by `maintenanceWindowBatch.ts`, `automation`,
 * `security`, `system_protection` and `vulnerability` by `devicePolicySetBatch.ts`.
 */
export type PolicySetFeatureType = (typeof POLICY_SET_FEATURE_TYPES)[number] | 'automation' | 'maintenance' | 'security' | 'system_protection' | 'vulnerability';
export type PolicyAssignmentLevel = (typeof configPolicyAssignments.$inferSelect)['level'];

export type EventLogSettingsRow = Pick<typeof configPolicyEventLogSettings.$inferSelect,
  'id' | 'retentionDays' | 'maxEventsPerCycle' | 'collectCategories' | 'minimumLevel' | 'collectionIntervalMinutes' | 'rateLimitPerHour' | 'applicationProviders'>;
export type HardwareMonitoringSettingsRow = Pick<typeof configPolicyHardwareMonitoringSettings.$inferSelect,
  'id' | 'enabled' | 'pollIntervalMinutes' | 'diskHealthIntervalMinutes'>;
export type PatchSourceSettingsRow = Pick<typeof configPolicyPatchSettings.$inferSelect, 'id' | 'exclusiveWindowsUpdate'>;
/**
 * The update ring a patch link names (`patch_policies` by `featurePolicyId`),
 * joined into the set statement so the heartbeat's feature-update block costs
 * no extra statement. `featureUpdates` is the raw jsonb; the reader validates
 * it. Null when the link names no ring or RLS hides it.
 */
export type PatchRingRow = Pick<typeof patchPolicies.$inferSelect, 'id' | 'kind' | 'enabled' | 'partnerId' | 'featureUpdates'>;
export type TimeSyncSettingsRow = Pick<typeof configPolicyTimeSyncSettings.$inferSelect,
  'id' | 'enforceNtp' | 'ntpServers' | 'pollIntervalMinutes' | 'timezoneExpected' | 'pinnedTimezone' | 'timezoneAutoFix'>;
export type OnedriveSettingsRow = Pick<typeof configPolicyOnedriveSettings.$inferSelect,
  'id' | 'silentAccountConfig' | 'filesOnDemand' | 'kfmSilentOptIn' | 'kfmFolders' | 'kfmBlockOptOut' | 'tenantAssociationId' | 'restartOnChange'>;

export type MaintenanceSettingsRow = typeof configPolicyMaintenanceSettings.$inferSelect;

export interface PolicySetLink {
  /** The UNDERLYING link id (a parent's id for an inherited link). */
  readonly id: string;
  readonly featureType: PolicySetFeatureType;
  readonly featurePolicyId: string | null;
  readonly inlineSettings: unknown;
  readonly eventLog: EventLogSettingsRow | null;
  readonly hardwareMonitoring: HardwareMonitoringSettingsRow | null;
  readonly patch: PatchSourceSettingsRow | null;
  /** The patch link's update ring; optional so older fixtures need not carry it. */
  readonly ring?: PatchRingRow | null;
  readonly timeSync: TimeSyncSettingsRow | null;
  readonly onedrive: OnedriveSettingsRow | null;
  /** Only in a set read for `maintenance`. */
  readonly maintenance?: MaintenanceSettingsRow | null;
  /** The policy that carries the link (a parent's for an inherited link). Only in a batch-read set. */
  readonly sourcePolicyId?: string | null;
  /** Only in a batch-read set. */
  readonly updatedAt?: Date | null;
}

export interface PolicyCandidate {
  readonly assignmentId: string;
  readonly level: PolicyAssignmentLevel;
  readonly targetId: string;
  readonly priority: number;
  readonly roleFilter: readonly string[] | null;
  readonly osFilter: readonly string[] | null;
  readonly assignmentCreatedAt: Date;
  /** The ASSIGNED policy (never the parent a link was inherited from). */
  readonly policyId: string;
  readonly policyName: string;
  readonly policyOrgId: string | null;
  readonly policyPartnerId: string | null;
  readonly parentPolicyId: string | null;
  readonly links: Readonly<Partial<Record<PolicySetFeatureType, PolicySetLink>>>;
}

export interface DevicePolicySet {
  readonly deviceId: string;
  readonly hierarchy: DeviceHierarchy;
  readonly candidates: readonly PolicyCandidate[];
  /** The features the set was read for; absent = the heartbeat's (`POLICY_SET_FEATURE_TYPES`). */
  readonly featureTypes?: readonly PolicySetFeatureType[];
}

/** One row of the set statement (exported for tests). */
export interface PolicySetRow {
  assignmentId: string;
  level: PolicyAssignmentLevel;
  targetId: string;
  priority: number;
  roleFilter: string[] | null;
  osFilter: string[] | null;
  assignmentCreatedAt: Date;
  policyId: string;
  policyName: string;
  policyOrgId: string | null;
  policyPartnerId: string | null;
  parentPolicyId: string | null;
  linkId: string | null;
  featureType: PolicySetFeatureType | null;
  featurePolicyId: string | null;
  inlineSettings: unknown;
  eventLog: EventLogSettingsRow | null;
  hardwareMonitoring: HardwareMonitoringSettingsRow | null;
  patch: PatchSourceSettingsRow | null;
  ring?: PatchRingRow | null;
  timeSync: TimeSyncSettingsRow | null;
  onedrive: OnedriveSettingsRow | null;
  maintenance?: MaintenanceSettingsRow | null;
  sourcePolicyId?: string | null;
  linkUpdatedAt?: Date | null;
}

/** A left-joined nested object is present only when its primary key is. */
export function present<T extends { id: string | null }>(value: T | null): (T & { id: string }) | null {
  return value && value.id !== null ? (value as T & { id: string }) : null;
}

export async function loadDevicePolicySet(hierarchy: DeviceHierarchy, executor: DbExecutor = db): Promise<DevicePolicySet> {
  const rows = await policySetQuery(hierarchy, executor);
  return groupPolicySetRows(hierarchy, rows.map((r) => ({
    ...r,
    featureType: r.featureType as PolicySetFeatureType | null,
    eventLog: present(r.eventLog),
    hardwareMonitoring: present(r.hardwareMonitoring),
    patch: present(r.patch),
    ring: present(r.ring),
    timeSync: present(r.timeSync),
    onedrive: present(r.onedrive),
  })));
}

/**
 * Which assignments may target the device, and whose policies: the WHERE
 * clause of every set statement. A superset of each resolver's own rule
 * ({@link applicableCandidates} applies that).
 */
export function policySetScope(hierarchy: DeviceHierarchy): SQL {
  const partnerId = hierarchy.org?.partnerId ?? null;
  const ownership: SQL = partnerId
    ? sql`(${configurationPolicies.orgId} = ${hierarchy.orgId} OR (${configurationPolicies.orgId} IS NULL AND ${configurationPolicies.partnerId} = ${partnerId}))`
    : sql`${configurationPolicies.orgId} = ${hierarchy.orgId}`;
  const targets: SQL[] = [
    and(eq(configPolicyAssignments.level, 'device'), eq(configPolicyAssignments.targetId, hierarchy.deviceId))!,
    and(eq(configPolicyAssignments.level, 'site'), eq(configPolicyAssignments.targetId, hierarchy.siteId))!,
    and(eq(configPolicyAssignments.level, 'organization'), eq(configPolicyAssignments.targetId, hierarchy.orgId))!,
  ];
  // Stored groups, and the groups a person admitted the device to: the
  // execution-gated resolvers' candidates (`executionGatedAssignments.ts`).
  const groupIds = [...new Set([...hierarchy.groupIds, ...(hierarchy.admittedGroupIds ?? [])])];
  if (groupIds.length > 0) {
    targets.push(and(eq(configPolicyAssignments.level, 'device_group'), inArray(configPolicyAssignments.targetId, groupIds))!);
  }
  if (partnerId) {
    targets.push(and(eq(configPolicyAssignments.level, 'partner'), eq(configPolicyAssignments.targetId, partnerId))!);
  }
  return and(ownership, or(...targets))!;
}

/** The set statement, unexecuted — exported so the EXPLAIN probe in agentHotPathQueryBudget.integration.test.ts can EXPLAIN exactly it. */
export function policySetQuery(hierarchy: DeviceHierarchy, executor: DbExecutor = db) {
  const link = configPolicyEffectiveFeatureLinks;
  const ev = configPolicyEventLogSettings;
  const hw = configPolicyHardwareMonitoringSettings;
  const pt = configPolicyPatchSettings;
  const pp = patchPolicies;
  const ts = configPolicyTimeSyncSettings;
  const od = configPolicyOnedriveSettings;

  return executor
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
      eventLog: {
        id: ev.id, retentionDays: ev.retentionDays, maxEventsPerCycle: ev.maxEventsPerCycle,
        collectCategories: ev.collectCategories, minimumLevel: ev.minimumLevel,
        collectionIntervalMinutes: ev.collectionIntervalMinutes, rateLimitPerHour: ev.rateLimitPerHour,
        applicationProviders: ev.applicationProviders,
      },
      hardwareMonitoring: {
        id: hw.id, enabled: hw.enabled, pollIntervalMinutes: hw.pollIntervalMinutes, diskHealthIntervalMinutes: hw.diskHealthIntervalMinutes,
      },
      patch: { id: pt.id, exclusiveWindowsUpdate: pt.exclusiveWindowsUpdate },
      ring: { id: pp.id, kind: pp.kind, enabled: pp.enabled, partnerId: pp.partnerId, featureUpdates: pp.featureUpdates },
      timeSync: {
        id: ts.id, enforceNtp: ts.enforceNtp, ntpServers: ts.ntpServers, pollIntervalMinutes: ts.pollIntervalMinutes,
        timezoneExpected: ts.timezoneExpected, pinnedTimezone: ts.pinnedTimezone, timezoneAutoFix: ts.timezoneAutoFix,
      },
      onedrive: {
        id: od.id, silentAccountConfig: od.silentAccountConfig, filesOnDemand: od.filesOnDemand,
        kfmSilentOptIn: od.kfmSilentOptIn, kfmFolders: od.kfmFolders, kfmBlockOptOut: od.kfmBlockOptOut,
        tenantAssociationId: od.tenantAssociationId, restartOnChange: od.restartOnChange,
      },
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, and(
      eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
      eq(configurationPolicies.status, 'active'),
    ))
    .leftJoin(link, and(
      eq(link.configPolicyId, configurationPolicies.id),
      inArray(link.featureType, [...POLICY_SET_FEATURE_TYPES]),
    ))
    .leftJoin(ev, and(eq(ev.featureLinkId, link.id), eq(link.featureType, 'event_log')))
    .leftJoin(hw, and(eq(hw.featureLinkId, link.id), eq(link.featureType, 'hardware_monitoring')))
    .leftJoin(pt, and(eq(pt.featureLinkId, link.id), eq(link.featureType, 'patch')))
    // The patch link's update ring, for the heartbeat's feature-update block.
    // Partner-axis: the agent context sees its own partner's rings in place;
    // a row RLS hides joins as null, which the reader treats as block.
    .leftJoin(pp, and(eq(pp.id, link.featurePolicyId), eq(link.featureType, 'patch')))
    .leftJoin(ts, and(eq(ts.featureLinkId, link.id), eq(link.featureType, 'time_sync')))
    .leftJoin(od, and(eq(od.featureLinkId, link.id), eq(link.featureType, 'onedrive_helper')))
    .where(policySetScope(hierarchy))
    .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id), asc(link.featureType));
}

export function groupPolicySetRows(
  hierarchy: DeviceHierarchy,
  rows: readonly PolicySetRow[],
  featureTypes: readonly PolicySetFeatureType[] = POLICY_SET_FEATURE_TYPES,
): DevicePolicySet {
  const byAssignment = new Map<string, { row: PolicySetRow; links: Partial<Record<PolicySetFeatureType, PolicySetLink>> }>();
  for (const row of rows) {
    let entry = byAssignment.get(row.assignmentId);
    if (!entry) {
      entry = { row, links: {} };
      byAssignment.set(row.assignmentId, entry);
    }
    if (row.linkId === null || row.featureType === null) continue;
    if (entry.links[row.featureType]) {
      // Not reachable: (config_policy_id, feature_type) is unique and the view
      // only inherits a type the child lacks. Throwing takes the heartbeat's
      // set-error path (resolvers read their own), never a silent pick.
      throw new Error(`device policy set: two effective ${row.featureType} links for assignment ${row.assignmentId}`);
    }
    entry.links[row.featureType] = Object.freeze({
      id: row.linkId,
      featureType: row.featureType,
      featurePolicyId: row.featurePolicyId,
      inlineSettings: row.inlineSettings,
      eventLog: row.eventLog,
      hardwareMonitoring: row.hardwareMonitoring,
      patch: row.patch,
      ring: row.ring ?? null,
      timeSync: row.timeSync,
      onedrive: row.onedrive,
      maintenance: row.maintenance ?? null,
      sourcePolicyId: row.sourcePolicyId,
      updatedAt: row.linkUpdatedAt,
    });
  }
  const candidates = [...byAssignment.values()].map(({ row, links }) => Object.freeze({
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
    links: Object.freeze(links),
  }));
  return Object.freeze({ deviceId: hierarchy.deviceId, hierarchy, candidates: Object.freeze(candidates), featureTypes });
}

// ---------------------------------------------------------------- guard

export interface DevicePolicySetOpts extends DeviceHierarchyOpts {
  policySet?: DevicePolicySet;
}

export class DevicePolicySetMismatchError extends Error {
  constructor(readonly setDeviceId: string, readonly resolverDeviceId: string) {
    super(`device policy set for ${setDeviceId} was passed to a resolver for ${resolverDeviceId}`);
    this.name = 'DevicePolicySetMismatchError';
  }
}

export class DevicePolicySetFeatureNotReadError extends Error {
  constructor(readonly featureType: PolicySetFeatureType) {
    super(`device policy set was not read for ${featureType}`);
    this.name = 'DevicePolicySetFeatureNotReadError';
  }
}

/** Throws unless the set was read for `featureType`: its absence from the links would read as "no policy". */
export function requireFeatureRead(set: DevicePolicySet, featureType: PolicySetFeatureType): void {
  const read: readonly PolicySetFeatureType[] = set.featureTypes ?? POLICY_SET_FEATURE_TYPES;
  if (!read.includes(featureType)) throw new DevicePolicySetFeatureNotReadError(featureType);
}

/** The caller's set for `deviceId`, or undefined to make the resolver read its own. */
export function policySetFor(deviceId: string, opts: DevicePolicySetOpts | undefined): DevicePolicySet | undefined {
  const set = opts?.policySet;
  if (!set) return undefined;
  if (set.deviceId !== deviceId || set.hierarchy.deviceId !== deviceId) {
    throw new DevicePolicySetMismatchError(set.deviceId, deviceId);
  }
  if (opts?.hierarchy && opts.hierarchy !== set.hierarchy) {
    throw new DevicePolicySetMismatchError(set.deviceId, deviceId);
  }
  return set;
}

export function withPolicySet(set: DevicePolicySet | null, hierarchy: DeviceHierarchy | null): DevicePolicySetOpts | undefined {
  if (set) return { hierarchy: set.hierarchy, policySet: set };
  return hierarchy ? { hierarchy } : undefined;
}

// ------------------------------------------------------------ selectors

export interface ApplicabilityRule {
  /** Whose partner-wide policies the resolver admits. */
  ownership: 'orgOrPartner' | 'orgOrPartnerUnlessUnassignedPool' | 'orgOnly';
  /** Whether a `level='partner'` assignment targets this device. */
  partnerTarget: 'partner' | 'partnerUnlessUnassignedPool' | 'partnerUnlessQuickSupportOrUnassignedPool';
  /** 'sql' = the resolver's buildRoleOsFilterConditions predicate. */
  roleOs: 'none' | 'sql';
  /** The roles of which the role filter must name one; absent = the device's stored role. */
  deviceRoles?: (hierarchy: DeviceHierarchy) => readonly string[];
}

/**
 * Exactly `(filter IS NULL OR $v = ANY(filter))` for role and OS. Both columns
 * are required in the type, so a reader has to select them; a value that is
 * absent at run time is read as NULL.
 */
export function sqlRoleOsMatch(
  c: { roleFilter: readonly string[] | null; osFilter: readonly string[] | null },
  device: { deviceRole: string | null; osType: string | null },
): boolean {
  const roleOk = c.roleFilter == null || (device.deviceRole != null && c.roleFilter.includes(device.deviceRole));
  const osOk = c.osFilter == null || (device.osType != null && c.osFilter.includes(device.osType));
  return roleOk && osOk;
}

export function applicableCandidates(set: DevicePolicySet, rule: ApplicabilityRule): PolicyCandidate[] {
  const h = set.hierarchy;
  const rawPartner = h.org?.partnerId ?? null;
  const orgType = h.org?.type;
  const ownerPartner = rule.ownership === 'orgOnly'
    ? null
    : rule.ownership === 'orgOrPartnerUnlessUnassignedPool' && isUnassignedPoolOrgType(orgType) ? null : rawPartner;
  const targetPartner = rule.partnerTarget === 'partner'
    ? rawPartner
    : rule.partnerTarget === 'partnerUnlessUnassignedPool'
      ? (isUnassignedPoolOrgType(orgType) ? null : rawPartner)
      : (isQuickSupportOrgType(orgType) || isUnassignedPoolOrgType(orgType) ? null : rawPartner);

  return set.candidates.filter((c) => {
    const owned = c.policyOrgId === h.orgId
      || (ownerPartner !== null && c.policyOrgId === null && c.policyPartnerId === ownerPartner);
    if (!owned) return false;
    const targeted =
      (c.level === 'device' && c.targetId === h.deviceId)
      || (c.level === 'site' && c.targetId === h.siteId)
      || (c.level === 'organization' && c.targetId === h.orgId)
      || (c.level === 'device_group' && h.groupIds.includes(c.targetId))
      || (c.level === 'partner' && targetPartner !== null && c.targetId === targetPartner);
    if (!targeted) return false;
    return rule.roleOs === 'none'
      || (rule.deviceRoles?.(h) ?? [h.deviceRole]).some((deviceRole) => sqlRoleOsMatch(c, { deviceRole, osType: h.osType }));
  });
}

export function candidatesWithLink(
  set: DevicePolicySet,
  featureType: PolicySetFeatureType,
  rule: ApplicabilityRule,
): Array<{ candidate: PolicyCandidate; link: PolicySetLink }> {
  requireFeatureRead(set, featureType);
  return applicableCandidates(set, rule).flatMap((candidate) => {
    const link = candidate.links[featureType];
    return link ? [{ candidate, link }] : [];
  });
}
