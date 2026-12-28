// The one producer of links that open a site's record, or open a destination
// for a site's organization (#14515, spec 2026-12-19 §4.3/§4.4). Each href is
// written with the destination's OWN hash writer, so producer and parser cannot
// drift; `siteLinks.test.ts` feeds every href back through the real parser.
//
// Every function returns null for an id that is not a uuid, so nothing but
// known fragments reaches an anchor (ids can originate from a pasted hash).
import type { SiteAppliedPolicyRow } from '@breeze/shared';
import { inventorySiteHash } from '@/components/software/softwareDeviceList';
import { formatTopologyHash } from '@/components/topology/topologyHash';
import { formatDiscoveryHash } from '@/components/discovery/discoveryHash';
import { DEFAULT_PRINTER_FILTERS } from '@/components/monitoring/printers/printerFilters';
import { writePrintersHash } from '@/components/monitoring/printers/printersHash';
import { writeMonitoringHash } from '@/components/monitoring/monitoringHash';
import { EMPTY_LIST_HASH_STATE, writeListHash } from '@/components/shared/list/useListHashState';
import { DEFAULT_LIST_STATE, serializeListHash } from '@/components/configurationPolicies/policyListQuery';
import { isOrgIdForHash } from '@/components/devices/orgIdShape';
import { hashFor as ticketsQueueHash } from '@/components/tickets/ticketsPageHash';
import { SITE_RECORD_TABS, type SiteRecordTab } from '@/components/sites/record/siteRecordTabs';
import { encodeAlertsHash } from '@/components/alerts/alertsHash';

/** The site record's path. W14 moves it to `/sites/<id>`; only this changes. */
function recordPath(siteId: string): string {
  return `/settings/sites/${siteId}`;
}

/** A tab of the site's record. */
export function siteRecordHref(siteId: string, tab: SiteRecordTab): string | null {
  if (!isOrgIdForHash(siteId)) return null;
  return `${recordPath(siteId)}#${tab}`;
}

export const siteOverviewTab = (siteId: string): string | null => siteRecordHref(siteId, 'overview');
export const sitePoliciesTab = (siteId: string): string | null => siteRecordHref(siteId, 'policies');

/** The site's Devices tab, carrying the `siteId equals` preset the shared list reads. */
export function siteDevicesTab(site: { id: string; orgId: string }): string | null {
  if (!isOrgIdForHash(site.id) || !isOrgIdForHash(site.orgId)) return null;
  const hash = writeListHash(
    '#devices',
    {
      ...EMPTY_LIST_HASH_STATE,
      filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: site.id }] },
    },
    { hashPrefix: 'devices', knownTabs: SITE_RECORD_TABS },
  );
  return `${recordPath(site.id)}${hash}`;
}

/**
 * The site's Devices tab on the devices one configuration policy covers here
 * (#14513): the site preset plus the assignment's group, operating systems and
 * roles, in the agent class. The list's total is the row's `matchingDevices`;
 * `site-applied-policy-links.json` in `@breeze/shared` holds both sides to it.
 * Null when no filter states those devices: a withheld group, or an empty
 * operating system or role list, which matches no device.
 */
export function siteDevicesMatching(
  site: { id: string; orgId: string },
  row: Pick<SiteAppliedPolicyRow, 'level' | 'group' | 'roleFilter' | 'osFilter'>,
): string | null {
  if (!isOrgIdForHash(site.id) || !isOrgIdForHash(site.orgId)) return null;
  if (row.level === 'device_group' && !(row.group && isOrgIdForHash(row.group.id))) return null;
  if (row.osFilter?.length === 0 || row.roleFilter?.length === 0) return null;
  const hash = writeListHash(
    '#devices',
    {
      ...EMPTY_LIST_HASH_STATE,
      cls: 'agent',
      filter: {
        operator: 'AND',
        conditions: [
          { field: 'siteId', operator: 'equals', value: site.id },
          ...(row.group ? [{ field: 'groupId', operator: 'equals' as const, value: row.group.id }] : []),
          ...(row.osFilter ? [{ field: 'osType', operator: 'in' as const, value: row.osFilter }] : []),
          ...(row.roleFilter ? [{ field: 'deviceRole', operator: 'in' as const, value: row.roleFilter }] : []),
        ],
      },
    },
    { hashPrefix: 'devices', knownTabs: SITE_RECORD_TABS },
  );
  return `${recordPath(site.id)}${hash}`;
}

/**
 * The Devices page with Add device open on this site. The page works in the
 * header's organization, so the caller switches to the site's organization first.
 */
export function siteAddDevice(siteId: string): string | null {
  if (!isOrgIdForHash(siteId)) return null;
  return `/devices#add-device&site=${siteId}`;
}

/** All configuration policies of one organization. */
export function orgPolicies(orgId: string): string | null {
  if (!isOrgIdForHash(orgId)) return null;
  return `/configuration-policies#${serializeListHash({ ...DEFAULT_LIST_STATE, org: orgId })}`;
}

/**
 * Open tickets on the site's devices (`/tickets#site=<id>&queue=open`): the
 * open queue, not the tab last used, filtered by each ticket's device's current site. Tickets with no device are not in it.
 */
export function siteDeviceTickets(siteId: string): string | null {
  if (!isOrgIdForHash(siteId)) return null;
  return `/tickets${ticketsQueueHash({ selection: null, siteId, queue: 'open' })}`;
}

/**
 * The organization's tickets. Partner and system scope open the organization
 * record's Tickets tab; an organization user cannot open that record, so they
 * get the queue, which follows the header switcher.
 */
export function orgTickets(orgId: string, scope: 'partner' | 'organization' | 'system'): string | null {
  if (!isOrgIdForHash(orgId)) return null;
  return scope === 'organization' ? '/tickets' : `/organizations/${orgId}#tickets`;
}

/** The open (active and acknowledged) alerts the site owns: `#filters=<active or acknowledged>&site=<id>`. */
export function siteAlerts(siteId: string): string | null {
  if (!isOrgIdForHash(siteId)) return null;
  return `/alerts${encodeAlertsHash({ status: ['active', 'acknowledged'], site: siteId })}`;
}

/** The site's network map, in the map's own grammar (`#topology/site/<id>/view/overview`). */
export function networkMap(siteId: string): string | null {
  if (!isOrgIdForHash(siteId)) return null;
  return `/discovery#${formatTopologyHash({ siteId, view: 'overview', search: '' })}`;
}

/** The site's discovered network assets (`#assets/site/<id>`). */
export function discoveredAssets(siteId: string): string | null {
  if (!isOrgIdForHash(siteId)) return null;
  return `/discovery#${formatDiscoveryHash({ tab: 'assets', siteId })}`;
}

/** The site's printers, on the supplies tab (`#supplies&site=<id>`). */
export function sitePrinters(siteId: string): string | null {
  if (!isOrgIdForHash(siteId)) return null;
  return `/monitoring/printers${writePrintersHash('', { tab: 'supplies', filters: { ...DEFAULT_PRINTER_FILTERS, siteId } })}`;
}

/** The site's monitored network assets, on the Network page (`#assets&site=<id>`). */
export function siteNetworkMonitoring(siteId: string): string | null {
  if (!isOrgIdForHash(siteId)) return null;
  return `/monitoring${writeMonitoringHash('', { view: 'assets', siteId })}`;
}

/** The site's network baselines (`#baselines/site/<id>`). */
export function networkBaselines(siteId: string): string | null {
  if (!isOrgIdForHash(siteId)) return null;
  return `/discovery#${formatDiscoveryHash({ tab: 'baselines', siteId })}`;
}

/** The site's network changes (`#changes/site/<id>`). */
export function networkChanges(siteId: string): string | null {
  if (!isOrgIdForHash(siteId)) return null;
  return `/discovery#${formatDiscoveryHash({ tab: 'changes', siteId })}`;
}

/** The software installed on the site's devices (`#inventory&site=<id>`). */
export function siteSoftware(siteId: string): string | null {
  if (!isOrgIdForHash(siteId)) return null;
  return `/software-inventory#${inventorySiteHash(siteId)}`;
}

/** The site's Devices tab on one device class, or `all` three (`devices.class=<cls>`), with the same site preset as `siteDevicesTab`. */
export function siteDevicesClassTab(site: { id: string; orgId: string }, cls: 'agent' | 'network' | 'manual' | 'all'): string | null {
  if (!isOrgIdForHash(site.id) || !isOrgIdForHash(site.orgId)) return null;
  const hash = writeListHash(
    '#devices',
    {
      ...EMPTY_LIST_HASH_STATE,
      cls,
      filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: site.id }] },
    },
    { hashPrefix: 'devices', knownTabs: SITE_RECORD_TABS },
  );
  return `${recordPath(site.id)}${hash}`;
}

/** The site's open alerts of one severity (`#filters=<open and of that severity>&site=<id>`). */
export function siteAlertsBySeverity(siteId: string, severity: 'critical' | 'high'): string | null {
  if (!isOrgIdForHash(siteId)) return null;
  return `/alerts${encodeAlertsHash({ status: ['active', 'acknowledged'], severity: [severity], site: siteId })}`;
}
