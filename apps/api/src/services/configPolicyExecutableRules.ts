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
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { softwarePolicies } from '../db/schema';
import { defaultListRelinkBrings, effectiveSoftwarePolicyLinkBrings, type DbExecutor } from './configPolicySoftwarePolicyLink';
import { executableRulesInForce } from './softwarePolicyExecutableRulesDecision';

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

/**
 * True when the software_policy link in effect on a configuration policy (its
 * own, else its parent's, whole) names a software policy whose executable
 * rules are in force. For callers without a loaded policy aggregate (the AI
 * tools). FAILS CLOSED: a policy or parent that is set but not visible reads
 * as in force.
 */
export async function policyEffectivelyLinksExecutableRules(configPolicyId: string): Promise<boolean> {
  return effectiveSoftwarePolicyLinkBrings(configPolicyId, softwarePolicyExecutableRulesInForce);
}

/**
 * The inventory's re-link of a default list would bring its executable rules
 * into force (defaultListRelinkBrings). A list created by the write carries no
 * executable rules.
 */
export async function defaultListLinkBringsExecutableRules(
  orgId: string,
  mode: 'allowlist' | 'blocklist',
  policyName: string,
  configPolicyName: string,
): Promise<boolean> {
  return defaultListRelinkBrings(orgId, mode, policyName, configPolicyName, softwarePolicyExecutableRulesInForce);
}
