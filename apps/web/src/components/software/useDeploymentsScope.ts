import { useOrgScope, orgScopeKey } from '../../hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';

export interface DeploymentsScope {
  /**
   * The deployment reads need one organization and none is chosen. With a single
   * organization the server takes that one by itself.
   */
  needsOrg: boolean;
  /** Changes with the organization in view: part of what a read asks for. */
  key: string;
}

/** Whether `GET /software/deployments` and its summary can be answered for the organization in the header. */
export function useDeploymentsScope(): DeploymentsScope {
  const scope = useOrgScope();
  const orgCount = useOrgStore((s) => s.organizations.length);
  return { needsOrg: scope.scope === 'all' && orgCount !== 1, key: orgScopeKey(scope) };
}
