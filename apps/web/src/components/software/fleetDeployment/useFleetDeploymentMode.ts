import { useOrgScope } from '../../../hooks/useOrgScope';
import { useJwtClaims } from '../../../lib/authScope';
import { useAuthStore } from '../../../stores/auth';

export interface FleetDeploymentMode {
  /** The caller is a partner user who may manage partner-wide state. The API still decides (it also refuses a site-restricted user). */
  eligible: boolean;
  /** Fleet mode is on: eligible, and the header is on "All organizations". Picking one organization turns it off. */
  active: boolean;
  /** The token is not read yet, so `active` can still become true. */
  pending?: boolean;
}

/**
 * Who sees fleet mode in the deployment wizard and the fleet-request list (#13183).
 * Both gates are UX only: the routes answer a partner token with access to every
 * organization and no site list, and 403 anyone else.
 */
export function useFleetDeploymentMode(): FleetDeploymentMode {
  const orgScope = useOrgScope();
  const claims = useJwtClaims();
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide === true);
  const partnerToken = claims.status === 'resolved' && claims.claims.scope === 'partner';
  const eligible = partnerToken && canManagePartnerWide;
  return { eligible, active: eligible && orgScope.scope === 'all', pending: claims.status === 'unresolved' };
}
