import { useEffect, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';

/**
 * Whether this person is limited to certain sites; null until it is known, and
 * when it cannot be read. A list of theirs then leaves out what a figure of the
 * whole organization counts, so such a figure offers no link to it.
 */
export function useSiteLimit(enabled: boolean): boolean | null {
  const [limited, setLimited] = useState<boolean | null>(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let left = false;
    void (async () => {
      try {
        const response = await fetchWithAuth('/users/me');
        if (!response.ok) return;
        const { siteRestricted } = await response.json() as { siteRestricted?: unknown };
        if (!left && typeof siteRestricted === 'boolean') setLimited(siteRestricted);
      } catch {
        // Not known: the figure stays a figure.
      }
    })();
    return () => { left = true; };
  }, [enabled]);
  return limited;
}
