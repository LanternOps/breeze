import { and, eq, inArray, or } from 'drizzle-orm';
import { db } from '../db';
import { configurationPolicies, configPolicyFeatureLinks, softwarePolicies } from '../db/schema';
import { chunkRows } from '../utils/chunkRows';
import { resolveSecurityAgentsLinksForDevices, resolveSoftwarePolicyAssignmentsForDevices } from './featureConfigResolver';
import {
  collectSoftwarePolicyEvaluationRules,
  type SoftwarePolicyEvaluationRules,
} from './softwarePolicyService';

type ApplicableSoftwarePolicyRules = SoftwarePolicyEvaluationRules & {
  activePolicyIds: readonly string[];
};

type ManagedPolicy = Pick<typeof softwarePolicies.$inferSelect,
  'id' | 'name' | 'mode' | 'priority' | 'rules' | 'enforceMode' | 'remediationOptions'>;

/**
 * Security Agents has its own closest-wins hierarchy. Only its winning link can
 * contribute generated allow rules. It never becomes a customer assignment.
 */
export async function loadManagedPoliciesByDevice(deviceIds: readonly string[]) {
  const result = new Map<string, ManagedPolicy>();
  if (!deviceIds.length) return result;
  const links = await resolveSecurityAgentsLinksForDevices(deviceIds);
  const linkIds = [...new Set([...links.values()].filter((id): id is string => id !== null))];
  const byLink = new Map<string, ManagedPolicy>();
  for (const chunk of chunkRows(linkIds)) {
    const rows = await db.select({
      id: softwarePolicies.id,
      name: softwarePolicies.name,
      mode: softwarePolicies.mode,
      priority: softwarePolicies.priority,
      rules: softwarePolicies.rules,
      enforceMode: softwarePolicies.enforceMode,
      remediationOptions: softwarePolicies.remediationOptions,
      linkId: configPolicyFeatureLinks.id,
    }).from(softwarePolicies)
      .innerJoin(configPolicyFeatureLinks, eq(softwarePolicies.managedByLinkId, configPolicyFeatureLinks.id))
      .innerJoin(configurationPolicies, eq(configPolicyFeatureLinks.configPolicyId, configurationPolicies.id))
      .where(and(
        inArray(softwarePolicies.managedByLinkId, chunk),
        eq(softwarePolicies.isActive, true),
        eq(softwarePolicies.mode, 'allowlist'),
        or(
          eq(softwarePolicies.orgId, configurationPolicies.orgId),
          eq(softwarePolicies.partnerId, configurationPolicies.partnerId),
        ),
      ));
    for (const row of rows) byLink.set(row.linkId, row);
  }
  for (const [deviceId, linkId] of links) {
    const policy = linkId && byLink.get(linkId);
    if (policy) result.set(deviceId, policy);
  }
  return result;
}

/** Read additive rule sets in the caller's tenant context. Legacy devices use their single policy's rules. */
export async function getSoftwarePolicyEvaluationRulesForDevices(
  deviceIds: readonly string[],
): Promise<Map<string, ApplicableSoftwarePolicyRules>> {
  const assignments = await resolveSoftwarePolicyAssignmentsForDevices(deviceIds);
  const enabled = Array.from(assignments).filter(([, assignment]) => assignment.additiveEnabled);
  const ids = [...new Set(enabled.flatMap(([, assignment]) => assignment.additive))];
  const policies = new Map<string, Pick<typeof softwarePolicies.$inferSelect, 'mode' | 'rules'>>();
  for (const chunk of chunkRows(ids)) {
    const rows = await db.select({
      id: softwarePolicies.id,
      mode: softwarePolicies.mode,
      rules: softwarePolicies.rules,
    }).from(softwarePolicies)
      .where(and(inArray(softwarePolicies.id, chunk), eq(softwarePolicies.isActive, true)));
    for (const row of rows) policies.set(row.id, row);
  }

  const managedByDevice = await loadManagedPoliciesByDevice(enabled
    .filter(([, assignment]) => assignment.additive.some((id) => {
      const policy = policies.get(id);
      return policy?.mode === 'allowlist' && policy.rules.allowUnknown !== true;
    }))
    .map(([deviceId]) => deviceId));
  const rulesByPolicySet = new Map<string, ApplicableSoftwarePolicyRules>();
  const rulesByDevice = new Map<string, ApplicableSoftwarePolicyRules>();
  for (const [deviceId, assignment] of enabled) {
    const managed = managedByDevice.get(deviceId);
    const key = assignment.additive.join(',') + ':' + (managed?.id ?? '');
    let rules = rulesByPolicySet.get(key);
    if (!rules) {
      const activePolicyIds = assignment.additive.filter((id) => policies.has(id));
      const peers = activePolicyIds.map((id) => policies.get(id)!);
      if (managed) peers.push(managed);
      rules = {
        ...collectSoftwarePolicyEvaluationRules(peers),
        activePolicyIds,
      };
      rulesByPolicySet.set(key, rules);
    }
    rulesByDevice.set(deviceId, rules);
  }
  return rulesByDevice;
}

export async function getSoftwarePolicyEvaluationRulesForDevice(
  deviceId: string,
): Promise<ApplicableSoftwarePolicyRules | undefined> {
  return (await getSoftwarePolicyEvaluationRulesForDevices([deviceId])).get(deviceId);
}
