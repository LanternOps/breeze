import { useEffect, useState } from 'react';
import { usePermissions } from '../../lib/permissions';
import { fetchWithAuth } from '../../stores/auth';

const NONE: ReadonlySet<string> = new Set();

/**
 * The people whose record the viewer can open. The Users page lists only those
 * of the viewer's own scope, while an alert also names others: a technician of
 * the partner, or a person of the customer. Until the list is read, and when it
 * cannot be, nobody is: a name without a link is never wrong.
 */
export function useLinkableUsers(ids: ReadonlyArray<string | null | undefined>): ReadonlySet<string> {
  const { can } = usePermissions();
  const wanted = can('users', 'read') && ids.some(Boolean);
  const [listed, setListed] = useState(NONE);
  useEffect(() => {
    if (!wanted) return undefined;
    let active = true;
    void (async () => {
      try {
        const response = await fetchWithAuth('/users');
        if (!response.ok) throw new Error(`users: ${response.status}`);
        const users = (await response.json())?.data as Array<{ id: string }> | undefined;
        if (active && Array.isArray(users)) setListed(new Set(users.map(({ id }) => id)));
      } catch (err) {
        console.warn('[alerts] the users could not be read, so names are not links', err);
      }
    })();
    return () => { active = false; };
  }, [wanted]);
  return wanted ? listed : NONE;
}
