import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { softwarePolicies } from '../db/schema';
import { chunkRows } from '../utils/chunkRows';
import { resolveSoftwarePolicyAssignmentsForDevices } from './featureConfigResolver';
import {
  collectSoftwarePolicyEvaluationRules,
  type SoftwarePolicyEvaluationRules,
} from './softwarePolicyService';

type ApplicableSoftwarePolicyRules = SoftwarePolicyEvaluationRules & {
  activePolicyIds: readonly string[];
};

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

  const rulesByPolicySet = new Map<string, ApplicableSoftwarePolicyRules>();
  const rulesByDevice = new Map<string, ApplicableSoftwarePolicyRules>();
  for (const [deviceId, assignment] of enabled) {
    const key = assignment.additive.join(',');
    let rules = rulesByPolicySet.get(key);
    if (!rules) {
      const activePolicyIds = assignment.additive.filter((id) => policies.has(id));
      rules = {
        ...collectSoftwarePolicyEvaluationRules(activePolicyIds.map((id) => policies.get(id)!)),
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
