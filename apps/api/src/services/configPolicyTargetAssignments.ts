/**
 * The configuration policy assignments on one target that a caller may see:
 * the rows `GET /configuration-policies/assignments/target` lists (the site
 * record's Policies tab, the device page) and the count the site summary shows
 * for the same target (`services/siteSummary.ts`, #14514 W08). One definition,
 * so the count and the list cannot disagree.
 *
 * Reads on the ambient `db`, in the caller's RLS context.
 */
import type { AuthContext } from '../middleware/auth';
import {
  authorizeAssignmentTarget,
  canManagePartnerWidePolicies,
  listAssignmentsForTarget,
  readablePolicyIds,
  type ConfigAssignmentLevel,
} from './configurationPolicy';
import { resolveAssignmentTargetOwner } from '../routes/configurationPolicies/assignmentTargetOwner';

export type TargetAssignmentRow = Awaited<ReturnType<typeof listAssignmentsForTarget>>[number];

/** `ok: false`: the caller may not act on the target (the route's 403). */
export type VisibleTargetAssignments =
  | { ok: true; rows: TargetAssignmentRow[] }
  | { ok: false; error: string };

export async function listVisibleAssignmentsForTarget(
  auth: AuthContext,
  level: ConfigAssignmentLevel,
  targetId: string,
): Promise<VisibleTargetAssignments> {
  const siteAuth = await authorizeAssignmentTarget(auth, level, targetId);
  if (!siteAuth.valid) {
    return { ok: false, error: siteAuth.error };
  }
  const result = await listAssignmentsForTarget(level, targetId);

  // MSP-managed (partner-owned, org_id NULL) policies are listed to a caller
  // of their own partner when the caller may act on the target (#12466) AND
  // may read the policy (W03a). The target's organization must be one the
  // caller can access, and a partner-owned group or the partner target
  // itself needs full partner access. An org-scope caller of the partner now
  // sees the MSP-managed policies on its own targets: such a policy applies
  // to its organization, so the read rule admits it. Every row shares the
  // target, so its owner is read once, and only when a partner-owned row of
  // the caller's partner is present.
  const partnerOwnedIds = auth.scope !== 'system' && auth.partnerId
    ? result.filter((r) => r.policyOrgId === null && r.policyPartnerId === auth.partnerId).map((r) => r.assignment.configPolicyId)
    : [];
  const targetOwner = partnerOwnedIds.length > 0
    ? await resolveAssignmentTargetOwner(level, targetId)
    : null;
  const readablePartnerOwned = new Set(
    partnerOwnedIds.length > 0 ? await readablePolicyIds(auth, partnerOwnedIds) : [],
  );
  const callerMaySeePartnerOwned = (policyId: string, policyPartnerId: string | null): boolean => {
    if (!auth.partnerId || policyPartnerId !== auth.partnerId) return false;
    if (!readablePartnerOwned.has(policyId)) return false;
    if (!targetOwner) return false;
    if (targetOwner.kind === 'organization') return auth.canAccessOrg(targetOwner.orgId);
    return targetOwner.partnerId === auth.partnerId && canManagePartnerWidePolicies(auth);
  };

  // Filter results to only include policies the caller can access
  const rows = result.filter((r) => {
    if (auth.scope === 'system') return true;
    if (r.policyOrgId === null) return callerMaySeePartnerOwned(r.assignment.configPolicyId, r.policyPartnerId);
    if (auth.scope === 'organization') return auth.orgId === r.policyOrgId;
    return auth.canAccessOrg(r.policyOrgId);
  });

  return { ok: true, rows };
}
