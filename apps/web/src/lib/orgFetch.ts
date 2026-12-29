import { fetchWithAuth, type FetchWithAuthOptions } from '@/stores/auth';

/** What a caller that names its organization may still pass on. */
export type OrgRequestInit = Omit<FetchWithAuthOptions, 'orgIdOverride' | 'skipOrgIdInjection'>;

/**
 * `fetchWithAuth` for one organization, whatever the header stands on. Without
 * an organization the header's applies, as it does for a plain `fetchWithAuth`.
 */
export function fetchForOrg(orgId: string | null | undefined, path: string, init?: OrgRequestInit): Promise<Response> {
  if (orgId) return fetchWithAuth(path, { ...init, orgIdOverride: orgId });
  return init === undefined ? fetchWithAuth(path) : fetchWithAuth(path, init);
}
