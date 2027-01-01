import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';

/**
 * Whether the reader may open an organization's and a site's record. Where they
 * may not, give `EntityLink` an empty id: the name stays, as text.
 *
 * `GET /orgs/organizations/:id` refuses an organization user and asks for
 * organizations:read; `GET /orgs/sites/:id` asks for sites:read. While the token
 * is not read yet nothing is known of the scope, and there is no link.
 */
export function useOpensRecords(): { org: boolean; site: boolean } {
  const session = useJwtClaims();
  const { can } = usePermissions();
  return {
    org: session.status === 'resolved' && session.claims.scope !== 'organization' && can('organizations', 'read'),
    site: can('sites', 'read'),
  };
}
