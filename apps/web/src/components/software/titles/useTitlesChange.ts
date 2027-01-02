import { useEffect, useRef } from 'react';
import { useListSetChange } from '../../shared/list/useListSetChange';

/**
 * Calls back when the list goes on to another set of titles: another filter or
 * search, or another site. For a question about a title that is still open then.
 */
export function useTitlesChange(siteId: string | null, onChange: () => void): void {
  useListSetChange(onChange);
  const latest = useRef(onChange);
  latest.current = onChange;
  const shown = useRef(siteId);
  useEffect(() => {
    if (shown.current === siteId) return;
    shown.current = siteId;
    latest.current();
  }, [siteId]);
}
