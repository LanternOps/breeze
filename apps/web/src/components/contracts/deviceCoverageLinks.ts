// The one producer of coverage-notice deep links (#3205 W06). Built with the
// devices list's OWN hash writer so producer and consumer cannot drift:
// `#orgId=…` (the org switcher's) + the list's `filters` and `class` (C8).
import { withRemovedInHash } from '../devices/list/removedDevices';
import { devicesListHref } from '../devices/list/devicesHref';
import { isOrgIdForHash } from '../devices/orgIdShape';
import { DEVICE_ROLES } from '@/lib/deviceRoles';

/** The agent-class devices list pinned to one org and filtered to one site
 *  (#9791 §4.5). Built from the list's own encoders so the site page's count and
 *  its "View all" cannot drift: `deviceClass=agent` matches what the count
 *  query counts (agents only; ephemeral, parked and decommissioned rows are
 *  absent from that list too). Returns null for a non-uuid org or site, so only
 *  the three known fragments ever reach the anchor's href. */
export function siteDevicesHref(orgId: string, siteId: string): string | null {
  if (!isOrgIdForHash(orgId) || !isOrgIdForHash(siteId)) return null;
  return devicesListHref({
    orgId,
    cls: 'agent',
    filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: siteId }] },
  });
}

/** The same list with the removed devices shown: the ones that keep a site from being deleted. */
export function siteRemovedDevicesHref(orgId: string, siteId: string): string | null {
  const href = siteDevicesHref(orgId, siteId);
  if (!href) return null;
  const [path, hash] = href.split('#');
  return `${path}${withRemovedInHash(`#${hash}`, true)}`;
}

/** The devices list filtered to one device role, in one org. Returns null for a
 *  role the filter engine does not know, so an unexpected device_role value
 *  renders as plain text rather than a link that matches nothing — and null for
 *  an org id that is not a uuid, so nothing but the two known fragments ever
 *  reaches the anchor's href (the org id can originate from the page hash). */
export function devicesUrlForRole(role: string, orgId: string | null): string | null {
  if (!(DEVICE_ROLES as readonly string[]).includes(role)) return null;
  if (orgId !== null && !isOrgIdForHash(orgId)) return null;
  return devicesListHref({
    orgId,
    filter: { operator: 'AND', conditions: [{ field: 'deviceRole', operator: 'equals', value: role }] },
  });
}
