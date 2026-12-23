import type { EntityKind } from '../shared/EntityLink';
import { isOrgIdForHash } from '../devices/orgIdShape';
import { getJwtClaims } from '@/lib/authScope';
import type { usePermissions } from '@/lib/permissions';

/** The resource types that have a page of their own, and the grant that opens it. */
const RESOURCE_PAGES: Record<string, { kind: EntityKind; resource: Parameters<ReturnType<typeof usePermissions>['can']>[0] }> = {
  device: { kind: 'device', resource: 'devices' },
  organization: { kind: 'org', resource: 'organizations' },
  site: { kind: 'site', resource: 'sites' },
  ticket: { kind: 'ticket', resource: 'tickets' },
  alert: { kind: 'alert', resource: 'alerts' },
  configuration_policy: { kind: 'policy', resource: 'devices' },
};

/**
 * The page of an entry's resource, or null when there is nothing to open: the
 * type has no page, the entry carries no id, the entry is about its removal, or
 * the person may not open it.
 */
export function auditResourceLink(
  entry: { action: string; resourceType: string; resourceId?: string },
  can: ReturnType<typeof usePermissions>['can'],
): { kind: EntityKind; id: string } | null {
  const page = Object.hasOwn(RESOURCE_PAGES, entry.resourceType) ? RESOURCE_PAGES[entry.resourceType] : undefined;
  if (!page || !entry.resourceId || !isOrgIdForHash(entry.resourceId)) return null;
  // The organization page answers nobody who signed in to one organization.
  if (page.kind === 'org' && getJwtClaims().scope === 'organization') return null;
  if (/[._](delete|deleted|remove|removed|purge|purged)$/.test(entry.action)) return null;
  return can(page.resource, 'read') ? { kind: page.kind, id: entry.resourceId } : null;
}
