/**
 * #15430: what an assistant's Deny, or its removal with Keep removing, would
 * change for other policies and devices, for the approval text. Used for the
 * stored summary and for the chat card, so both say the same.
 *
 * Pinned to the intent's org and read only when that org is in the caller's
 * reach, for a caller who may write its default lists. Never fatal: the text then says that it could not be read. The read has
 * its own system-scoped transaction, as resolveInventoryActionOrgName. Approvers
 * of the organization read the text, so a policy of the partner is not named.
 */
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import type { AuthContext } from '../../middleware/auth';
import { captureException } from '../sentry';
import { canMutateOrgWideGovernance, type SiteCeilingAuth } from '../siteCeilingAccess';
import type { DenialForApproval } from './softwareRemovalImpact';

export async function resolveInventoryDenialFacts(
  toolName: string,
  input: Record<string, unknown>,
  orgId: string | null,
  reach: Pick<AuthContext, 'canAccessOrg'> & SiteCeilingAuth,
): Promise<DenialForApproval> {
  if (toolName !== 'manage_software_inventory' || !orgId) return null;
  const action = input.action === 'deny' ? 'deny' : input.action === 'remove' && input.keepRemoving === true ? 'keep_removing' : null;
  if (!action || typeof input.softwareName !== 'string' || !input.softwareName.trim()) return null;
  const title = { name: input.softwareName, vendor: typeof input.vendor === 'string' && input.vendor.trim() ? input.vendor : null };
  try {
    if (typeof reach.canAccessOrg !== 'function' || !reach.canAccessOrg(orgId)) return null;
    // The facts are about the whole organization, as the write is.
    if (!canMutateOrgWideGovernance(reach)) return null;
    const { readDenialFacts } = await import('../softwareInventoryDenial');
    const facts = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() => readDenialFacts(orgId, action, title), 'actionIntents.approvalDenialFacts'));
    return facts.takeover
      ? { ...facts, takeover: { ...facts.takeover, displaced: facts.takeover.displaced.map((policy) => (policy.partnerWide ? { ...policy, name: null } : policy)) } }
      : facts;
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    console.error('[actionIntents] Failed to read what a Deny changes, for an approval:', err);
    return 'unreadable';
  }
}
