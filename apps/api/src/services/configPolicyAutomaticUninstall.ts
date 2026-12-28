/**
 * Whether a software policy uninstalls software by itself where a
 * configuration policy puts it into force (softwarePolicyRemovalArming.ts
 * `policyUninstallsByItself`). Configuration-policy doors that bring such a
 * link into force (link write, assignment add, activation, child create, copy,
 * override delete, handing devices over, the inventory's default lists, AI
 * tools) call this to decide whether the write needs devices.execute and MFA,
 * the same as arming the software policy itself.
 *
 * Read in the caller's DB context. A linked id that does not resolve there
 * FAILS CLOSED (reads as uninstalling): the compliance worker reads in the
 * device's org context and may see a row this caller cannot.
 */
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { softwarePolicies } from '../db/schema';
import {
  defaultListRelinkBrings, effectiveSoftwarePolicyLinkBrings, ownSoftwarePolicyLink, type DbExecutor,
} from './configPolicySoftwarePolicyLink';
import { policyUninstallsByItself } from './softwarePolicyRemovalArming';

/** `executor`: a caller inside a transaction passes its own, so the read runs in it. */
export async function softwarePolicyUninstallsInForce(softwarePolicyId: string, executor: DbExecutor = db): Promise<boolean> {
  const [row] = await executor
    .select({
      mode: softwarePolicies.mode,
      enforceMode: softwarePolicies.enforceMode,
      isActive: softwarePolicies.isActive,
      rules: softwarePolicies.rules,
      remediationOptions: softwarePolicies.remediationOptions,
    })
    .from(softwarePolicies)
    .where(eq(softwarePolicies.id, softwarePolicyId))
    .limit(1);
  return row ? policyUninstallsByItself(row) : true;
}

/** The link in effect on a configuration policy (its own, else its parent's) names such a software policy. */
export async function policyEffectivelyLinksAutomaticUninstall(configPolicyId: string): Promise<boolean> {
  return effectiveSoftwarePolicyLinkBrings(configPolicyId, softwarePolicyUninstallsInForce);
}

/** The named parent policy's own link names such a software policy; a child inherits that link whole. */
export async function parentPolicyBringsAutomaticUninstall(parentId: string): Promise<boolean> {
  const link = await ownSoftwarePolicyLink(parentId);
  return link?.featurePolicyId ? softwarePolicyUninstallsInForce(link.featurePolicyId) : false;
}

/** The inventory's re-link of a default list would bring one that uninstalls by itself into force. */
export async function defaultListLinkBringsAutomaticUninstall(
  orgId: string,
  mode: 'allowlist' | 'blocklist',
  policyName: string,
  configPolicyName: string,
): Promise<boolean> {
  return defaultListRelinkBrings(orgId, mode, policyName, configPolicyName, softwarePolicyUninstallsInForce);
}
