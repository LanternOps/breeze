import { randomUUID } from 'node:crypto';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyPatchSettings,
  configurationPolicies,
  patches,
  patchPolicies,
} from '../../../db/schema';
import type { setupTestEnvironment } from '../db-utils';
import { getTestDb } from '../setup';

type Env = Awaited<ReturnType<typeof setupTestEnvironment>>;

/** An active configuration policy with one feature, assigned to the whole organization. */
export async function assignPolicy(
  env: Env,
  featureType: 'patch' | 'maintenance',
  featurePolicyId: string | null = null,
): Promise<{ policyId: string; linkId: string }> {
  const [policy] = await getTestDb().insert(configurationPolicies)
    .values({ orgId: env.organization.id, name: `${featureType} ${randomUUID().slice(0, 8)}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  const [link] = await getTestDb().insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policy!.id, featureType, featurePolicyId, inlineSettings: {} })
    .returning({ id: configPolicyFeatureLinks.id });
  await getTestDb().insert(configPolicyAssignments)
    .values({ configPolicyId: policy!.id, level: 'organization', targetId: env.organization.id });
  return { policyId: policy!.id, linkId: link!.id };
}

/** A patch policy for the organization whose ring approves critical patches by itself. */
export async function assignPatchPolicy(env: Env): Promise<string> {
  const [ring] = await getTestDb().insert(patchPolicies).values({
    partnerId: env.partner.id, kind: 'ring', name: `ring ${randomUUID().slice(0, 8)}`, deferralDays: 0,
    autoApprove: { enabled: true, severities: ['critical'] }, categoryRules: [], excludeCategories: [], appRules: [],
  }).returning({ id: patchPolicies.id });
  const { policyId, linkId } = await assignPolicy(env, 'patch', ring!.id);
  await getTestDb().insert(configPolicyPatchSettings).values({ featureLinkId: linkId, sources: ['os'] });
  return policyId;
}

/** A patch that ring approves. */
export async function makeCriticalPatch(): Promise<typeof patches.$inferSelect> {
  const [patch] = await getTestDb().insert(patches).values({
    source: 'microsoft', externalId: `KB${randomUUID().slice(0, 8)}`, title: 'approved patch', severity: 'critical',
    category: 'security', releaseDate: '2020-01-01', requiresReboot: false,
  }).returning();
  return patch!;
}
