// Links from the organization record's Overview to destinations that open for
// one organization (#14525, spec 2026-12-19 §4.3). Each href is written with
// the destination's OWN hash writer, and `orgLinks.test.ts` feeds every href
// back through the real parser. Each returns null for an id that is not a uuid,
// so nothing but known fragments reaches an anchor.
//
// Only policies carry the organization in the link. The other destinations read
// the header's organization, so the caller switches to this one first
// (`applyOrgSwitch`).
import { formatTopologyHash } from '@/components/topology/topologyHash';
import { formatDiscoveryHash } from '@/components/discovery/discoveryHash';
import { DEFAULT_LIST_STATE, serializeListHash } from '@/components/configurationPolicies/policyListQuery';
import { isOrgIdForHash } from '@/components/devices/orgIdShape';

/** The organization's configuration policies (page-local `org=<id>` in the hash). */
export function orgConfigPolicies(orgId: string): string | null {
  if (!isOrgIdForHash(orgId)) return null;
  return `/configuration-policies#${serializeListHash({ ...DEFAULT_LIST_STATE, org: orgId })}`;
}

/** Software inventory, in the header's organization. */
export function orgSoftwareInventory(orgId: string): string | null {
  if (!isOrgIdForHash(orgId)) return null;
  return '/software-inventory';
}

/** Discovered network assets, in the header's organization. */
export function orgNetworkAssets(orgId: string): string | null {
  if (!isOrgIdForHash(orgId)) return null;
  return `/discovery#${formatDiscoveryHash({ tab: 'assets' })}`;
}

/** Printers, in the header's organization. */
export function orgPrinters(orgId: string): string | null {
  if (!isOrgIdForHash(orgId)) return null;
  return '/monitoring/printers';
}

/** The custom fields devices of this organization have, in the header's organization. */
export function orgCustomFields(orgId: string): string | null {
  if (!isOrgIdForHash(orgId)) return null;
  return '/settings/custom-fields';
}

/** Device backup, in the header's organization. */
export function orgBackups(orgId: string): string | null {
  if (!isOrgIdForHash(orgId)) return null;
  return '/backup';
}

/** The network map, in the header's organization (no site: the organization's whole map). */
export function orgNetworkMap(orgId: string): string | null {
  if (!isOrgIdForHash(orgId)) return null;
  return `/discovery#${formatTopologyHash({ view: 'overview', search: '' })}`;
}
