import { useEffect, useRef, useState } from 'react';
import type { PermissionResource } from '@breeze/shared';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import { hasPermission } from '../../lib/permissions';
import { fetchAndApplyPreferences, useAuthStore } from '../../stores/auth';

/**
 * Which slots a person's rights switch on. The stored permissions are those of
 * the sign-in, so one that is missing may have been given since: the account is
 * read once before its slot is left out. If that read fails nothing is known,
 * and the server decides, as it always does.
 *
 * One that is stored may have been taken away since: a slot that is refused (403)
 * has the account read again, once for a page, for a refusal can have another cause.
 */
export function useReadRights(resources: readonly PermissionResource[]) {
  const permissions = useAuthStore((s) => s.user?.permissions);
  const [account, setAccount] = useState<'asked' | 'known' | 'unknown'>('asked');
  useEffect(() => {
    const stored = () => useAuthStore.getState().user?.permissions;
    // From the store: the first render of a hydrating page has no user yet.
    const before = stored();
    if (resources.every((resource) => hasPermission(before, resource, 'read'))) {
      setAccount('known');
      return;
    }
    let live = true;
    void fetchAndApplyPreferences().then(() => {
      // An answer puts a new list into the store.
      if (live) setAccount(stored() !== undefined && stored() !== before ? 'known' : 'unknown');
    });
    return () => { live = false; };
  }, [resources]);

  const refused = useRef(false);
  const readAgain = useRef(false);
  refused.current = false;
  // After every render: `settled` says during it whether a slot was refused.
  useEffect(() => {
    if (!refused.current || readAgain.current) return;
    readAgain.current = true;
    const before = useAuthStore.getState().user?.permissions;
    void fetchAndApplyPreferences().then(() => {
      // Read at last, where an earlier read had failed: what it says counts.
      if (useAuthStore.getState().user?.permissions !== before) setAccount('known');
    });
  });

  const enabled = (resource: PermissionResource) => hasPermission(permissions, resource, 'read') || account === 'unknown';
  return {
    enabled,
    /** The account is being read: a right that is missing may have been given since. */
    asking: account === 'asked',
    /** The slot as its card may show it: loading, not missing, while the right is not known or the slot was only just switched on. */
    settled: <T>(resource: PermissionResource, slot: DashboardQueryState<T>): DashboardQueryState<T> => {
      if (slot.refusedStatus === 403 && hasPermission(permissions, resource, 'read')) refused.current = true;
      const waits = enabled(resource) ? slot.unavailable && slot.refusedStatus === undefined : account === 'asked';
      return waits ? { ...slot, isLoading: true, unavailable: false } : slot;
    },
  };
}
