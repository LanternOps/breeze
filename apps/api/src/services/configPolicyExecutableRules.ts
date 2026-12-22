/**
 * Whether a software policy's PAM executable rules are in force: the policy is
 * active, in `allowlist`/`blocklist` mode and carries at least one
 * `rules.executable[]` entry, which is what the PAM bridge reads for the
 * devices whose configuration-policy hierarchy links it. Configuration-policy
 * doors that bring such a link into force (link write, assignment add,
 * activation, child create, copy, override delete, AI tools) call this to
 * decide whether the write needs `pam.manage_policy`.
 *
 * Read in the caller's DB context. A linked id that does not resolve there
 * FAILS CLOSED (reads as in force): the bridge reads in the device's org
 * context and may see a row this caller cannot. Software-policy delete is a
 * soft delete, so a stale link to a deleted policy still resolves (inactive).
 */
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db';
import { configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, softwarePolicies } from '../db/schema';
import { executableRulesInForce } from './softwarePolicyExecutableRulesDecision';

type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** `executor`: a caller inside a transaction passes its own, so the read runs in it. */
export async function softwarePolicyExecutableRulesInForce(softwarePolicyId: string, executor: DbExecutor = db): Promise<boolean> {
  const [row] = await executor
    .select({ mode: softwarePolicies.mode, rules: softwarePolicies.rules, isActive: softwarePolicies.isActive })
    .from(softwarePolicies)
    .where(eq(softwarePolicies.id, softwarePolicyId))
    .limit(1);
  if (!row) return true;
  const executable = (row.rules as { executable?: unknown } | null)?.executable;
  return executableRulesInForce(row.mode, Array.isArray(executable) ? executable.length : 0, row.isActive !== false);
}

async function ownSoftwarePolicyLink(configPolicyId: string): Promise<{ featurePolicyId: string | null } | undefined> {
  const [own] = await db
    .select({ featurePolicyId: configPolicyFeatureLinks.featurePolicyId })
    .from(configPolicyFeatureLinks)
    .where(and(eq(configPolicyFeatureLinks.configPolicyId, configPolicyId), eq(configPolicyFeatureLinks.featureType, 'software_policy')))
    .limit(1);
  return own;
}

/**
 * True when the software_policy link in effect on a configuration policy (its
 * own, else its parent's, whole) names a software policy whose executable
 * rules are in force. For callers without a loaded policy aggregate (the AI
 * tools). FAILS CLOSED: a policy or parent that is set but not visible reads
 * as in force.
 */
export async function policyEffectivelyLinksExecutableRules(configPolicyId: string): Promise<boolean> {
  const own = await ownSoftwarePolicyLink(configPolicyId);
  if (own) return own.featurePolicyId ? softwarePolicyExecutableRulesInForce(own.featurePolicyId) : false;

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
  return inherited?.featurePolicyId ? softwarePolicyExecutableRulesInForce(inherited.featurePolicyId) : false;
}

/**
 * Inventory approve/deny re-creates the org's default list link and its
 * org-level assignment (`ensureDefaultConfigPolicyLink`). True when that would
 * bring the default list's executable rules into force: the list exists, its
 * rules are in force, and the active default config policy, its link to this
 * list or its org-level assignment is missing now. A list created by the
 * write carries no executable rules.
 */
export async function defaultListLinkBringsExecutableRules(
  orgId: string,
  mode: 'allowlist' | 'blocklist',
  policyName: string,
  configPolicyName: string,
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
    if (await softwarePolicyExecutableRulesInForce(list.id) && await defaultListRelinkIsNew(orgId, list.id, configPolicyName)) {
      return true;
    }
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
