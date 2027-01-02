import { useEffect, useState } from 'react';
import type { PermissionResource } from '@breeze/shared';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import { hasPermission } from '../../lib/permissions';
import { fetchAndApplyPreferences, useAuthStore } from '../../stores/auth';

/**
 * Which slots a person's rights switch on. The stored permissions are those of
 * the sign-in, so one that is missing may have been given since: the account is
 * read once before its slot is left out. If that read fails nothing is known,
 * and the server decides, as it always does.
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

  const enabled = (resource: PermissionResource) => hasPermission(permissions, resource, 'read') || account === 'unknown';
  return {
    enabled,
    /** The slot as its card may show it: loading, not missing, while the right is not known or the slot was only just switched on. */
    settled: <T>(resource: PermissionResource, slot: DashboardQueryState<T>): DashboardQueryState<T> => {
      const waits = enabled(resource) ? slot.unavailable && slot.refusedStatus === undefined : account === 'asked';
      return waits ? { ...slot, isLoading: true, unavailable: false } : slot;
    },
  };
}
