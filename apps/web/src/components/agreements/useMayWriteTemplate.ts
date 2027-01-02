import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { useAuthStore } from '../../stores/auth';

/**
 * Whether the viewer may change an agreement template: every write route asks
 * for agreements:write, and one on a template of all organizations also for the
 * right to manage those. UX only, the server decides.
 */
export function useMayWriteTemplate(): (template: { ownerScope: 'partner' | 'organization' }) => boolean {
  const { can } = usePermissions();
  const jwt = useJwtClaims();
  const isOrgScope = jwt.status === 'resolved' && jwt.claims.scope === 'organization';
  const managesAllOrgs = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  return ({ ownerScope }) => can('agreements', 'write') && (ownerScope !== 'partner' || (!isOrgScope && managesAllOrgs));
}
