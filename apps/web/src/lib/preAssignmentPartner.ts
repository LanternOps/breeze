import { useMemo } from 'react';
import { useJwtClaims } from './authScope';
import { useOrgStore } from '../stores/orgStore';

/**
 * Which partner the holding-area routes (`/pre-assignment/*`) act on.
 *
 * Partner scope: the token names it, the routes need no `?partnerId=`
 * (`partnerId: null`). System scope: the routes answer 400 without one
 * (routes/preAssignmentShared.ts resolvePartner), so the page takes the
 * partner of the current context: the selected organization's partner, else
 * the store's current partner. With neither (fleet view, nothing picked) the
 * page asks for an organization instead of sending a request that fails.
 */
export type PreAssignmentPartner =
  | { status: 'pending' }
  | { status: 'ready'; partnerId: string | null }
  | { status: 'needsOrg' };

export function usePreAssignmentPartner(): PreAssignmentPartner {
  const jwt = useJwtClaims();
  const orgPartnerId = useOrgStore((s) => s.organizations.find((o) => o.id === s.currentOrgId)?.partnerId ?? null);
  const currentPartnerId = useOrgStore((s) => s.currentPartnerId);
  const organizationsLoaded = useOrgStore((s) => s.organizationsLoaded);

  const isSystem = jwt.status === 'resolved' && jwt.claims.scope === 'system';
  const partnerId = isSystem ? (orgPartnerId ?? currentPartnerId) : null;
  const status: PreAssignmentPartner['status'] = jwt.status === 'unresolved'
    ? 'pending'
    : !isSystem || partnerId ? 'ready'
      : organizationsLoaded ? 'needsOrg' : 'pending';

  return useMemo<PreAssignmentPartner>(
    () => (status === 'ready' ? { status, partnerId } : { status }),
    [status, partnerId],
  );
}
