/**
 * Which software policy a configuration policy puts into force, read from the
 * database in the caller's context. Shared by the doors that judge what that
 * software policy does there: its executable rules
 * (configPolicyExecutableRules.ts) and its automatic uninstalls and installs
 * (configPolicyAutomaticSoftwareChange.ts).
 */
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db';
import { configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, softwarePolicies } from '../db/schema';

export type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * A refusal decided inside a link write, against the row it locked: thrown
 * from `onLockedPrevious` (updateFeatureLink) so the transaction stops before
 * the UPDATE.
 */
export class LockedLinkWriteRefusal extends Error {
  constructor(readonly body: { error: string; code: string }) {
    super(body.error);
    this.name = 'LockedLinkWriteRefusal';
  }
}

/** A configuration policy's own software_policy link; undefined without one. */
export async function ownSoftwarePolicyLink(configPolicyId: string): Promise<{ featurePolicyId: string | null } | undefined> {
  const [own] = await db
    .select({ featurePolicyId: configPolicyFeatureLinks.featurePolicyId })
    .from(configPolicyFeatureLinks)
    .where(and(eq(configPolicyFeatureLinks.configPolicyId, configPolicyId), eq(configPolicyFeatureLinks.featureType, 'software_policy')))
    .limit(1);
  return own;
}

/**
 * True when the software_policy link in effect on a configuration policy (its
 * own, else its parent's, whole) names a software policy for which `inForce`
 * holds. For callers without a loaded policy aggregate (the AI tools). FAILS
 * CLOSED: a policy or parent that is set but not visible reads as in force.
 */
export async function effectiveSoftwarePolicyLinkBrings(
  configPolicyId: string,
  inForce: (softwarePolicyId: string) => Promise<boolean>,
): Promise<boolean> {
  const own = await ownSoftwarePolicyLink(configPolicyId);
  if (own) return own.featurePolicyId ? inForce(own.featurePolicyId) : false;

  const [policy] = await db
    .select({ parentPolicyId: configurationPolicies.parentPolicyId })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, configPolicyId))
    .limit(1);
  if (!policy) return true;
  if (!policy.parentPolicyId) return false;

  const [parent] = await db
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, policy.parentPolicyId))
    .limit(1);
  if (!parent) return true;
  const inherited = await ownSoftwarePolicyLink(parent.id);
  return inherited?.featurePolicyId ? inForce(inherited.featurePolicyId) : false;
}

/**
 * Inventory approve/deny re-creates the org's default list link and its
 * org-level assignment (`ensureDefaultConfigPolicyLink`). True when that would
 * bring a default list for which `inForce` holds into force: the list exists,
 * and the active default config policy, its link to this list or its org-level
 * assignment is missing now.
 */
export async function defaultListRelinkBrings(
  orgId: string,
  mode: 'allowlist' | 'blocklist',
  policyName: string,
  configPolicyName: string,
  inForce: (softwarePolicyId: string) => Promise<boolean>,
): Promise<boolean> {
  // Every matching list, not the first: nothing makes the name unique, and the
  // write locks whichever row its own select returns.
  const lists = await db
    .select({ id: softwarePolicies.id })
    .from(softwarePolicies)
    .where(and(
      eq(softwarePolicies.orgId, orgId),
      eq(softwarePolicies.name, policyName),
      eq(softwarePolicies.mode, mode),
      isNull(softwarePolicies.managedByLinkId),
    ))
    .limit(MAX_DEFAULT_LISTS_JUDGED + 1);
  if (lists.length > MAX_DEFAULT_LISTS_JUDGED) return true;
  for (const list of lists) {
    if (await inForce(list.id) && await defaultListRelinkIsNew(orgId, list.id, configPolicyName)) return true;
  }
  return false;
}

/** Above this many same-named default lists the caller is asked for the permission anyway (fails closed). */
const MAX_DEFAULT_LISTS_JUDGED = 20;

/** True when the active default config policy, its link to `listId` or its org-level assignment is missing now. */
async function defaultListRelinkIsNew(orgId: string, listId: string, configPolicyName: string): Promise<boolean> {
  const [config] = await db
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .where(and(
      eq(configurationPolicies.orgId, orgId),
      eq(configurationPolicies.name, configPolicyName),
      eq(configurationPolicies.status, 'active'),
    ))
    .limit(1);
  if (!config) return true;
  const link = await ownSoftwarePolicyLink(config.id);
  if (link?.featurePolicyId !== listId) return true;
  const [assignment] = await db
    .select({ id: configPolicyAssignments.id })
    .from(configPolicyAssignments)
    .where(and(
      eq(configPolicyAssignments.configPolicyId, config.id),
      eq(configPolicyAssignments.level, 'organization'),
      eq(configPolicyAssignments.targetId, orgId),
    ))
    .limit(1);
  return !assignment;
}
