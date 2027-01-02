import { useAuthStore } from '../stores/auth';
import { useJwtClaims } from './authScope';
import { usePermissions } from './permissions';

/**
 * Whether the person can connect SentinelOne or Huntress, which the routes
 * (`POST /s1/integration`, `POST /huntress/integration`) allow above the
 * organizations only, with organizations:write and for all organizations.
 * False while that is not known, so that no button goes away again.
 */
export function useMayConnectIntegration(): boolean {
  const { can } = usePermissions();
  const jwt = useJwtClaims();
  const forAllOrganizations = useAuthStore((s) => s.user?.canManagePartnerWide === true);
  return can('organizations', 'write') && forAllOrganizations
    && jwt.status === 'resolved' && (jwt.claims.scope === 'partner' || jwt.claims.scope === 'system');
}
