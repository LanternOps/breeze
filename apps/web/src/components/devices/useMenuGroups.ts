// Data for the Devices list Groups menu (#13184 W3b): every group the caller
// may see (`ownerScope=all`), and the saved filters the conversion to device
// groups left unconverted (the /filters shim, contract C8).
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '@/stores/auth';
import {
  parseLegacySavedFilters,
  parseMenuGroups,
  type LegacySavedFilter,
  type MenuGroup,
} from './deviceGroupMenuData';

export type MenuGroupsStatus = 'loading' | 'ready' | 'error';

export function useMenuGroups(reloadKey = 0) {
  const [groups, setGroups] = useState<MenuGroup[]>([]);
  const [status, setStatus] = useState<MenuGroupsStatus>('loading');
  const [legacyFilters, setLegacyFilters] = useState<LegacySavedFilter[]>([]);
  const mounted = useRef(true);
  const loadSeq = useRef(0);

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
      const response = await fetchWithAuth('/device-groups?ownerScope=all');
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
  }, []);

  const loadLegacyFilters = useCallback(async () => {
    try {
      const response = await fetchWithAuth('/filters');
      // 403 (no access) and 404 (the shim is gone) both mean "nothing to list".
      // The section is a leftover of the conversion, so any failure hides it
      // rather than raising an error the user cannot act on.
      if (!response.ok) {
        if (mounted.current) setLegacyFilters([]);
        return;
      }
      const body = await response.json().catch(() => null);
      if (mounted.current) setLegacyFilters(parseLegacySavedFilters(body));
    } catch {
      if (mounted.current) setLegacyFilters([]);
    }
  }, []);

  useEffect(() => {
    void loadGroups(reloadKey > 0);
  }, [loadGroups, reloadKey]);

  useEffect(() => {
    void loadLegacyFilters();
  }, [loadLegacyFilters]);

  return { groups, status, legacyFilters, reload: loadGroups };
}
