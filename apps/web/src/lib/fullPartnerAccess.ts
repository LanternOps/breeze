import { useAuthStore } from '../stores/auth';
import { useJwtClaims } from './authScope';

/**
 * Whether this session is a partner member with access to every organization
 * (`partner_users.org_access = 'all'`), the gate of the partner-side member
 * routes (`/orgs/:orgId/users`, #12683). `undefined` while it is not known.
 *
 * It needs both halves: `canManagePartnerWide` (GET /users/me) is also true for
 * a platform administrator on a system token, which those routes refuse, so the
 * token must be a partner one as well.
 *
 * UX only: the server re-reads the membership on every request. Unlike most
 * readers of `canManagePartnerWide`, an absent value is not taken as capable:
 * the caller draws nothing until the answer is there.
 */
export function useFullPartnerAccess(): boolean | undefined {
  const claims = useJwtClaims();
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide);
  if (claims.status !== 'resolved') return undefined;
  if (claims.claims.scope !== 'partner') return false;
  return canManagePartnerWide;
}
