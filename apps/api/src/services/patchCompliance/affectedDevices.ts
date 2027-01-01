/** The devices that a change of patches, rings or policies can move (#15191), and their marks. See marks.ts. */
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import {
  configPolicyEffectiveFeatureLinks, configurationPolicies, OUTSTANDING_DEVICE_PATCH_STATUSES,
} from '../../db/schema';
import type { PatchComplianceChange } from './marks';
import { markDevicesForEvaluation } from './store';

const MARK_BATCH = 500;

const inPartner = (partnerId: string) => sql`c.org_id IN (SELECT id FROM organizations WHERE partner_id = ${partnerId}::uuid)`;
const inOwner = (owner: { orgId: string } | { partnerId: string }) =>
  ('orgId' in owner ? sql`c.org_id = ${owner.orgId}::uuid` : inPartner(owner.partnerId));
const pendingPatch = (patch: SQL) => sql`EXISTS (
  SELECT 1 FROM device_patches dp JOIN patches p ON p.id = dp.patch_id
   WHERE dp.device_id = c.device_id AND dp.status::text = ANY(${sql.param([...OUTSTANDING_DEVICE_PATCH_STATUSES])}::text[]) AND ${patch})`;

/** The policy's owner, or null when the change moves no device's patches. */
async function policyOwner(change: Extract<PatchComplianceChange, { kind: 'policy' }>) {
  const [policy] = await db
    .select({ orgId: configurationPolicies.orgId, partnerId: configurationPolicies.partnerId })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, change.configPolicyId))
    .limit(1);
  if (!policy) return null;
  if (change.onlyIfPatchLinked) {
    const [link] = await db
      .select({ id: configPolicyEffectiveFeatureLinks.id })
      .from(configPolicyEffectiveFeatureLinks)
      .where(and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, change.configPolicyId),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'patch'),
      ))
      .limit(1);
    if (!link) return null;
  }
  if (policy.orgId) return { orgId: policy.orgId };
  return policy.partnerId ? { partnerId: policy.partnerId } : null;
}

/** One condition on `device_patch_compliance c` for each group of changes. */
async function affectedRows(changes: readonly PatchComplianceChange[]): Promise<SQL[]> {
  const conditions: SQL[] = [];
  const decided = new Map<string, Set<string>>();
  const seen = new Set<string>();
  for (const change of changes) {
    const key = JSON.stringify(change);
    if (seen.has(key)) continue;
    seen.add(key);
    switch (change.kind) {
      case 'decision':
        decided.set(change.partnerId, (decided.get(change.partnerId) ?? new Set()).add(change.patchId));
        break;
      case 'version-hold':
        // The spelling `patchProviderKey` reads; winget ids are case-insensitive.
        conditions.push(sql`${inPartner(change.partnerId)}
          AND ${pendingPatch(sql`lower(p.external_id) = lower(${`${change.key.provider}:${change.key.packageId}`})`)}`);
        break;
      case 'ring':
        // A disabled ring leaves its devices without one (`ring_id` NULL), so enabling
        // it again has to reach them there.
        conditions.push(sql`(c.ring_id = ${change.ringId}::uuid OR (c.ring_id IS NULL AND c.org_id IN (
          SELECT o.id FROM organizations o JOIN patch_policies r ON r.partner_id = o.partner_id WHERE r.id = ${change.ringId}::uuid)))`);
        break;
      case 'policy': {
        const owner = await policyOwner(change);
        if (owner) conditions.push(inOwner(owner));
        break;
      }
      case 'policy-owner':
        conditions.push(inOwner(change.owner));
        break;
    }
  }
  for (const [partnerId, patchIds] of decided) {
    conditions.push(sql`${inPartner(partnerId)} AND ${pendingPatch(sql`p.id = ANY(${sql.param([...patchIds])}::uuid[])`)}`);
  }
  return conditions;
}

/** Marks the devices of these changes and returns how many. */
export async function markPatchComplianceChanges(changes: readonly PatchComplianceChange[]): Promise<number> {
  const label = 'patch compliance marks';
  const deviceIds = await withSystemDbAccessContext(async () => {
    const found = new Set<string>();
    for (const condition of await affectedRows(changes)) {
      const rows = await db.execute<{ device_id: string }>(sql`
        SELECT c.device_id FROM device_patch_compliance c WHERE ${condition}`);
      for (const row of rows) found.add(row.device_id);
    }
    return [...found].sort();
  }, label);
  for (let i = 0; i < deviceIds.length; i += MARK_BATCH) {
    await withSystemDbAccessContext(() => markDevicesForEvaluation(deviceIds.slice(i, i + MARK_BATCH)), label);
  }
  return deviceIds.length;
}
