import type { AuthContext } from '../middleware/auth';

// Dual-ownership (#2133): an automation is org-owned (orgId set) or
// partner-wide (orgId NULL, partnerId set).

/**
 * Access to a LOADED automation row: org-owned keeps the org check; partner-
 * wide rows are visible to system scope and the owning partner's own tokens.
 * Org tokens never see partner-wide automations (RLS is stricter than the app
 * layer — org contexts never pass breeze_has_partner_access). The automations
 * routes and the device-group consumers list (groupConsumers.ts) read through it.
 */
export function canAccessAutomation(
  auth: Pick<AuthContext, 'scope' | 'partnerId' | 'canAccessOrg'>,
  automation: { orgId: string | null; partnerId: string | null },
): boolean {
  if (automation.orgId !== null) {
    return auth.canAccessOrg(automation.orgId);
  }
  if (auth.scope === 'system') return true;
  return auth.scope === 'partner' && !!auth.partnerId && automation.partnerId === auth.partnerId;
}
