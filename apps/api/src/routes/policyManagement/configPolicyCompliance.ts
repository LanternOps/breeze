import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import {
  automationPolicyCompliance,
  configPolicyComplianceRules,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  devices,
  organizations,
} from '../../db/schema';
import { withoutObservedStateValues } from '../../services/complianceRuleResults';
import { policyReadCondition } from '../../services/configPolicyReadScope';
import type { AuthContext } from '../../middleware/auth';
import {
  buildComplianceSummary,
  countResultsByStatus,
  currentConfigRuleResult,
  ensureOrgAccess,
  extractViolationsFromComplianceDetails,
} from './helpers';

type ComplianceStatus = 'compliant' | 'non_compliant' | 'pending' | 'error';

type ComplianceRequest = {
  id: string;
  auth: AuthContext;
  /** null/undefined = every site, [] = none. */
  allowedSiteIds?: string[] | null;
  /** The organization of the request; read for a partner-wide policy only. */
  orgId?: string;
  status?: ComplianceStatus;
  page: number;
  limit: number;
  offset: number;
};

const NOT_FOUND = { status: 404 as const, body: { error: 'Policy not found' } };

const fourNumbers = ({ total, compliant, nonCompliant, unknown }: ReturnType<typeof buildComplianceSummary>) =>
  ({ total, compliant, nonCompliant, unknown });

/**
 * Whose devices a partner-wide policy reports: those of the organizations of
 * its own partner that the caller may see, or of the one the request names.
 */
function partnerWideDeviceCondition(auth: AuthContext, partnerId: string, orgId?: string): SQL {
  return and(
    inArray(
      devices.orgId,
      db.select({ id: organizations.id }).from(organizations).where(eq(organizations.partnerId, partnerId))
    ),
    auth.orgCondition(devices.orgId),
    orgId ? eq(devices.orgId, orgId) : undefined
  ) as SQL;
}

/**
 * The strictest level that `scanDueComplianceChecks` applies on the devices the
 * policy is assigned to. It takes the same rules: the effective ones of a policy
 * that is itself active, inherited ones also when their parent is archived.
 */
async function scannedEnforcementLevel(policyId: string): Promise<'monitor' | 'warn' | 'enforce'> {
  const rules = await db
    .select({ enforcementLevel: configPolicyComplianceRules.enforcementLevel })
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
    .where(eq(configurationPolicies.id, policyId));
  const levels = new Set<string>(rules.map((rule) => rule.enforcementLevel));
  if (levels.has('enforce')) return 'enforce';
  return levels.has('warn') ? 'warn' : 'monitor';
}

/**
 * GET /policies/:id/compliance for a configuration policy.
 *
 * Which results belong to it: the scanner stores one result per device, feature
 * link and rule, under the link that HOLDS the rule. A policy that inherits its
 * compliance rules is evaluated against its parent's link, so the parent and
 * every policy that inherits from it share the results, and a stored result
 * does not say which of them reached the device.
 * - A policy of one organization reports the results on that organization's devices.
 * - A partner-wide policy reports every device evaluated through the link: its
 *   own, and those of the policies that share it. `coverage` in the answer says so.
 */
export async function configPolicyCompliance(request: ComplianceRequest) {
  const { id, auth, allowedSiteIds, orgId, status, page, limit, offset } = request;

  const [configPolicy] = await db
    .select({
      id: configurationPolicies.id,
      orgId: configurationPolicies.orgId,
      partnerId: configurationPolicies.partnerId,
      name: configurationPolicies.name,
      status: configurationPolicies.status,
    })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, id))
    .limit(1);
  if (!configPolicy) return NOT_FOUND;

  let deviceCondition: SQL;
  let partnerId: string | null = null;
  if (configPolicy.orgId !== null) {
    if (!ensureOrgAccess(configPolicy.orgId, auth)) return NOT_FOUND;
    // An inherited link is shared with the sibling policies of its parent, so
    // the link alone does not say whose devices the results belong to.
    deviceCondition = eq(devices.orgId, configPolicy.orgId);
  } else {
    partnerId = configPolicy.partnerId;
    if (partnerId === null) return NOT_FOUND;
    // The rule of `GET /configuration-policies/:id`.
    const [readable] = await db
      .select({ id: configurationPolicies.id })
      .from(configurationPolicies)
      .where(and(eq(configurationPolicies.id, id), policyReadCondition(auth)))
      .limit(1);
    if (!readable) return NOT_FOUND;
    if (orgId && !ensureOrgAccess(orgId, auth)) {
      return { status: 403 as const, body: { error: 'Access to this organization denied' } };
    }
    deviceCondition = partnerWideDeviceCondition(auth, partnerId, orgId);
  }

  // EFFECTIVE links (#5080), not authored ones: a policy that inherits its rules
  // has them on the parent's link, and its results are stored under that id
  // (policyEvaluationService: `configPolicyId: complianceRule.featureLinkId`).
  const featureLinks = await db
    .select({
      id: configPolicyEffectiveFeatureLinks.id,
      inherited: configPolicyEffectiveFeatureLinks.inherited,
      // The outer id is spelled out: in a select list of one table Drizzle
      // leaves the table off, and `id` would then be the rule's own.
      hasRules: sql<boolean>`exists (
        select 1 from ${configPolicyComplianceRules} r
        where r.feature_link_id = config_policy_effective_feature_links.id
      )`,
    })
    .from(configPolicyEffectiveFeatureLinks)
    .where(eq(configPolicyEffectiveFeatureLinks.configPolicyId, id));
  const featureLinkIds = featureLinks.map((link) => link.id);
  const ruleLinks = featureLinks.filter((link) => link.hasRules);

  const answer = (
    results: Pick<ReturnType<typeof buildComplianceSummary>, 'total' | 'compliant' | 'nonCompliant' | 'unknown'>,
    all: ReturnType<typeof buildComplianceSummary>,
    enforcementLevel: string,
    data: unknown[],
    nonCompliantDevices: unknown[]
  ) => ({
    status: 200 as const,
    body: {
      data,
      pagination: { page, limit, total: results.total },
      // Of the results that match `status`.
      overall: results,
      // Of all results, whatever `status` asks for.
      totals: {
        total: all.total,
        compliant: all.compliant,
        nonCompliant: all.nonCompliant,
        pending: all.pending,
        error: all.error,
      },
      hasRules: ruleLinks.length > 0,
      ...(partnerId === null
        ? {}
        : {
            coverage: {
              organizations: 'partner' as const,
              // 'policy': the rules are its own; devices of the policies that
              // inherit them count too. 'parent': the rules are inherited;
              // devices of the parent and its other policies count too.
              rulesFrom: ruleLinks.some((link) => link.inherited) ? ('parent' as const) : ('policy' as const),
            },
          }),
      trend: [],
      policies: [
        {
          policyId: id,
          policyName: configPolicy.name,
          enforcementLevel,
          source: 'config_policy' as const,
          compliance: results,
        },
      ],
      // The failing devices among `data`, so of this page.
      nonCompliantDevices,
      policyName: configPolicy.name,
    },
  });

  if (featureLinkIds.length === 0 || allowedSiteIds?.length === 0) {
    const none = buildComplianceSummary([]);
    const level = featureLinkIds.length === 0 ? 'monitor' : await scannedEnforcementLevel(id);
    return answer(fourNumbers(none), none, level, [], []);
  }

  const resultCondition = and(
    // Results of a removed or renamed rule stay in the table (#12187).
    currentConfigRuleResult(),
    deviceCondition,
    inArray(automationPolicyCompliance.configPolicyId, featureLinkIds),
    allowedSiteIds ? inArray(devices.siteId, allowedSiteIds) : undefined
  );

  const counts = await countResultsByStatus(resultCondition, true);
  const results = fourNumbers(
    buildComplianceSummary(status ? counts.filter((row) => row.status === status) : counts)
  );

  const rows = await db
    .select({
      id: automationPolicyCompliance.id,
      policyId: automationPolicyCompliance.policyId,
      configPolicyId: automationPolicyCompliance.configPolicyId,
      configItemName: automationPolicyCompliance.configItemName,
      deviceId: automationPolicyCompliance.deviceId,
      status: automationPolicyCompliance.status,
      details: automationPolicyCompliance.details,
      lastCheckedAt: automationPolicyCompliance.lastCheckedAt,
      remediationAttempts: automationPolicyCompliance.remediationAttempts,
      updatedAt: automationPolicyCompliance.updatedAt,
      deviceHostname: devices.hostname,
      deviceDisplayName: devices.displayName,
      deviceStatus: devices.status,
      deviceOsType: devices.osType,
      deviceOrgId: devices.orgId,
    })
    .from(automationPolicyCompliance)
    .leftJoin(devices, eq(automationPolicyCompliance.deviceId, devices.id))
    .where(status ? and(resultCondition, eq(automationPolicyCompliance.status, status)) : resultCondition)
    .orderBy(desc(automationPolicyCompliance.updatedAt), desc(automationPolicyCompliance.id))
    .limit(limit)
    .offset(offset);

  const enforcementLevel = await scannedEnforcementLevel(id);

  // A partner-wide policy covers several organizations, so each row names its own.
  const orgIds = partnerId === null
    ? []
    : [...new Set(rows.map((row) => row.deviceOrgId).filter((value): value is string => value !== null))];
  const orgNames = new Map(
    orgIds.length === 0
      ? []
      : (await db
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(inArray(organizations.id, orgIds))).map((org) => [org.id, org.name] as const)
  );
  const organizationOf = (deviceOrgId: string | null) => partnerId === null
    ? {}
    : { deviceOrgId, deviceOrgName: (deviceOrgId && orgNames.get(deviceOrgId)) || null };

  const nonCompliantDevices = rows
    .filter((row) => row.status === 'non_compliant')
    .map((row) => {
      const violations = extractViolationsFromComplianceDetails(
        row.details,
        id,
        `${configPolicy.name}: ${row.configItemName ?? 'Compliance rule'}`
      );
      return {
        deviceId: row.deviceId,
        deviceName: row.deviceHostname,
        displayName: row.deviceDisplayName,
        ...organizationOf(row.deviceOrgId),
        status: 'non_compliant' as const,
        violationCount: violations.length,
        violations,
        lastCheckedAt: row.lastCheckedAt?.toISOString() ?? new Date().toISOString(),
      };
    });

  return answer(
    results,
    buildComplianceSummary(counts),
    enforcementLevel,
    rows.map(({ deviceOrgId, ...row }) => ({
      ...row,
      ...organizationOf(deviceOrgId),
      details: withoutObservedStateValues(row.details),
    })),
    nonCompliantDevices
  );
}
