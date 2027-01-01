import { usePermissions } from '../../../lib/permissions';
import { knownKeepRemovingAllowed, useTitleRemovalSummaryVersion } from '../removal/TitleRemovalStatus';

/**
 * A person with the right to change software lists who is limited to some sites
 * of the organization: the server refuses them every change that holds for the
 * whole organization. It says so beside the removal progress of the titles on
 * screen; false until that answer is there.
 */
export function useSiteLimited(orgId: string | null, siteId: string | null): boolean {
  const canWrite = usePermissions().can('devices', 'write');
  // The answer lands after the first draw.
  useTitleRemovalSummaryVersion();
  return canWrite && knownKeepRemovingAllowed(orgId, siteId) === false;
}
