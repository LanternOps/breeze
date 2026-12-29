// Data for the Devices list Groups menu (#13184 W3b): every group the caller
// may see (`ownerScope=all`), and the saved filters the conversion to device
// groups left unconverted (the /filters shim, contract C8).
//
// Both lists belong to the organization scope the requests run in: `orgId`
// when the list is pinned to an organization (#14214), else the selected
// organization (fetchWithAuth adds it). `scopeKey` is the list's organization
// scope key: when it changes, both lists are cleared and read again, so a
// group of the previous organization cannot be picked meanwhile.
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '@/stores/auth';
import { optionsOrgInit } from './listOptionsOrg';
import {
  parseLegacySavedFilters,
  parseMenuGroups,
  type LegacySavedFilter,
  type MenuGroup,
} from './deviceGroupMenuData';

/** A read in `orgId`, or in the switcher's scope when there is none. */
function readInScope(path: string, orgId: string | null): Promise<Response> {
  const init = optionsOrgInit(orgId);
  return init ? fetchWithAuth(path, init) : fetchWithAuth(path);
}

export type MenuGroupsStatus = 'loading' | 'ready' | 'error';

/** `enabled` false reads nothing yet: the menu stays at loading. */
export function useMenuGroups(reloadKey = 0, scopeKey = '', orgId: string | null = null, enabled = true) {
  const [groups, setGroups] = useState<MenuGroup[]>([]);
  const [status, setStatus] = useState<MenuGroupsStatus>('loading');
  const [legacyFilters, setLegacyFilters] = useState<LegacySavedFilter[]>([]);
  const mounted = useRef(true);
  const loadSeq = useRef(0);
  const legacySeq = useRef(0);
  const loadedScopeKey = useRef<string | null>(scopeKey);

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

  const loadLegacyFilters = useCallback(async () => {
    const seq = ++legacySeq.current;
    const current = () => mounted.current && seq === legacySeq.current;
    try {
      const response = await readInScope('/filters', orgId);
      // 403 (no access) and 404 (the shim is gone) both mean "nothing to list".
      // The section is a leftover of the conversion, so any failure hides it
      // rather than raising an error the user cannot act on.
      if (!response.ok) {
        if (current()) setLegacyFilters([]);
        return;
      }
      const body = await response.json().catch(() => null);
      if (current()) setLegacyFilters(parseLegacySavedFilters(body));
    } catch {
      if (current()) setLegacyFilters([]);
    }
  }, [orgId]);

  useEffect(() => {
    const scopeChanged = loadedScopeKey.current !== scopeKey;
    loadedScopeKey.current = scopeKey;
    if (scopeChanged) setGroups([]);
    if (!enabled) {
      // An answer on its way is for a caller who may no longer read it.
      loadSeq.current += 1;
      // Nothing is on screen for the next read to keep.
      loadedScopeKey.current = null;
      setGroups([]);
      setStatus('loading');
      return;
    }
    // A new scope is a new list: show loading, not the old organization's groups.
    void loadGroups(reloadKey > 0 && !scopeChanged);
  }, [loadGroups, reloadKey, scopeKey, enabled]);

  useEffect(() => {
    setLegacyFilters([]);
    if (enabled) void loadLegacyFilters();
    else legacySeq.current += 1;
  }, [loadLegacyFilters, scopeKey, enabled]);

  return { groups, status, legacyFilters, reload: loadGroups };
}
