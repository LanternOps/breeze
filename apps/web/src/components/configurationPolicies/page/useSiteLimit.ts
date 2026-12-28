import { useEffect, useState } from 'react';
import { useJwtClaims } from '@/lib/authScope';
import { fetchWithAuth } from '../../../stores/auth';
import { parsePolicyAccess } from './viewerAccess';

/** `unknown` while it is read; `none` also when it cannot be read, which leaves it to the server. */
export type SiteLimit = 'unknown' | 'none' | 'limited';

/**
 * Whether this person is limited to some sites, and so may change no policy at all. The list does not
 * say so; the page of a policy does (`access`), for a policy of their own organization: one of the MSP
 * gives another reason. Only somebody of an organization can have the limit, and without a policy of
 * its own in the list there is nobody to ask.
 */
export function useSiteLimit(policies: ReadonlyArray<{ id: string; orgId: string | null }>, listRead: boolean): SiteLimit {
  const claims = useJwtClaims();
  const inOrganization = claims.status === 'resolved' && claims.claims.scope === 'organization';
  const [answer, setAnswer] = useState<'none' | 'limited' | null>(null);
  const ask = inOrganization && answer === null ? policies.find((policy) => policy.orgId !== null)?.id : undefined;
  useEffect(() => {
    if (!ask) return;
    let current = true;
    void (async () => {
      let limited = false;
      try {
        const response = await fetchWithAuth(`/configuration-policies/${ask}`, { skipOrgIdInjection: true });
        const access = response.ok ? parsePolicyAccess((await response.json())?.access) : null;
        limited = access?.reason === 'site_restricted';
      } catch (err) {
        console.error('[configuration policies] the limit to sites could not be read', err);
      }
      if (current) setAnswer(limited ? 'limited' : 'none');
    })();
    return () => {
      current = false;
    };
  }, [ask]);
  if (claims.status !== 'resolved') return 'unknown';
  if (!inOrganization) return 'none';
  return answer ?? (ask || !listRead ? 'unknown' : 'none');
}
