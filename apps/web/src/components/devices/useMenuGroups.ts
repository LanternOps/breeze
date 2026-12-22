// Data for the Devices list Groups menu (#13184 W3b): every group the caller
// may see (`ownerScope=all`).
//
// The list belongs to the organization scope the request runs in: `orgId`
// when the list is pinned to an organization (#14214), else the selected
// organization (fetchWithAuth adds it). `scopeKey` is the list's organization
// scope key: when it changes, the list is cleared and read again, so a group
// of the previous organization cannot be picked meanwhile.
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '@/stores/auth';
import { optionsOrgInit } from './listOptionsOrg';
import { parseMenuGroups, type MenuGroup } from './deviceGroupMenuData';

/** A read in `orgId`, or in the switcher's scope when there is none. */
function readInScope(path: string, orgId: string | null): Promise<Response> {
  const init = optionsOrgInit(orgId);
  return init ? fetchWithAuth(path, init) : fetchWithAuth(path);
}

export type MenuGroupsStatus = 'loading' | 'ready' | 'error';

export function useMenuGroups(reloadKey = 0, scopeKey = '', orgId: string | null = null) {
  const [groups, setGroups] = useState<MenuGroup[]>([]);
  const [status, setStatus] = useState<MenuGroupsStatus>('loading');
  const mounted = useRef(true);
  const loadSeq = useRef(0);
  const loadedScopeKey = useRef(scopeKey);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** `quiet` keeps the current list on screen while it is re-read. */
  const loadGroups = useCallback(async (quiet = false) => {
    const seq = ++loadSeq.current;
    if (!quiet) setStatus('loading');
    try {
      const response = await readInScope('/device-groups?ownerScope=all', orgId);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json().catch(() => null);
      if (!mounted.current || seq !== loadSeq.current) return;
      setGroups(parseMenuGroups(body));
      setStatus('ready');
    } catch {
      if (!mounted.current || seq !== loadSeq.current) return;
      // A quiet re-read that fails keeps the list the user is looking at.
      if (!quiet) setStatus('error');
    }
  }, [orgId]);

  useEffect(() => {
    const scopeChanged = loadedScopeKey.current !== scopeKey;
    loadedScopeKey.current = scopeKey;
    if (scopeChanged) setGroups([]);
    // A new scope is a new list: show loading, not the old organization's groups.
    void loadGroups(reloadKey > 0 && !scopeChanged);
  }, [loadGroups, reloadKey, scopeKey]);

  return { groups, status, reload: loadGroups };
}
