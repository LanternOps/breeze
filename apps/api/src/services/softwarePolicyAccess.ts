/** Which software policies a caller may open: one rule for the policy routes and for any answer that names a policy. */
import { sql, type SQL } from 'drizzle-orm';
import { softwarePolicies } from '../db/schema';
import type { AuthContext } from '../middleware/auth';

// Dual-axis access condition (#2126): org-owned rows the caller can reach OR
// partner-wide rows (org_id NULL) owned by the caller's own partner. This
// app-layer condition keeps partner-owned templates visible to reads that
// filter by auth.orgCondition (which would otherwise exclude org_id IS NULL
// rows). The branch is for partner scope only: an org-scope token also carries
// a partnerId, and opens no partner-wide row, whatever the database returns.
export function softwarePolicyAccessCondition(auth: AuthContext): SQL | undefined {
  const orgCond = auth.orgCondition(softwarePolicies.orgId);
  // System scope: no filter on either axis.
  if (!orgCond) return undefined;
  if (auth.scope === 'partner' && auth.partnerId) {
    return sql`(${orgCond} OR (${softwarePolicies.orgId} IS NULL AND ${softwarePolicies.partnerId} = ${auth.partnerId}))`;
  }
  return orgCond;
}
