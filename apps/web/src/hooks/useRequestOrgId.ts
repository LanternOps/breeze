import { getAmbientOrgId } from '../stores/auth';
import { useOrgStore } from '../stores/orgStore';

/**
 * The organization that a request of this part of the page names: the pinned
 * one, else the one `fetchWithAuth` adds from the header. Null when it names
 * none. Renders again when it changes, also when the first one is chosen after
 * the page has loaded.
 */
export function useRequestOrgId(pinnedOrgId?: string | null): string | null {
  // The store only says when to look again; `fetchWithAuth` asks the same function.
  const ambient = useOrgStore(() => getAmbientOrgId());
  return pinnedOrgId ?? ambient;
}
