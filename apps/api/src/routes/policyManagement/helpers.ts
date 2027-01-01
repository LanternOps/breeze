import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import {
  automationPolicies,
  automationPolicyCompliance,
  configPolicyEffectiveFeatureLinks,
  configPolicyFeatureLinks,
  configPolicyComplianceRules,
  configurationPolicies,
  devices,
} from '../../db/schema';
import { AuthContext, TargetType, targetTypeSchema, uuidRegex } from './schemas';

export { getPagination } from '../../utils/pagination';

export function ensureOrgAccess(orgId: string, auth: AuthContext) {
  if (typeof auth.canAccessOrg === 'function') {
    return auth.canAccessOrg(orgId);
  }

  if (auth.scope === 'system') {
    return true;
  }

  if (auth.scope === 'organization') {
    return auth.orgId === orgId;
  }

  if (auth.scope === 'partner') {
    const orgIds = auth.accessibleOrgIds ?? [];
    return orgIds.includes(orgId);
  }

  return false;
}

export async function getPolicyWithOrgCheck(policyId: string, auth: AuthContext) {
  const [policy] = await db
    .select()
    .from(automationPolicies)
    .where(eq(automationPolicies.id, policyId))
    .limit(1);

  if (!policy) {
    return null;
  }

  // Dual-ownership (#2129): org-owned rows keep the org check; partner-wide
  // rows (org_id NULL) are visible to system scope and to the owning partner's
  // own tokens. Org-scope tokens never see partner-wide templates (RLS is
  // stricter than this app-layer check, never looser).
  if (policy.orgId !== null) {
    if (!ensureOrgAccess(policy.orgId, auth)) {
      return null;
    }
    return policy;
  }

  if (auth.scope === 'system') {
    return policy;
  }

  if (auth.scope === 'partner' && auth.partnerId && policy.partnerId === auth.partnerId) {
    return policy;
  }

  return null;
}

/**
 * List-scoping condition for automation policies over a set of accessible
 * orgs (#2129 dual-ownership). When `includePartnerWide` is set, partner
 * tokens additionally see partner-wide templates (org_id NULL) owned by their
 * OWN partner. The branch is gated on scope === 'partner' because org tokens
 * also carry a partnerId yet never hold the partner RLS axis — RLS is
 * stricter than this app-layer condition, never looser.
 *
 * Returns undefined when nothing constrains the query (system scope) — and
 * ALSO when an org/partner caller has no visible axis at all, so callers must
 * short-circuit to an empty result instead of querying with undefined.
 */
export function automationPolicyOwnershipCondition(
  auth: AuthContext,
  orgIds: string[],
  includePartnerWide: boolean
): SQL | undefined {
  const orgCondition = orgIds.length > 0 ? inArray(automationPolicies.orgId, orgIds) : undefined;

  if (includePartnerWide && auth.scope === 'partner' && auth.partnerId) {
    const partnerCondition = and(
      isNull(automationPolicies.orgId),
      eq(automationPolicies.partnerId, auth.partnerId)
    ) as SQL;
    return orgCondition ? (or(orgCondition, partnerCondition) as SQL) : partnerCondition;
  }

  return orgCondition;
}

export function sanitizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function sanitizeUuidArray(value: unknown): string[] {
  return sanitizeStringArray(value).filter((item) => uuidRegex.test(item));
}

export function coerceTargetType(value: unknown, fallback: TargetType = 'all'): TargetType {
  const parsed = targetTypeSchema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

export function validateTargetIdsForType(targetType: string, targetIds: string[]): string | null {
  if (targetType === 'all') {
    return null;
  }

  if (targetIds.length === 0) {
    return 'targetIds are required when targetType is not all';
  }

  if (targetType === 'tags') {
    return null;
  }

  if (targetIds.some((id) => !uuidRegex.test(id))) {
    return `targetIds must be UUIDs when targetType is ${targetType}`;
  }

  return null;
}

export function normalizeTargets(payload: {
  targets?: unknown;
  targetType?: TargetType;
  targetIds?: string[];
}) {
  if (payload.targets && typeof payload.targets === 'object') {
    const rawTargets = payload.targets as Record<string, unknown>;
    const payloadTargetType = payload.targetType ?? 'all';
    const targetType = coerceTargetType(rawTargets.targetType, payloadTargetType);
    const candidateTargetIds = sanitizeStringArray(rawTargets.targetIds);
    const targetIds = candidateTargetIds.length > 0
      ? candidateTargetIds
      : sanitizeStringArray(payload.targetIds);

    const tags = sanitizeStringArray(rawTargets.tags);
    const normalizedTags = tags.length > 0
      ? tags
      : targetType === 'tags'
        ? targetIds
        : [];

    const normalized = {
      ...rawTargets,
      targetType,
      targetIds,
      deviceIds: sanitizeUuidArray(rawTargets.deviceIds),
      siteIds: sanitizeUuidArray(rawTargets.siteIds),
      groupIds: sanitizeUuidArray(rawTargets.groupIds),
      tags: normalizedTags,
    };

    if (normalized.deviceIds.length === 0 && targetType === 'devices') {
      normalized.deviceIds = sanitizeUuidArray(targetIds);
    }
    if (normalized.siteIds.length === 0 && targetType === 'sites') {
      normalized.siteIds = sanitizeUuidArray(targetIds);
    }
    if (normalized.groupIds.length === 0 && targetType === 'groups') {
      normalized.groupIds = sanitizeUuidArray(targetIds);
    }

    return normalized;
  }

  const targetType = payload.targetType ?? 'all';
  const targetIds = sanitizeStringArray(payload.targetIds);

  return {
    targetType,
    targetIds,
    deviceIds: targetType === 'devices' ? sanitizeUuidArray(targetIds) : [],
    siteIds: targetType === 'sites' ? sanitizeUuidArray(targetIds) : [],
    groupIds: targetType === 'groups' ? sanitizeUuidArray(targetIds) : [],
    tags: targetType === 'tags' ? targetIds : [],
  };
}

export function resolveTargetInfo(targets: unknown): { targetType: string; targetIds: string[] } {
  if (!targets || typeof targets !== 'object') {
    return { targetType: 'all', targetIds: [] };
  }

  const rawTargets = targets as Record<string, unknown>;
  const explicitType = typeof rawTargets.targetType === 'string' ? rawTargets.targetType : undefined;
  const explicitIds = sanitizeStringArray(rawTargets.targetIds);

  if (explicitType) {
    return {
      targetType: explicitType,
      targetIds: explicitIds,
    };
  }

  const deviceIds = sanitizeUuidArray(rawTargets.deviceIds);
  const siteIds = sanitizeUuidArray(rawTargets.siteIds);
  const groupIds = sanitizeUuidArray(rawTargets.groupIds);
  const tags = sanitizeStringArray(rawTargets.tags);

  if (deviceIds.length > 0) return { targetType: 'devices', targetIds: deviceIds };
  if (siteIds.length > 0) return { targetType: 'sites', targetIds: siteIds };
  if (groupIds.length > 0) return { targetType: 'groups', targetIds: groupIds };
  if (tags.length > 0) return { targetType: 'tags', targetIds: tags };

  return { targetType: 'all', targetIds: [] };
}

export function buildComplianceSummary(rows: Array<{ status: string; count: number }>) {
  let compliant = 0;
  let nonCompliant = 0;
  let pending = 0;
  let error = 0;

  for (const row of rows) {
    const count = Number(row.count);
    if (row.status === 'compliant') compliant += count;
    else if (row.status === 'non_compliant') nonCompliant += count;
    else if (row.status === 'pending') pending += count;
    else if (row.status === 'error') error += count;
  }

  const unknown = pending + error;
  const total = compliant + nonCompliant + unknown;

  return {
    total,
    compliant,
    nonCompliant,
    non_compliant: nonCompliant,
    unknown,
    pending,
    error,
  };
}

/**
 * Status counts over every result that matches, not over one page of them.
 * `joinDevices` when the condition reads a `devices` column.
 */
export async function countResultsByStatus(where: SQL | undefined, joinDevices: boolean) {
  const counts = { status: automationPolicyCompliance.status, count: sql<number>`count(*)` };
  return joinDevices
    ? db
      .select(counts)
      .from(automationPolicyCompliance)
      .innerJoin(devices, eq(automationPolicyCompliance.deviceId, devices.id))
      .where(where)
      .groupBy(automationPolicyCompliance.status)
    : db
      .select(counts)
      .from(automationPolicyCompliance)
      .where(where)
      .groupBy(automationPolicyCompliance.status);
}

type PolicyViolation = {
  policyId: string;
  policyName: string;
  ruleName: string;
  message: string;
};

export function extractViolationsFromComplianceDetails(
  details: unknown,
  policyId: string,
  policyName: string
): PolicyViolation[] {
  if (!details || typeof details !== 'object') {
    return [{
      policyId,
      policyName,
      ruleName: 'Policy evaluation',
      message: 'Device is non-compliant with this policy.',
    }];
  }

  const detailsRecord = details as Record<string, unknown>;
  if (!Array.isArray(detailsRecord.ruleResults)) {
    return [{
      policyId,
      policyName,
      ruleName: 'Policy evaluation',
      message: 'Device is non-compliant with this policy.',
    }];
  }

  const failedViolations = detailsRecord.ruleResults
    .flatMap((ruleResult): PolicyViolation[] => {
      if (!ruleResult || typeof ruleResult !== 'object') {
        return [];
      }

      const typedResult = ruleResult as Record<string, unknown>;
      if (typedResult.passed !== false) {
        return [];
      }

      const ruleType = typeof typedResult.ruleType === 'string' && typedResult.ruleType.length > 0
        ? typedResult.ruleType
        : 'Policy rule';
      const message = typeof typedResult.message === 'string' && typedResult.message.length > 0
        ? typedResult.message
        : 'Device failed a policy rule.';

      return [{
        policyId,
        policyName,
        ruleName: ruleType,
        message,
      }];
    });

  if (failedViolations.length === 0) {
    return [{
      policyId,
      policyName,
      ruleName: 'Policy evaluation',
      message: 'Device is non-compliant with this policy.',
    }];
  }

  const deduped = new Map<string, PolicyViolation>();
  for (const violation of failedViolations) {
    const key = `${violation.policyId}:${violation.ruleName}:${violation.message}`;
    deduped.set(key, violation);
  }
  return Array.from(deduped.values());
}

export function normalizePolicyResponse(
  policy: typeof automationPolicies.$inferSelect,
  compliance?: ReturnType<typeof buildComplianceSummary>,
  remediationScript?: { id: string; name: string } | null
) {
  const targetInfo = resolveTargetInfo(policy.targets);
  const rulesCount = Array.isArray(policy.rules) ? policy.rules.length : 0;

  return {
    ...policy,
    enforcementLevel: policy.enforcement,
    targetType: targetInfo.targetType,
    targetIds: targetInfo.targetIds,
    rulesCount,
    compliance: compliance ?? {
      total: 0,
      compliant: 0,
      nonCompliant: 0,
      non_compliant: 0,
      unknown: 0,
      pending: 0,
      error: 0,
    },
    remediationScript: remediationScript ?? null,
  };
}

/**
 * Site predicate for aggregate queries on automation_policy_compliance that do
 * not join devices. Compliance totals describe devices, so restricted callers
 * must use the same site scope as the detailed device list (#4880).
 * null/undefined means unrestricted; callers short-circuit on [] (deny-all)
 * before reaching this.
 */
export function complianceSiteCondition(allowedSiteIds?: string[] | null): SQL | undefined {
  if (!allowedSiteIds) return undefined;
  return sql`exists (
    select 1 from ${devices}
    where ${devices.id} = ${automationPolicyCompliance.deviceId}
      and ${inArray(devices.siteId, allowedSiteIds)}
  )`;
}

/**
 * Exact-device predicate for aggregate queries on automation_policy_compliance.
 *
 * The site axis above is not a substitute (#6096): a device-LESS AI analysis run
 * carries `allowedDeviceIds` with NO `allowedSiteIds`, so a site-only narrowing
 * leaves it reading fleet-wide counts. null/undefined means unrestricted; an
 * empty allowlist compiles to a predicate that matches nothing (callers
 * short-circuit before reaching it, but the fallback must fail closed).
 */
export function complianceDeviceCondition(
  allowedDeviceIds?: readonly string[] | null
): SQL | undefined {
  if (!allowedDeviceIds) return undefined;
  return inArray(automationPolicyCompliance.deviceId, [...allowedDeviceIds]);
}

/**
 * A result counts for a policy of an organization only while the device is in
 * that organization, as on the policy's own tab. For totals over links the
 * policies define themselves; a partner-wide policy has no organization.
 */
export function resultInPolicyOrg(): SQL {
  return sql`exists (
    select 1 from ${configPolicyFeatureLinks}
    inner join ${configurationPolicies} on ${configurationPolicies.id} = ${configPolicyFeatureLinks.configPolicyId}
    where ${configPolicyFeatureLinks.id} = ${automationPolicyCompliance.configPolicyId}
      and (${configurationPolicies.orgId} is null or ${complianceDeviceInOrg(configurationPolicies.orgId)})
  )`;
}

/** Results on the devices of one organization, for a query that does not join devices. */
export function complianceDeviceInOrg(orgId: string | typeof configurationPolicies.orgId): SQL {
  return sql`exists (
    select 1 from ${devices}
    where ${devices.id} = ${automationPolicyCompliance.deviceId}
      and ${devices.orgId} = ${orgId}
  )`;
}

/**
 * Per-policy compliance summaries for legacy automation policies.
 * @param allowedSiteIds Site allowlist from the caller's permissions; only
 *   devices in these sites are counted. null/undefined = unrestricted, [] = none.
 */
export async function getPolicyComplianceMap(policyIds: string[], allowedSiteIds?: string[] | null) {
  if (policyIds.length === 0 || allowedSiteIds?.length === 0) {
    return new Map<string, ReturnType<typeof buildComplianceSummary>>();
  }

  const rows = await db
    .select({
      policyId: automationPolicyCompliance.policyId,
      status: automationPolicyCompliance.status,
      count: sql<number>`count(*)`,
    })
    .from(automationPolicyCompliance)
    .where(and(
      inArray(automationPolicyCompliance.policyId, policyIds),
      complianceSiteCondition(allowedSiteIds)
    ))
    .groupBy(automationPolicyCompliance.policyId, automationPolicyCompliance.status);

  const grouped = new Map<string, Array<{ status: string; count: number }>>();
  for (const row of rows) {
    if (!row.policyId) continue;
    const policyRows = grouped.get(row.policyId) ?? [];
    policyRows.push({ status: row.status, count: Number(row.count) });
    grouped.set(row.policyId, policyRows);
  }

  const complianceMap = new Map<string, ReturnType<typeof buildComplianceSummary>>();
  for (const [policyId, policyRows] of grouped.entries()) {
    complianceMap.set(policyId, buildComplianceSummary(policyRows));
  }

  return complianceMap;
}

/**
 * Distinct-device compliance overview across legacy policies and config-policy
 * feature links (#8967). `automation_policy_compliance` holds one row per
 * (policy, device), so summing per-policy totals counts a device once per
 * policy that targets it. Here each device is counted once at its worst status:
 * non_compliant > pending/error (unknown) > compliant.
 * @param allowedSiteIds null/undefined = unrestricted, [] = none.
 */
export async function getDistinctDeviceCompliance(
  policyIds: string[],
  featureLinkIds: string[],
  allowedSiteIds?: string[] | null
) {
  const empty = { total: 0, compliant: 0, nonCompliant: 0, unknown: 0 };
  if ((policyIds.length === 0 && featureLinkIds.length === 0) || allowedSiteIds?.length === 0) {
    return empty;
  }

  const sources: SQL[] = [];
  if (policyIds.length > 0) {
    sources.push(inArray(automationPolicyCompliance.policyId, policyIds));
  }
  if (featureLinkIds.length > 0) {
    sources.push(and(
      currentConfigRuleResult(),
      resultInPolicyOrg(),
      inArray(automationPolicyCompliance.configPolicyId, featureLinkIds)
    ) as SQL);
  }

  const rows = await db
    .select({
      deviceId: automationPolicyCompliance.deviceId,
      status: automationPolicyCompliance.status,
    })
    .from(automationPolicyCompliance)
    .where(and(or(...sources), complianceSiteCondition(allowedSiteIds)))
    .groupBy(automationPolicyCompliance.deviceId, automationPolicyCompliance.status);

  // 2 = non_compliant, 1 = unknown (pending/error), 0 = compliant
  const worst = new Map<string, number>();
  for (const row of rows) {
    const rank = row.status === 'non_compliant' ? 2 : row.status === 'compliant' ? 0 : 1;
    const prev = worst.get(row.deviceId);
    if (prev === undefined || rank > prev) worst.set(row.deviceId, rank);
  }

  const result = { ...empty };
  for (const rank of worst.values()) {
    result.total += 1;
    if (rank === 2) result.nonCompliant += 1;
    else if (rank === 1) result.unknown += 1;
    else result.compliant += 1;
  }
  return result;
}

// ============================================
// Config Policy Compliance Helpers
// ============================================

export type ConfigPolicyComplianceInfo = {
  configPolicyId: string;
  configPolicyName: string;
  featureLinkId: string;
  complianceRuleId: string;
  complianceRuleName: string;
  enforcementLevel: string;
};

/**
 * Fetches config policy compliance rule metadata for config policies within the given org IDs.
 * Returns a map keyed by featureLinkId (which is stored as configPolicyId in automationPolicyCompliance).
 */
export async function getConfigPolicyComplianceRuleInfo(
  orgIds: string[]
): Promise<Map<string, ConfigPolicyComplianceInfo[]>> {
  if (orgIds.length === 0) {
    return new Map();
  }

  const rows = await db
    .select({
      configPolicyId: configurationPolicies.id,
      configPolicyName: configurationPolicies.name,
      featureLinkId: configPolicyFeatureLinks.id,
      complianceRuleId: configPolicyComplianceRules.id,
      complianceRuleName: configPolicyComplianceRules.name,
      enforcementLevel: configPolicyComplianceRules.enforcementLevel,
    })
    .from(configPolicyComplianceRules)
    .innerJoin(
      configPolicyFeatureLinks,
      eq(configPolicyComplianceRules.featureLinkId, configPolicyFeatureLinks.id)
    )
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active')
      )
    )
    .where(inArray(configurationPolicies.orgId, orgIds));

  const infoMap = new Map<string, ConfigPolicyComplianceInfo[]>();
  for (const row of rows) {
    const existing = infoMap.get(row.featureLinkId) ?? [];
    existing.push({
      configPolicyId: row.configPolicyId,
      configPolicyName: row.configPolicyName,
      featureLinkId: row.featureLinkId,
      complianceRuleId: row.complianceRuleId,
      complianceRuleName: row.complianceRuleName,
      enforcementLevel: row.enforcementLevel,
    });
    infoMap.set(row.featureLinkId, existing);
  }

  return infoMap;
}

/**
 * Gets aggregate compliance stats for config policy compliance rows (those with policyId IS NULL
 * and configPolicyId IS NOT NULL), scoped to a set of featureLinkIds.
 * @param allowedSiteIds Site allowlist from the caller's permissions; only
 *   devices in these sites are counted. null/undefined = unrestricted, [] = none.
 * @param allowedDeviceIds Exact-device allowlist (`auth.allowedDeviceIds`, set
 *   only for AI agent runs); only these devices are counted. null/undefined =
 *   unrestricted, [] = none. Intersected with the site allowlist.
 */
export async function getConfigPolicyComplianceStats(
  featureLinkIds: string[],
  allowedSiteIds?: string[] | null,
  allowedDeviceIds?: readonly string[] | null
): Promise<{
  complianceRows: Array<{ status: string; count: number }>;
  byFeatureLink: Map<string, ReturnType<typeof buildComplianceSummary>>;
}> {
  if (featureLinkIds.length === 0 || allowedSiteIds?.length === 0 || allowedDeviceIds?.length === 0) {
    return {
      complianceRows: [],
      byFeatureLink: new Map(),
    };
  }

  const rows = await db
    .select({
      configPolicyId: automationPolicyCompliance.configPolicyId,
      status: automationPolicyCompliance.status,
      count: sql<number>`count(*)`,
    })
    .from(automationPolicyCompliance)
    .where(
      and(
        currentConfigRuleResult(),
        resultInPolicyOrg(),
        inArray(automationPolicyCompliance.configPolicyId, featureLinkIds),
        complianceSiteCondition(allowedSiteIds),
        complianceDeviceCondition(allowedDeviceIds)
      )
    )
    .groupBy(automationPolicyCompliance.configPolicyId, automationPolicyCompliance.status);

  // Aggregate totals
  const aggregateMap = new Map<string, number>();
  const byFeatureLinkGrouped = new Map<string, Array<{ status: string; count: number }>>();

  for (const row of rows) {
    if (!row.configPolicyId) continue;
    const count = Number(row.count);

    // Aggregate across all feature links
    aggregateMap.set(row.status, (aggregateMap.get(row.status) ?? 0) + count);

    // Per feature link
    const featureLinkRows = byFeatureLinkGrouped.get(row.configPolicyId) ?? [];
    featureLinkRows.push({ status: row.status, count });
    byFeatureLinkGrouped.set(row.configPolicyId, featureLinkRows);
  }

  const complianceRows = Array.from(aggregateMap.entries()).map(([status, count]) => ({
    status,
    count,
  }));

  const byFeatureLink = new Map<string, ReturnType<typeof buildComplianceSummary>>();
  for (const [featureLinkId, statusRows] of byFeatureLinkGrouped.entries()) {
    byFeatureLink.set(featureLinkId, buildComplianceSummary(statusRows));
  }

  return { complianceRows, byFeatureLink };
}

/**
 * Compliance per configuration policy, keyed by policy id, with the rules the
 * policy inherits (`config_policy_effective_feature_links`). For a policy of an
 * organization, results count only on that organization's devices, as on the
 * policy's own tab: an inherited link is shared with the sibling policies of
 * its parent, and a device can move to another organization.
 * @param allowedSiteIds null/undefined = unrestricted, [] = none.
 * @param allowedDeviceIds Exact-device allowlist, intersected with the sites.
 */
export async function getConfigPolicyComplianceByPolicy(
  policyIds: string[],
  allowedSiteIds?: string[] | null,
  allowedDeviceIds?: readonly string[] | null
): Promise<Map<string, ReturnType<typeof buildComplianceSummary>>> {
  if (policyIds.length === 0 || allowedSiteIds?.length === 0 || allowedDeviceIds?.length === 0) {
    return new Map();
  }

  const rows = await db
    .select({
      policyId: configPolicyEffectiveFeatureLinks.configPolicyId,
      status: automationPolicyCompliance.status,
      count: sql<number>`count(*)`,
    })
    .from(automationPolicyCompliance)
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      eq(configPolicyEffectiveFeatureLinks.id, automationPolicyCompliance.configPolicyId)
    )
    .innerJoin(
      configurationPolicies,
      eq(configurationPolicies.id, configPolicyEffectiveFeatureLinks.configPolicyId)
    )
    .where(and(
      inArray(configPolicyEffectiveFeatureLinks.configPolicyId, policyIds),
      currentConfigRuleResult(),
      or(
        isNull(configurationPolicies.orgId),
        complianceDeviceInOrg(configurationPolicies.orgId)
      ),
      complianceSiteCondition(allowedSiteIds),
      complianceDeviceCondition(allowedDeviceIds)
    ))
    .groupBy(configPolicyEffectiveFeatureLinks.configPolicyId, automationPolicyCompliance.status);

  const grouped = new Map<string, Array<{ status: string; count: number }>>();
  for (const row of rows) {
    const policyRows = grouped.get(row.policyId) ?? [];
    policyRows.push({ status: row.status, count: Number(row.count) });
    grouped.set(row.policyId, policyRows);
  }
  return new Map(Array.from(grouped, ([policyId, policyRows]) => [policyId, buildComplianceSummary(policyRows)]));
}

/**
 * Fetches non-compliant config policy compliance rows with device info, scoped to featureLinkIds.
 * @param allowedSiteIds Site allowlist from the caller's permissions; only
 *   devices in these sites are returned. null/undefined = unrestricted, [] = none.
 */
export async function getConfigPolicyNonCompliantDevices(
  featureLinkIds: string[],
  ruleInfoMap: Map<string, ConfigPolicyComplianceInfo[]>,
  allowedSiteIds?: string[] | null
) {
  if (featureLinkIds.length === 0 || allowedSiteIds?.length === 0) {
    return [];
  }

  const violationRows = await db
    .select({
      configPolicyId: automationPolicyCompliance.configPolicyId,
      configItemName: automationPolicyCompliance.configItemName,
      status: automationPolicyCompliance.status,
      details: automationPolicyCompliance.details,
      lastCheckedAt: automationPolicyCompliance.lastCheckedAt,
      deviceId: devices.id,
      hostname: devices.hostname,
      displayName: devices.displayName,
    })
    .from(automationPolicyCompliance)
    .innerJoin(devices, eq(automationPolicyCompliance.deviceId, devices.id))
    .where(
      and(
        currentConfigRuleResult(),
        resultInPolicyOrg(),
        inArray(automationPolicyCompliance.configPolicyId, featureLinkIds),
        eq(automationPolicyCompliance.status, 'non_compliant'),
        allowedSiteIds ? inArray(devices.siteId, allowedSiteIds) : undefined
      )
    );

  const deviceMap = new Map<string, {
    deviceId: string;
    deviceName: string;
    displayName: string | null;
    status: 'non_compliant';
    violations: Array<{
      policyId: string;
      policyName: string;
      ruleName: string;
      message: string;
    }>;
    lastCheckedAt: string;
  }>();

  for (const row of violationRows) {
    if (!row.configPolicyId) continue;

    const ruleInfos = ruleInfoMap.get(row.configPolicyId) ?? [];
    // Find the matching rule info by configItemName
    const matchingInfo = ruleInfos.find((info) => info.complianceRuleName === row.configItemName);
    const policyName = matchingInfo?.configPolicyName ?? 'Configuration Policy';
    const ruleName = row.configItemName ?? 'Compliance rule';
    const policyIdForDisplay = matchingInfo?.configPolicyId ?? row.configPolicyId;

    const existing = deviceMap.get(row.deviceId) ?? {
      deviceId: row.deviceId,
      deviceName: row.hostname,
      displayName: row.displayName,
      status: 'non_compliant' as const,
      violations: [],
      lastCheckedAt: row.lastCheckedAt?.toISOString() ?? new Date().toISOString(),
    };

    const violations = extractViolationsFromComplianceDetails(
      row.details,
      policyIdForDisplay,
      `${policyName}: ${ruleName}`
    );
    existing.violations.push(...violations);

    if (row.lastCheckedAt && row.lastCheckedAt.toISOString() > existing.lastCheckedAt) {
      existing.lastCheckedAt = row.lastCheckedAt.toISOString();
    }

    deviceMap.set(row.deviceId, existing);
  }

  return Array.from(deviceMap.values()).map((device) => {
    const dedupedViolations = Array.from(
      new Map(
        device.violations.map((violation) => [
          `${violation.policyId}:${violation.ruleName}:${violation.message}`,
          violation,
        ])
      ).values()
    );

    return {
      ...device,
      violations: dedupedViolations,
      violationCount: dedupedViolations.length,
    };
  });
}

/**
 * #12187: false when a config-axis `automation_policy_compliance` row is known
 * to be stale. Results are keyed by (feature link id, rule name), and a policy
 * save replaces its rule rows, so a removed or renamed rule leaves its old
 * result behind with nothing to delete it. Match on link + name, never rule id:
 * the rule id changes on every save, the name does not.
 *
 * Evaluated under the caller's own RLS context, and it FAILS OPEN: a result is
 * hidden only when the caller can read its feature link and that link has no
 * rule of that name. When the link is not readable the row is kept, because
 * under RLS "link deleted" and "link not readable by this session" look the
 * same. That matters for partner-wide policies: an org session reads them only
 * through the `*_partner_wide_select` branches, keyed on
 * `breeze_current_partner_id()`, so any caller without a current partner (for
 * example an org SSO session minted before #12246, until its next refresh)
 * cannot read them. Failing closed would hide their live partner-wide
 * violations. The cost is that results for a deleted policy, and stale
 * partner-wide results seen from such a session, still show (as before).
 */
export function configComplianceResultNotStale(): SQL {
  return sql`(
    EXISTS (
      SELECT 1 FROM ${configPolicyComplianceRules}
      WHERE ${configPolicyComplianceRules.featureLinkId} = ${automationPolicyCompliance.configPolicyId}
        AND ${configPolicyComplianceRules.name} = ${automationPolicyCompliance.configItemName}
    )
    OR NOT EXISTS (
      SELECT 1 FROM ${configPolicyFeatureLinks}
      WHERE ${configPolicyFeatureLinks.id} = ${automationPolicyCompliance.configPolicyId}
    )
  )`;
}

/**
 * The one condition for "a result of a configuration policy's current rule".
 * Every total and list of config-policy results uses it, so they agree on which
 * rules count. The caller adds the feature links, the policy's organization
 * (`resultInPolicyOrg` or `complianceDeviceInOrg`) and the sites.
 *
 * It does not ask whether the policy still covers the device: which policy wins
 * on a device is resolved per device (`resolveComplianceAssignmentForDevice`),
 * not in SQL. The last result of a device that left the policy still counts,
 * and the policy page and the docs say so.
 */
export function currentConfigRuleResult(): SQL {
  return and(
    isNull(automationPolicyCompliance.policyId),
    isNotNull(automationPolicyCompliance.configPolicyId),
    configComplianceResultNotStale()
  ) as SQL;
}

/**
 * Gets config policy compliance results for a specific device. Results of
 * rules removed or renamed in a readable policy are left out (#12187).
 *
 * Each row names the policy that its rule is written in, also one for all
 * organizations or one that is not active now. The joins run in the caller's
 * own context: a policy it cannot read leaves the three fields null, and the
 * result stays.
 */
export async function getConfigPolicyComplianceForDevice(
  deviceId: string,
  orgIds: string[]
) {
  if (orgIds.length === 0) {
    return { rows: [], ruleInfoMap: new Map<string, ConfigPolicyComplianceInfo[]>() };
  }

  const results = await db
    .select({
      id: automationPolicyCompliance.id,
      policyId: automationPolicyCompliance.policyId,
      configPolicyId: automationPolicyCompliance.configPolicyId,
      configurationPolicyId: configurationPolicies.id,
      configurationPolicyName: configurationPolicies.name,
      configurationPolicyOrgId: configurationPolicies.orgId,
      configItemName: automationPolicyCompliance.configItemName,
      deviceId: automationPolicyCompliance.deviceId,
      status: automationPolicyCompliance.status,
      details: automationPolicyCompliance.details,
      lastCheckedAt: automationPolicyCompliance.lastCheckedAt,
      remediationAttempts: automationPolicyCompliance.remediationAttempts,
      updatedAt: automationPolicyCompliance.updatedAt,
      deviceHostname: devices.hostname,
      deviceStatus: devices.status,
      deviceOsType: devices.osType,
    })
    .from(automationPolicyCompliance)
    .leftJoin(devices, eq(automationPolicyCompliance.deviceId, devices.id))
    .leftJoin(configPolicyFeatureLinks, eq(configPolicyFeatureLinks.id, automationPolicyCompliance.configPolicyId))
    .leftJoin(configurationPolicies, eq(configurationPolicies.id, configPolicyFeatureLinks.configPolicyId))
    .where(
      and(
        eq(automationPolicyCompliance.deviceId, deviceId),
        currentConfigRuleResult()
      )
    );

  const rows = results.map(({ configurationPolicyOrgId, ...row }) => ({
    ...row,
    configurationPolicyOwner: row.configurationPolicyId === null
      ? null
      : configurationPolicyOrgId === null ? 'partner' as const : 'organization' as const,
  }));

  // Get the featureLinkIds from the results and load rule info
  const featureLinkIds = [...new Set(rows.map((r) => r.configPolicyId).filter(Boolean) as string[])];
  const ruleInfoMap = featureLinkIds.length > 0
    ? await getConfigPolicyComplianceRuleInfo(orgIds)
    : new Map<string, ConfigPolicyComplianceInfo[]>();

  return { rows, ruleInfoMap };
}
