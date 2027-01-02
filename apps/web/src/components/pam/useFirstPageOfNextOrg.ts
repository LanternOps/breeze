import { useLayoutEffect } from 'react';
import { getOrgScope, orgScopeKey } from '../../hooks/useOrgScope';

/**
 * Another organization opens a tab anew (`PamPage`), at its first page. The address
 * has to say so before that tab reads it. A scope found out after the start is no change.
 */
export function useFirstPageOfNextOrg(pageOf: (hash: string) => number, goToFirst: () => void) {
  useLayoutEffect(() => {
    const opened = getOrgScope();
    return () => {
      const now = getOrgScope();
      if (!opened.ready || !now.ready || orgScopeKey(opened) === orgScopeKey(now)) return;
      if (pageOf(window.location.hash) > 1) goToFirst();
    };
    // Read when the tab closes: the callers' `change` goes by refs.
  }, []);
}
