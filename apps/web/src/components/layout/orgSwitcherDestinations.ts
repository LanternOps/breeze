import { encodeAlertsHash } from '@/components/alerts/alertsLink';
import { visibleTabs } from '@/components/organizations/record/orgRecordTabs';
import { DEVICE_STATIC_PAGES } from '@/lib/deviceStaticPages';
import { hasPermission } from '@/lib/permissions';
import type { Permission } from '@/stores/auth';
import type { ServiceManagementMode } from '@/stores/orgStore';

/** The pages the org switcher's pane offers, in render order. */
export const ORG_SWITCHER_DESTINATIONS = [
  'overview',
  'devices',
  'tickets',
  'alerts',
  'sites',
  'billing',
] as const;

export type OrgSwitcherDestination = (typeof ORG_SWITCHER_DESTINATIONS)[number];

/**
 * The address of a destination. `criticalAlerts` is the number the line shows,
 * if it shows one: it then opens those rows (`services/orgSummary.ts` counts the
 * active and the acknowledged ones). `alertsAreOpen`: the page shown is Alerts of
 * this organization. The other numbers are what their page lists
 * by itself: the devices with an agent, the Open queue, the sites.
 */
export function destinationTarget(
  dest: OrgSwitcherDestination,
  orgId: string,
  { criticalAlerts = 0, alertsAreOpen = false }: { criticalAlerts?: number; alertsAreOpen?: boolean } = {},
): string {
  // The id can come from a form field.
  const id = encodeURIComponent(orgId);
  const organization = `/organizations/${id}`;
  switch (dest) {
    case 'overview':
      return organization;
    case 'devices':
      return '/devices';
    case 'tickets':
      return '/tickets';
    case 'alerts':
      if (criticalAlerts === 0) return '/alerts';
      // From Alerts of another organization only an address that differs by more than
      // the hash loads the page anew; it drops `orgId` itself. On Alerts of this one
      // the open list follows the hash, and the router, which still holds the
      // dropped `orgId`, would take a second such address for a move within the page.
      return `/alerts${alertsAreOpen ? '' : `?orgId=${id}`}${encodeAlertsHash({ status: ['active', 'acknowledged'], severity: ['critical'] })}`;
    case 'sites':
      return `${organization}#sites`;
    case 'billing':
      return `${organization}#billing`;
  }
}

// Static pages that share a record route's prefix (`/devices/compare`, …).
const RECORD_STATIC_SIBLINGS: Record<string, ReadonlySet<string>> = {
  devices: DEVICE_STATIC_PAGES,
  organizations: new Set(),
  tickets: new Set(['new']),
};

/**
 * Where an org-NAME click in the switcher lands (#9027): on a record page
 * (`/devices/:id`, `/organizations/:id`, `/tickets/:id`) the user stays on that
 * record, so switching scope does not bounce them to a list that may be empty
 * for the new org. `undefined` elsewhere = the default switch behaviour. The
 * hash is dropped on purpose: a same-path navigation that carries a hash is a
 * scroll-to-anchor for the router, not a swap, so the switch would not settle.
 */
export function recordStayDestination(pathname: string, search = ''): string | undefined {
  const match = pathname.match(/^\/(devices|organizations|tickets)\/([^/]+)\/?$/);
  if (!match) return undefined;
  const [, section, segment] = match;
  if (RECORD_STATIC_SIBLINGS[section!]!.has(segment!)) return undefined;
  return `${pathname}${search}`;
}

/**
 * Which destinations this user can reach. Five of the six reuse the org record's
 * tab gating (permission + Service Management mode) verbatim; Alerts has no
 * record tab, so it is gated on `alerts:read` alone.
 */
export function visibleDestinations(
  permissions: Permission[] | undefined,
  mode: ServiceManagementMode,
): OrgSwitcherDestination[] {
  const tabs = new Set<string>(visibleTabs(permissions, mode));
  return ORG_SWITCHER_DESTINATIONS.filter((dest) =>
    dest === 'alerts' ? hasPermission(permissions, 'alerts', 'read') : tabs.has(dest),
  );
}
