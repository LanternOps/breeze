import { useMemo } from 'react';
import type { OrgNamer } from '../../lib/nameWithOrg';
import { isGlobalScopeRoute } from '../../lib/routeScope';
import { useOrgStore } from '../../stores/orgStore';

type Owned = { orgId?: string | null };

/** Some pages, such as the scripts, list every organization whatever the header is on. */
const headerCounts = () => typeof window === 'undefined' || !isGlobalScopeRoute(window.location.pathname);

/**
 * Names the organization of a device where devices of several can stand side by side: the person
 * sees more than one and the header does not limit the page to one, or the list holds a device of
 * another one than the header's. Undefined elsewhere: then nobody names it.
 */
export function useDeviceOrgNamer(devices: readonly Owned[]): OrgNamer | undefined {
  const organizations = useOrgStore((state) => state.organizations);
  const headerOrgId = useOrgStore((state) => state.currentOrgId);
  const names = useMemo(() => new Map((organizations ?? []).map((org) => [org.id, org.name])), [organizations]);
  const several = names.size > 1 && (!headerOrgId || !headerCounts() || devices.some((device) => !!device.orgId && device.orgId !== headerOrgId));
  return useMemo(() => (several ? (orgId: string) => names.get(orgId) : undefined), [names, several]);
}

/** The organization of one device by name. Undefined when it is not to be named, or not known. */
export const deviceOrgName = (device: Owned | undefined, orgName: OrgNamer | undefined): string | undefined =>
  (device?.orgId ? orgName?.(device.orgId) : undefined);

/** How many organizations these devices belong to. Null when one of them does not say it. */
export function countDeviceOrgs(devices: readonly Owned[]): number | null {
  const ids = new Set(devices.map((device) => device.orgId));
  return ids.has(undefined) || ids.has(null) ? null : ids.size;
}
