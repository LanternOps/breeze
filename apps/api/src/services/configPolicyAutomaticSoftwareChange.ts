/**
 * Whether a software policy uninstalls or installs software by itself where a
 * configuration policy puts it into force (softwarePolicyRemovalArming.ts
 * `policyUninstallsByItself`, softwarePolicyService.ts
 * `evaluateSoftwarePolicyArming`). Configuration-policy doors that bring such a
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
import { evaluateSoftwarePolicyArming } from './softwarePolicyService';

/**
 * What a software policy does by itself. Both need the same right, so one that
 * does both is named by its uninstalls; the kind only picks the refusal.
 */
export type AutomaticSoftwareChange = 'uninstall' | 'install';

/** `executor`: a caller inside a transaction passes its own, so the read runs in it. */
export async function softwarePolicyChangeInForce(
  softwarePolicyId: string,
  executor: DbExecutor = db,
): Promise<AutomaticSoftwareChange | null> {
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
  if (!row || policyUninstallsByItself(row)) return 'uninstall';
  return row.isActive !== false && evaluateSoftwarePolicyArming(row, 'install').armed ? 'install' : null;
}

type InForce = (softwarePolicyId: string) => Promise<boolean>;

/** The change found by a link reader that itself only answers yes or no; its fail-closed yes, with no policy read, is an uninstall. */
async function changeFoundBy(read: (inForce: InForce) => Promise<boolean>): Promise<AutomaticSoftwareChange | null> {
  const found: { change: AutomaticSoftwareChange | null } = { change: null };
  const brings = await read(async (softwarePolicyId) => {
    found.change = await softwarePolicyChangeInForce(softwarePolicyId);
    return found.change !== null;
  });
  return brings ? found.change ?? 'uninstall' : null;
}

/** What the software policy of the link in effect on a configuration policy (its own, else its parent's) does by itself. */
export async function policyEffectiveSoftwareChange(configPolicyId: string): Promise<AutomaticSoftwareChange | null> {
  return changeFoundBy((inForce) => effectiveSoftwarePolicyLinkBrings(configPolicyId, inForce));
}

/** The same for the named parent policy's own link; a child inherits that link whole. */
export async function parentPolicySoftwareChange(parentId: string): Promise<AutomaticSoftwareChange | null> {
  const link = await ownSoftwarePolicyLink(parentId);
  return link?.featurePolicyId ? softwarePolicyChangeInForce(link.featurePolicyId) : null;
}

/** What the inventory's re-link of a default list would bring into force. */
export async function defaultListLinkSoftwareChange(
  orgId: string,
  mode: 'allowlist' | 'blocklist',
  policyName: string,
  configPolicyName: string,
): Promise<AutomaticSoftwareChange | null> {
  return changeFoundBy((inForce) => defaultListRelinkBrings(orgId, mode, policyName, configPolicyName, inForce));
}
