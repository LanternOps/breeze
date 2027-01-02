import type { PermissionAction, PermissionResource } from '@breeze/shared';
import { fetchAndApplyPreferences, useAuthStore } from '../stores/auth';
import { hasPermission } from './permissions';

const lacks = (resource: PermissionResource, action: PermissionAction): boolean => {
  const permissions = useAuthStore.getState().user?.permissions;
  return permissions !== undefined && !hasPermission(permissions, resource, action);
};

let confirmation: { generation: number; answered: Promise<boolean> } | null = null;

/** After this time the rights count as not confirmed, so that nothing waits for them without end. */
const ANSWER_LIMIT_MS = 5_000;

/** Reads the rights of the person again; who asks while that read is under way waits for it too. False: there was no answer. */
function confirmRights(): Promise<boolean> {
  const { sessionGeneration: generation, user } = useAuthStore.getState();
  if (confirmation?.generation !== generation) {
    const read = fetchAndApplyPreferences().then(() => useAuthStore.getState().user?.permissions !== user?.permissions);
    const late = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ANSWER_LIMIT_MS));
    const asked = { generation, answered: Promise.race([read, late]) };
    // A right can be given while the page stays open: the next question is asked again.
    void asked.answered.finally(() => { if (confirmation === asked) confirmation = null; });
    confirmation = asked;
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
