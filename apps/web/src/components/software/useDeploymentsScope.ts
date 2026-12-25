import { useOrgScope, orgScopeKey } from '../../hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';

export interface DeploymentsScope {
  /**
   * Whether the deployment reads can be answered:
   * - `ready`: for one organization. With a single one the server takes it by itself.
   * - `needsOrg`: they need one organization and none is chosen, or there is none.
   * - `loading`, `failed`: the organizations are not known (yet), so nothing is asked.
   */
  status: 'ready' | 'needsOrg' | 'loading' | 'failed';
  /** Changes with the organization in view: part of what a read asks for. */
  key: string;
}

/** Whether `GET /software/deployments` and its summary can be answered for the organization in the header. */
export function useDeploymentsScope(): DeploymentsScope {
  const scope = useOrgScope();
  const orgCount = useOrgStore((s) => s.organizations.length);
  const orgsFailed = useOrgStore((s) => Boolean(s.organizationsFailure));
  const orgsLoaded = useOrgStore((s) => s.organizationsLoaded);
  // "All organizations" is a stored choice: it stands also before, and without, a list of them.
  const orgsUnknown = scope.scope === 'all' && orgCount === 0 && !orgsLoaded;
  const status = scope.status === 'loading' || (orgsUnknown && !orgsFailed) ? 'loading'
    : scope.status === 'error' || orgsUnknown ? 'failed'
      : scope.status === 'empty' || (scope.scope === 'all' && orgCount !== 1) ? 'needsOrg'
        : 'ready';
  return { status, key: orgScopeKey(scope) };
}
