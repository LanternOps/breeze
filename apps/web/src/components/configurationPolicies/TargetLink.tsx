import type { JSX } from 'react';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { cn } from '@/lib/utils';
import { useOrgStore } from '@/stores/orgStore';
import { groupReference } from '../devices/deviceGroupMenuData';
import { devicesListHref } from '../devices/list/devicesHref';
import { ENTITY_LINK_CLASS, EntityLink } from '../shared/EntityLink';
import type { ConfigPolicyTargetLevel } from './appliesToSummary';

/**
 * A device group by name. A group has no page: the link opens the Devices list filtered to it.
 *
 * `orgId` is the group's organization, null for a group of all organizations. The list opens in it,
 * or it would look for the group in the organization the header has and show nothing. Where it is not
 * known (undefined), a person who sees one organization only still gets the link; anyone else gets the name.
 */
export function DeviceGroupLink({ id, name, orgId, className }: { id: string; name: string; orgId: string | null | undefined; className?: string }): JSX.Element {
  const onlyOrgId = useOrgStore((s) => (s.organizations.length === 1 ? s.organizations[0]!.id : undefined));
  const listOrgId = orgId === undefined ? onlyOrgId : orgId;
  if (listOrgId === undefined) return <>{name}</>;
  return (
    <a
      href={devicesListHref({ orgId: listOrgId, cls: 'agent', filter: groupReference(id) })}
      onClick={(event) => claimSamePageHashClick(event)}
      className={cn(ENTITY_LINK_CLASS, className)}
      data-testid="device-group-link"
    >
      <span className="min-w-0 truncate">{name}</span>
    </a>
  );
}

const RECORD_KIND = { organization: 'org', site: 'site', device: 'device' } as const;

/** What a policy applies to, by name, and a link to it. All organizations are no record of their own. `orgId`: see `DeviceGroupLink`. */
export function TargetLink({ level, id, name, orgId }: { level: ConfigPolicyTargetLevel; id: string; name: string; orgId: string | null | undefined }): JSX.Element {
  if (level === 'partner') return <>{name}</>;
  if (level === 'device_group') return <DeviceGroupLink id={id} name={name} orgId={orgId} />;
  return <EntityLink kind={RECORD_KIND[level]} id={id} name={name} />;
}
