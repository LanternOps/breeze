// Links from the organization record's Overview to destinations that open for
// one organization (#14525, spec 2026-12-19 §4.3). Each href is written with
// the destination's OWN hash writer, and `orgLinks.test.ts` feeds every href
// back through the real parser. Each returns null for an id that is not a uuid,
// so nothing but known fragments reaches an anchor.
//
// Only policies carry the organization in the link. The other destinations read
// the header's organization, so the caller switches to this one first
// (`applyOrgSwitch`).
//
// Below them: the addresses of the rows that a number of the Overview counts,
// in the record's own tabs and on the alerts page.
import type { FilterCondition } from '@breeze/shared';
import { encodeAlertsHash } from '@/components/alerts/alertsLink';
import type { AlertSeverity } from '@/components/alerts/alertConfig';
import { ORG_RECORD_TABS, type OrgRecordTab } from '@/components/organizations/record/orgRecordTabs';
import { EMPTY_LIST_HASH_STATE, writeListHash, type ListHashState } from '@/components/shared/list/useListHashState';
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

/** The devices of the Overview's strip, by state. */
export type OrgDeviceState = 'online' | 'offline' | 'maintenance' | 'quarantined' | 'updating' | 'pending';

/** A tab of the record with one of its lists on the rows of one status. `list` is the list's own hash prefix. */
function tabOnStatus(tab: OrgRecordTab, list: string, status: string, more: Partial<ListHashState> = {}): string {
  const condition: FilterCondition = { field: 'status', operator: 'equals', value: status };
  return writeListHash(
    `#${tab}`,
    { ...EMPTY_LIST_HASH_STATE, filter: { operator: 'AND', conditions: [condition] }, ...more },
    { hashPrefix: list, knownTabs: ORG_RECORD_TABS },
  );
}

/** The Devices tab on the agents of one state: what the summary counts for it. */
export const devicesInStateHash = (state: OrgDeviceState): string => tabOnStatus('devices', 'devices', state, { cls: 'agent' });

/** The Tickets tab on the tickets that wait for the customer: status `pending`. */
export const awaitingCustomerTicketsHash = (): string => tabOnStatus('tickets', 'tickets', 'pending');

/** The billing tab with its invoices on the overdue ones. */
export const overdueInvoicesHash = (): string => tabOnStatus('billing', 'invoices', 'overdue');

/** The billing tab with its contracts on the active ones. */
export const activeContractsHash = (): string => tabOnStatus('billing', 'contracts', 'active');

/** The alerts page's filter for what the summary counts as open, of some severities or of all. */
export const openAlertsHash = (severity?: AlertSeverity[]): string =>
  encodeAlertsHash({ status: ['active', 'acknowledged'], ...(severity ? { severity } : {}) });
