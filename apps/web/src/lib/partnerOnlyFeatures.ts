import { useJwtClaims } from './authScope';

/**
 * Ticket billing, parts, checklists, approvals, ticket config and response
 * templates are partner-only on the API (`requireScope('partner', 'system')`),
 * so an organization-scope token gets a guaranteed 403 from every one of them
 * (#13578). Callers skip the request, and render as "feature not available",
 * only when the scope is KNOWN to be organization. An unresolved or undecodable
 * token keeps today's behaviour (let the server decide). UX only: the server
 * re-enforces scope.
 */
export function useIsOrganizationScope(): boolean {
  const state = useJwtClaims();
  return state.status === 'resolved' && state.claims.scope === 'organization';
}
