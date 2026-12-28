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
 * True when the entry's id does not stand for the one thing the entry is about:
 * a bulk action on tickets carries one of them as its id (`routes/tickets/bulk.ts`),
 * and the conversion of network checks carries the organization's when it wrote
 * no policy (`routes/monitorDefinitions.conversion.ts`).
 */
function idIsNotTheSubject({ action, details }: { action: string; details?: string }): boolean {
  if (action === 'network_check.convert_to_monitor') return true;
  if (!action.startsWith('ticket.bulk_')) return false;
  try {
    const { ticketIds } = JSON.parse(details ?? '{}') as { ticketIds?: unknown };
    return !Array.isArray(ticketIds) || ticketIds.length !== 1;
  } catch {
    return true;
  }
}

/**
 * The organization of these entries was merged into another one or erased, and
 * its page answers "not found". `requested` is the only one of a merge that the
 * surviving organization keeps; the server writes it when the merge starts. A
 * failed merge (`org.merge.failed`, `unfenced_by_sweeper`) leaves the organization.
 */
const ORGANIZATION_IS_GONE: ReadonlySet<string> = new Set([
  'org.merge.requested',
  'org.merge.completed',
  'org.merge.erasure_enqueued',
  'org.merge.stamped_by_sweeper',
  'org.merge.shell_stamp_failed',
  'tenant.erasure.completed',
  'tenant.erasure.deferred_evidence_hold',
]);

/**
 * The page of an entry's resource, or null when there is nothing to open: the
 * type has no page, the entry carries no id or is about several things, the
 * entry is about its removal or its merge into another one, or the person may not open it.
 */
export function auditResourceLink(
  entry: { action: string; resourceType: string; resourceId?: string; details?: string },
  can: ReturnType<typeof usePermissions>['can'],
): { kind: EntityKind; id: string } | null {
  const page = Object.hasOwn(RESOURCE_PAGES, entry.resourceType) ? RESOURCE_PAGES[entry.resourceType] : undefined;
  if (!page || !entry.resourceId || !isOrgIdForHash(entry.resourceId)) return null;
  if (idIsNotTheSubject(entry)) return null;
  // The organization page answers nobody who signed in to one organization.
  if (page.kind === 'org' && getJwtClaims().scope === 'organization') return null;
  if (/[._](delete|deleted|remove|removed|purge|purged)$/.test(entry.action)) return null;
  if (page.kind === 'org' && ORGANIZATION_IS_GONE.has(entry.action)) return null;
  return can(page.resource, 'read') ? { kind: page.kind, id: entry.resourceId } : null;
}
