import { eq } from 'drizzle-orm';
import type { db } from '../db';
import { configurationPolicies } from '../db/schema';
import { listFeatureLinks } from './configurationPolicy';

type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The policy's own links and, for a child, its parent's, in the shape the
 * assignment checks read (routes/configurationPolicies/assignmentGates.ts). For
 * writers that find a policy without a session's getConfigPolicy. A parent that
 * is set but cannot be read stays null, which those checks refuse.
 */
export async function policyWithParentLinks(executor: DbExecutor, policy: { id: string; parentPolicyId?: string | null }) {
  const featureLinks = await listFeatureLinks(policy.id, executor);
  if (!policy.parentPolicyId) return { parentPolicyId: null, featureLinks, parentPolicy: null };
  const [parent] = await executor.select({ id: configurationPolicies.id }).from(configurationPolicies)
    .where(eq(configurationPolicies.id, policy.parentPolicyId)).limit(1);
  const parentPolicy = parent ? { featureLinks: await listFeatureLinks(parent.id, executor) } : null;
  return { parentPolicyId: policy.parentPolicyId, featureLinks, parentPolicy };
}
