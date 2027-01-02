import { useSiteLimit } from '@/lib/siteLimit';
import { usePermissions } from '../../../lib/permissions';
import { knownKeepRemovingAllowed, useTitleRemovalSummaryVersion } from '../removal/TitleRemovalStatus';

/**
 * A person with the right to change software lists who is limited to some sites
 * of the organization: the server refuses them every change that holds for the
 * whole organization. While the limit of the person is not known, the answer
 * beside the removal progress of the titles on screen says it too; false until
 * one of the two is there.
 */
export function useSiteLimited(orgId: string | null, siteId: string | null): boolean {
  const canWrite = usePermissions().can('devices', 'write');
  const limit = useSiteLimit();
  // The answer lands after the first draw.
  useTitleRemovalSummaryVersion();
  if (!canWrite) return false;
  return limit === 'unknown' ? knownKeepRemovingAllowed(orgId, siteId) === false : limit === 'limited';
}
