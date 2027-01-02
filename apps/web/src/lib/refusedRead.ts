import type { PermissionAction, PermissionResource } from '@breeze/shared';
import { fetchAndApplyPreferences, useAuthStore } from '../stores/auth';
import { hasPermission } from './permissions';

const lacks = (resource: PermissionResource, action: PermissionAction): boolean => {
  const permissions = useAuthStore.getState().user?.permissions;
  return permissions !== undefined && !hasPermission(permissions, resource, action);
};

let confirmation: { generation: number; answered: Promise<boolean> } | null = null;

/** Reads the rights of the person again, once for each page and sign-in. False: there was no answer. */
function confirmRights(): Promise<boolean> {
  const { sessionGeneration: generation, user } = useAuthStore.getState();
  if (confirmation?.generation !== generation) {
    const answered = fetchAndApplyPreferences().then(() => useAuthStore.getState().user?.permissions !== user?.permissions);
    confirmation = { generation, answered };
  }
  return confirmation.answered;
}

/**
 * Whether the server would refuse a read for lack of this right, so that it need not be asked.
 * The stored list outlives a change of the role, so a "no" of it is confirmed first. False at once
 * when the list has the right or is not known; also when nothing confirms it: then the server decides.
 */
export function isRefused(resource: PermissionResource, action: PermissionAction): false | Promise<boolean> {
  return lacks(resource, action) && confirmRights().then((answered) => answered && lacks(resource, action));
}
